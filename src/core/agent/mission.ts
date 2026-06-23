import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { type Logger } from "../../log.js";

/**
 * Minimal REPL for setting/changing the active mission plus a few control
 * commands. Runs in parallel with the reflex/planner loops.
 */
export class MissionConsole {
  private mission = "";
  private rl: ReadlineInterface | null = null;
  private listeners: Array<(mission: string) => void> = [];

  constructor(private readonly log: Logger) {}

  getMission(): string {
    return this.mission;
  }

  /** True when there is no active mission (boot before first prompt, or
   *  after task_complete cleared it). The dispatcher and executor both
   *  use this to skip work and stop spending tokens between missions. */
  hasMission(): boolean {
    return this.mission.length > 0;
  }

  /**
   * Clear the active mission and re-print the `Mission > ` prompt to stdout.
   * Called after task_complete so the reflex loop pauses cleanly until the
   * operator types the next mission.
   */
  clearMission(): void {
    this.mission = "";
    this.emitChange();
    // Re-print the prompt so the operator knows the agent is waiting again.
    // Plain stdout write (no logger) keeps it visually next to the input
    // line, matching how readline shows it.
    process.stdout.write("\nMission > ");
  }

  onMissionChange(fn: (mission: string) => void): void {
    this.listeners.push(fn);
  }

  private emitChange(): void {
    for (const fn of this.listeners) fn(this.mission);
  }

  /** Prompt for the initial mission, blocking until the operator types one. */
  async promptInitialMission(): Promise<string> {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer: string = await new Promise((resolve) => {
        rl.question("Mission > ", (input: string) => resolve(input));
      });
      this.mission = answer.trim() || "look around and describe the scene";
      this.emitChange();
      return this.mission;
    } finally {
      rl.close();
    }
  }

  /**
   * Start the long-running REPL. Returns a promise that resolves when the
   * operator types /quit (or stdin closes).
   */
  startRepl(handlers: {
    onClear: () => Promise<void> | void;
    onReplan: (reason: string) => Promise<void> | void;
    onQuit: () => Promise<void> | void;
  }): Promise<void> {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: false,
    });
    this.rl = rl;
    return new Promise<void>((resolve) => {
      rl.on("line", (raw) => {
        const line = raw.trim();
        if (line.length === 0) return;
        void this.handleLine(line, handlers, resolve);
      });
      rl.on("close", () => resolve());
    });
  }

  stopRepl(): void {
    this.rl?.close();
    this.rl = null;
  }

  private async handleLine(
    line: string,
    handlers: {
      onClear: () => Promise<void> | void;
      onReplan: (reason: string) => Promise<void> | void;
      onQuit: () => Promise<void> | void;
    },
    resolve: () => void,
  ): Promise<void> {
    if (line.startsWith("/quit")) {
      await handlers.onQuit();
      resolve();
      return;
    }
    if (line.startsWith("/clear")) {
      await handlers.onClear();
      this.log.info("[repl] STM cleared");
      return;
    }
    if (line.startsWith("/replan")) {
      const reason = line.slice("/replan".length).trim() || "operator";
      await handlers.onReplan(reason);
      return;
    }
    if (line.startsWith("/goal")) {
      const goal = line.slice("/goal".length).trim();
      if (!goal) {
        this.log.warn("[repl] usage: /goal <mission text>");
        return;
      }
      this.mission = goal;
      this.emitChange();
      this.log.info({ mission: this.mission }, "[repl] mission updated");
      await handlers.onReplan("new mission");
      return;
    }
    // No leading slash → treat as a new mission, the most common case.
    this.mission = line;
    this.emitChange();
    this.log.info({ mission: this.mission }, "[repl] mission updated");
    await handlers.onReplan("new mission");
  }
}
