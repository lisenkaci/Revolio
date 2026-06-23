/**
 * Client-side position dead-reckoning for tracked effectors.
 *
 * The Pi never reports servo positions over the wire — its telemetry is
 * just CPU/RAM/battery. To know whether a servo has hit its mechanical
 * limit (and so further commands in that direction are wasted), we
 * dead-reckon the position client-side using rates configured in the
 * manifest's `effector.position` block.
 *
 *   delta = direction[state] * rate_deg_per_sec * elapsedSeconds
 *
 * We integrate elapsed wall time times the rate, clamping to
 * `[min_angle, max_angle]`. Synchronization points:
 *   1. boot — every position starts at `init_angle`
 *   2. home_servos — resets to init
 *   3. disconnect/reconnect — flips `knownAccurate=false` (the Pi may
 *      have power-cycled); estimate is preserved as best-effort
 *
 * The estimate exposes `atMin`, `atMax` and `blockedStates` (the list of
 * non-idle states that would push past a hit limit). The dispatcher
 * injects this into the reflex prompt so the model sees "arm fully up"
 * without needing to figure that out from vision.
 */
import type { ContinuousStateEffector, PositionSpec } from "../../manifest/schema.js";

const LIMIT_EPSILON_DEG = 0.5;

export interface PositionInfo {
  estimatedAngle: number;
  min: number;
  max: number;
  /** False after a transport reconnect; estimate is best-effort. */
  knownAccurate: boolean;
  atMin: boolean;
  atMax: boolean;
  /** Non-idle states whose direction would push past a hit limit. Empty
   *  when nothing is at-limit. */
  blockedStates: string[];
}

interface PositionState {
  spec: PositionSpec;
  estimated: number;
  knownAccurate: boolean;
  /** Wall-clock ms when the estimate was last "settled" - either at boot,
   *  at the last state transition, or at a manual reset. While the axis
   *  is active, the live estimate is `estimated + dirSign * rate * (now - integratedAt)`. */
  integratedAt: number;
}

/**
 * One PositionTracker per tracked effector. Stateless from the outside;
 * call `onTransition` whenever the effector state changes, `snapshot()`
 * to read the current angle, and `markUnknown` after a reconnect.
 */
export class PositionTracker {
  private state: PositionState | null;

  constructor(eff: ContinuousStateEffector) {
    if (!eff.position) {
      this.state = null;
      return;
    }
    this.state = {
      spec: eff.position,
      estimated: eff.position.init_angle,
      knownAccurate: true,
      integratedAt: 0,
    };
  }

  isTracked(): boolean {
    return this.state !== null;
  }

  /**
   * Called from EffectorBus immediately before changing the effector's
   * state. Settles the estimate using the OLD state's motion (integrating
   * elapsed time). Caller must pass the state that is *about to be
   * replaced*.
   */
  beforeTransition(currentState: string, now: number): void {
    if (!this.state) return;
    this.settle(currentState, now);
  }

  /**
   * Called from EffectorBus immediately after the new state is in effect.
   * Records the new "settled" time so subsequent beforeTransition calls
   * integrate from this point.
   */
  afterTransition(now: number): void {
    if (!this.state) return;
    this.state.integratedAt = now;
  }

  /** Mark estimate as best-effort; flips `knownAccurate` to false until reset. */
  markUnknown(): void {
    if (this.state) this.state.knownAccurate = false;
  }

  /** Pin estimate exactly to init angle and mark accurate. */
  resetToInit(now: number): void {
    if (!this.state) return;
    this.state.estimated = this.state.spec.init_angle;
    this.state.knownAccurate = true;
    this.state.integratedAt = now;
  }

  /** Read-only projection of the current angle + at-limit info. Pure. */
  snapshot(currentState: string, now: number): PositionInfo | null {
    if (!this.state) return null;
    const spec = this.state.spec;
    let angle = this.state.estimated;
    if (currentState !== "idle") {
      const sign = spec.direction[currentState];
      if (sign !== undefined) {
        const elapsedSec = Math.max(0, (now - this.state.integratedAt) / 1000);
        angle = clamp(
          angle + sign * spec.rate_deg_per_sec * elapsedSec,
          spec.min_angle,
          spec.max_angle,
        );
      }
    }
    const atMin = angle <= spec.min_angle + LIMIT_EPSILON_DEG;
    const atMax = angle >= spec.max_angle - LIMIT_EPSILON_DEG;
    const blocked: string[] = [];
    for (const [st, sign] of Object.entries(spec.direction)) {
      if (sign > 0 && atMax) blocked.push(st);
      else if (sign < 0 && atMin) blocked.push(st);
    }
    return {
      estimatedAngle: angle,
      min: spec.min_angle,
      max: spec.max_angle,
      knownAccurate: this.state.knownAccurate,
      atMin,
      atMax,
      blockedStates: blocked,
    };
  }

  /** Returns the manifest direction map (used by EffectorBus.recenter). */
  getDirection(): Record<string, 1 | -1> | null {
    return this.state ? this.state.spec.direction : null;
  }

  /** Returns init/min/max/rate from the manifest. */
  getSpec(): PositionSpec | null {
    return this.state?.spec ?? null;
  }

  /**
   * Mutate the canonical estimate based on the active state and elapsed
   * time. Called from beforeTransition.
   */
  private settle(currentState: string, now: number): void {
    if (!this.state) return;
    if (currentState === "idle") {
      this.state.integratedAt = now;
      return;
    }
    const spec = this.state.spec;
    const sign = spec.direction[currentState];
    if (sign === undefined) {
      this.state.integratedAt = now;
      return;
    }
    const elapsedSec = Math.max(0, (now - this.state.integratedAt) / 1000);
    const next = clamp(
      this.state.estimated + sign * spec.rate_deg_per_sec * elapsedSec,
      spec.min_angle,
      spec.max_angle,
    );
    this.state.estimated = next;
    this.state.integratedAt = now;
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
