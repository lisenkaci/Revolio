/**
 * Global motion watchdog.
 *
 * Polls every `watchdogPollMs` (default 100 ms). If the dispatcher hasn't
 * reported a successful tick within `watchdogMs` (default 3 s) AND any
 * effector is non-idle, every effector is idled.
 *
 * This is the only automatic stop in continuous-state mode. Per-effector
 * state does NOT decay just because the model didn't address that
 * effector on a given tick — only an explicit `set_<id>(idle)`,
 * `stop_all`, `task_complete`, or this watchdog can take an effector to
 * idle.
 *
 * Use cases the watchdog covers:
 *   - LLM network/API hang (no ticks completing)
 *   - Bug in dispatcher / executor causing tick starvation
 *   - Process freeze short of crash
 */
import type { Logger } from "../../log.js";
import type { Config } from "../../config.js";
import type { EffectorBus } from "../effectors/bus.js";

export class Watchdog {
  private timer: NodeJS.Timeout | null = null;
  private lastTickAt: number;

  constructor(
    private readonly cfg: Config,
    private readonly log: Logger,
    private readonly bus: EffectorBus,
  ) {
    this.lastTickAt = Date.now();
  }

  start(): void {
    if (this.timer) return;
    this.lastTickAt = Date.now();
    this.timer = setInterval(() => this.poll(), this.cfg.watchdogPollMs);
    this.timer.unref?.();
    this.log.info(
      { watchdogMs: this.cfg.watchdogMs, pollMs: this.cfg.watchdogPollMs },
      "[watchdog] started",
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Called by the dispatcher on every successful, non-stale reflex tick. */
  noteTick(): void {
    this.lastTickAt = Date.now();
  }

  private poll(): void {
    const sinceTick = Date.now() - this.lastTickAt;
    if (sinceTick <= this.cfg.watchdogMs) return;

    const snap = this.bus.snapshot();
    const anyActive = snap.some((s) => s.state !== "idle");
    if (!anyActive) {
      // Nothing to stop; reset the timer so we don't spam logs.
      this.lastTickAt = Date.now();
      return;
    }

    this.log.error({ sinceTick, snap }, "[watchdog] tick stale; idling all effectors");
    void this.bus.idleAll(`watchdog:${sinceTick}ms`);
    this.lastTickAt = Date.now();
  }
}
