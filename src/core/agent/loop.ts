import { type Logger } from "../../log.js";

/**
 * Heartbeat ticker. Calls `tick()` every `intervalMs` without ever waiting
 * for the previous call's tick promise — i.e., true staggered scheduling.
 * Errors thrown by tick are caught and logged so they don't kill the loop.
 */
export class HeartbeatLoop {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly intervalMs: number,
    private readonly tick: () => Promise<void> | void,
    private readonly log: Logger,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.fire();
    }, this.intervalMs);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async fire(): Promise<void> {
    try {
      await this.tick();
    } catch (err) {
      this.log.error({ err: (err as Error).message }, "[loop] tick threw");
    }
  }
}
