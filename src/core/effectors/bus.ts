/**
 * Manifest-driven effector bus.
 *
 * Replaces the hardcoded `Axes` class. Reads `manifest.effectors` to build
 * a state machine per effector, dispatches state transitions through the
 * Driver, and tracks client-side position estimates for tracked
 * effectors. Same continuous-state semantics as before:
 *
 *   - re-issuing the same state is a no-op (continuous motion holds)
 *   - a transition runs through a single serial mutex per bus so the
 *     watchdog can't race a tool call's stop-then-start sequence
 *   - active->active reversals get an optional safety pause
 *     (`config.axisReversePauseMs`) so the motor isn't asked to flip
 *     polarity instantaneously
 *
 * The driver receives one `setEffectorState(id, state)` call per
 * transition; it knows from the manifest whether to send one wire string
 * or a sequence (e.g. the Adeept's drive-stop is `["DS", "TS"]`).
 */
import type { Logger } from "../../log.js";
import type { Driver } from "../../driver/types.js";
import type {
  ContinuousStateEffector,
  Manifest,
} from "../../manifest/schema.js";
import { PositionTracker, type PositionInfo } from "./positionTracker.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface EffectorRecord {
  spec: ContinuousStateEffector;
  state: string;
  lastIntent: string | null;
  lastChangeAt: number;
  lastTouchAt: number;
  tracker: PositionTracker;
}

export interface EffectorSnapshot {
  id: string;
  state: string;
  lastIntent: string | null;
  lastChangeAt: number;
  lastTouchAt: number;
  position: PositionInfo | null;
}

export interface EffectorBusConfig {
  /** Brief safety pause when reversing direction (active -> active). */
  axisReversePauseMs: number;
}

export class EffectorBus {
  private readonly records = new Map<string, EffectorRecord>();
  /** All effector mutations chained through a single mutex. */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly manifest: Manifest,
    private readonly driver: Driver,
    private readonly cfg: EffectorBusConfig,
    private readonly log: Logger,
  ) {
    for (const eff of manifest.effectors) {
      if (eff.kind !== "continuous_state") continue;
      this.records.set(eff.id, {
        spec: eff,
        state: "idle",
        lastIntent: null,
        lastChangeAt: 0,
        lastTouchAt: 0,
        tracker: new PositionTracker(eff),
      });
    }
  }

  /** Effector ids in manifest order. */
  ids(): string[] {
    return [...this.records.keys()];
  }

  /** True if the effector is declared in the manifest. */
  has(id: string): boolean {
    return this.records.has(id);
  }

  /** True if the given state is one of the declared states for this effector. */
  isValidState(id: string, state: string): boolean {
    const rec = this.records.get(id);
    if (!rec) return false;
    return rec.spec.states.includes(state);
  }

  /**
   * Apply a state transition. Dedupes if already in this state (continuous
   * hold). Serialized through the bus chain so concurrent calls run in
   * order rather than interleaving stop+start commands.
   */
  setState(id: string, target: string, nextIntent?: string | null): Promise<void> {
    return this.run(() => this.transition(id, target, nextIntent ?? null));
  }

  /** Force every effector to its idle state. One transition per axis. */
  idleAll(reason: string): Promise<void> {
    return this.run(async () => {
      const before = this.snapshotInternal();
      const anyActive = before.some((s) => s.state !== "idle");
      if (!anyActive) return;
      this.log.warn({ reason, before }, "[effectors] idleAll");
      for (const id of this.records.keys()) {
        await this.transition(id, "idle", null);
      }
    });
  }

  /**
   * Recenter every tracked effector to its init angle, purely client-side.
   * Used by `home_servos` when the manifest sets
   * `builtin_tools.home_servos.via = client_side_recenter` (the Adeept
   * needs this because its server-side `home` command crashes the WS).
   *
   * Strategy per axis:
   *   - if position known: drive toward init for `|delta| / rate + 100ms`
   *   - if unknown: bang against min for full sweep + 30%, then move
   *     toward max for `(init - min) / rate` ms to land at init
   *
   * Axes recenter in parallel because the underlying wire commands are
   * independent.
   */
  homeViaClientRecenter(reason: string): Promise<void> {
    return this.run(async () => {
      this.log.info({ reason }, "[effectors] home (client-side recenter)");
      // 1. Idle every tracked effector. Untracked ones (drive) are left alone.
      for (const [id, rec] of this.records) {
        if (rec.tracker.isTracked() && rec.state !== "idle") {
          await this.transition(id, "idle", null);
        }
      }
      // 2. Recenter all tracked axes in parallel.
      await Promise.all(
        [...this.records.entries()]
          .filter(([, rec]) => rec.tracker.isTracked())
          .map(([id, rec]) => this.recenterServo(id, rec)),
      );
      // 3. Pin estimates exactly to init.
      const now = Date.now();
      for (const rec of this.records.values()) {
        if (rec.tracker.isTracked()) rec.tracker.resetToInit(now);
      }
      this.log.info({ reason }, "[effectors] home complete");
    });
  }

  /** Mark every tracked effector's position as best-effort. */
  markPositionsUnknown(reason: string): void {
    this.log.warn({ reason }, "[effectors] marking positions unknown");
    for (const rec of this.records.values()) rec.tracker.markUnknown();
  }

  snapshot(): EffectorSnapshot[] {
    return this.snapshotInternal();
  }

  /** Lookup a single snapshot. Useful for the `pursue_target` tool. */
  snapshotOf(id: string): EffectorSnapshot | null {
    const rec = this.records.get(id);
    if (!rec) return null;
    const now = Date.now();
    return this.snapEntry(id, rec, now);
  }

  // ---- internals ----

  private snapshotInternal(): EffectorSnapshot[] {
    const now = Date.now();
    return [...this.records.entries()].map(([id, rec]) =>
      this.snapEntry(id, rec, now),
    );
  }

  private snapEntry(id: string, rec: EffectorRecord, now: number): EffectorSnapshot {
    return {
      id,
      state: rec.state,
      lastIntent: rec.lastIntent,
      lastChangeAt: rec.lastChangeAt,
      lastTouchAt: rec.lastTouchAt,
      position: rec.tracker.snapshot(rec.state, now),
    };
  }

  private run(fn: () => Promise<void>): Promise<void> {
    const next = this.chain.then(fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async transition(
    id: string,
    target: string,
    nextIntent: string | null,
  ): Promise<void> {
    const rec = this.records.get(id);
    if (!rec) {
      this.log.warn({ id }, "[effectors] transition: unknown effector");
      return;
    }
    if (!rec.spec.states.includes(target)) {
      this.log.warn({ id, target }, "[effectors] transition: invalid state");
      return;
    }
    const now = Date.now();

    // Settle position using the OLD state before any change.
    rec.tracker.beforeTransition(rec.state, now);
    rec.lastTouchAt = now;
    rec.lastIntent = nextIntent;

    // Same state -> continuous: no driver call.
    if (rec.state === target) {
      this.log.trace({ id, state: target, nextIntent }, "[effectors] hold");
      return;
    }

    const wasActive = rec.state !== "idle";
    const willBeActive = target !== "idle";

    // 1. Stop current motion: send the idle wire commands. The driver
    //    reads `commands.idle` (which may be string|string[]) from the
    //    manifest. We do this by issuing a transition to idle internally
    //    if the current state isn't already idle - but we need to avoid
    //    double-transitioning the position model. So we call the driver
    //    directly with the idle state, then start the new one.
    if (wasActive) {
      await this.driver.setEffectorState(id, "idle");
    }

    // 2. Brief safety pause when flipping direction (active -> active).
    if (wasActive && willBeActive && this.cfg.axisReversePauseMs > 0) {
      await sleep(this.cfg.axisReversePauseMs);
    }

    // 3. Start the new state if non-idle.
    if (willBeActive) {
      await this.driver.setEffectorState(id, target);
    }

    const angleSnap = rec.tracker.snapshot(target, Date.now());
    this.log.info(
      {
        id,
        from: rec.state,
        to: target,
        nextIntent,
        ...(angleSnap
          ? {
              angle: Math.round(angleSnap.estimatedAngle * 10) / 10,
              known: angleSnap.knownAccurate,
            }
          : {}),
      },
      "[effectors] transition",
    );
    rec.state = target;
    rec.lastChangeAt = Date.now();
    rec.tracker.afterTransition(rec.lastChangeAt);
  }

  /**
   * Move one tracked axis back to its init angle using only its declared
   * wiggle states. Caller must hold the bus chain and have idled this
   * axis. Safe to run in parallel with other axes.
   */
  private async recenterServo(id: string, rec: EffectorRecord): Promise<void> {
    const dir = rec.tracker.getDirection();
    const spec = rec.tracker.getSpec();
    if (!dir || !spec) return;
    const target = spec.init_angle;
    const TOLERANCE_DEG = 1.0;

    let stateToMin: string | null = null;
    let stateToMax: string | null = null;
    for (const [st, sign] of Object.entries(dir)) {
      if (sign === -1) stateToMin = st;
      if (sign === 1) stateToMax = st;
    }
    if (!stateToMin || !stateToMax) {
      this.log.warn({ id }, "[effectors] recenterServo: missing direction states");
      return;
    }

    const now = Date.now();
    const info = rec.tracker.snapshot(rec.state, now);
    if (!info) return;

    if (info.knownAccurate) {
      const delta = target - info.estimatedAngle;
      if (Math.abs(delta) < TOLERANCE_DEG) {
        this.log.debug({ id, angle: info.estimatedAngle }, "[effectors] already centered");
        return;
      }
      const moveState = delta > 0 ? stateToMax : stateToMin;
      const ms = (Math.abs(delta) / spec.rate_deg_per_sec) * 1000 + 100;
      this.log.info(
        { id, from: info.estimatedAngle, to: target, via: moveState, ms },
        "[effectors] recenterServo (known)",
      );
      await this.transition(id, moveState, null);
      await sleep(ms);
      await this.transition(id, "idle", null);
    } else {
      const fullSweepMs = ((spec.max_angle - spec.min_angle) / spec.rate_deg_per_sec) * 1000 * 1.3;
      const halfSweepMs = ((target - spec.min_angle) / spec.rate_deg_per_sec) * 1000;
      this.log.info(
        { id, fullSweepMs, halfSweepMs },
        "[effectors] recenterServo (unknown: sweep + half-back)",
      );
      await this.transition(id, stateToMin, null);
      await sleep(fullSweepMs);
      await this.transition(id, "idle", null);
      await this.transition(id, stateToMax, null);
      await sleep(halfSweepMs);
      await this.transition(id, "idle", null);
    }
  }
}

/**
 * Render a one-line "SERVO LIMITS" hint from a snapshot, suitable for
 * injecting into the reflex prompt. Returns "" when nothing is at-limit
 * so callers can skip cluttering the prompt.
 *
 * Example outputs:
 *   "arm at MIN ~0° (cannot 'up'); claw at MIN ~85° (cannot 'grab')"
 *   "tilt at upper limit (cannot 'down') [estimate stale; trust vision over this]"
 */
export function renderServoLimitsHint(snaps: EffectorSnapshot[]): string {
  const parts: string[] = [];
  let anyStale = false;
  for (const s of snaps) {
    if (!s.position) continue;
    if (!s.position.knownAccurate) anyStale = true;
    if (s.position.blockedStates.length === 0) continue;
    const blocked = s.position.blockedStates.map((b) => `'${b}'`).join("/");
    const where = s.position.atMax
      ? "at MAX"
      : s.position.atMin
        ? "at MIN"
        : "at limit";
    parts.push(
      `${s.id} ${where} ~${Math.round(s.position.estimatedAngle)}° (cannot ${blocked})`,
    );
  }
  if (parts.length === 0) return "";
  let out = parts.join("; ");
  if (anyStale) out += " [estimate may be stale; trust vision over this]";
  return out;
}
