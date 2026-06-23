import { type Config } from "../../config.js";

export type EventKind =
  | "observation"
  | "action"
  | "lesson"
  | "system"
  | "replan_started"
  | "disconnected"
  | "reconnected";

export interface StmEvent {
  ts: number;
  kind: EventKind;
  text: string;
  point?: [number, number];
  box?: [number, number, number, number];
}

export interface PlanTarget {
  label: string;
  point: [number, number];
}

export interface CurrentPlan {
  ts: number;
  steps: string[];
  targets: PlanTarget[];
  rawText?: string;
}

/**
 * Two-region short-term memory:
 * - currentPlan: replaced atomically by the planner; rendered at the top.
 * - events: FIFO ring of recent observations/actions/lessons, capped both by
 *   entry count AND by total rendered char budget.
 */
export class ShortTermMemory {
  private events: StmEvent[] = [];
  private plan: CurrentPlan | null = null;
  private bootTs = Date.now();

  constructor(private readonly cfg: Config) {}

  setCurrentPlan(plan: CurrentPlan | null): void {
    this.plan = plan;
  }

  getCurrentPlan(): CurrentPlan | null {
    return this.plan;
  }

  append(ev: Omit<StmEvent, "ts"> & { ts?: number }): void {
    const next: StmEvent = { ts: ev.ts ?? Date.now(), ...ev };
    this.events.push(next);
    this.truncate();
  }

  clear(): void {
    this.events = [];
    this.plan = null;
    this.bootTs = Date.now();
  }

  /** Render to a compact string suitable for prompt injection. */
  render(): string {
    const now = Date.now();
    const lines: string[] = [];

    if (this.plan) {
      lines.push("Current Plan:");
      this.plan.steps.forEach((step, i) => lines.push(`  ${i + 1}. ${step}`));
      if (this.plan.targets.length > 0) {
        lines.push("Plan targets:");
        for (const t of this.plan.targets) {
          lines.push(`  - ${t.label} @ [y=${t.point[0]},x=${t.point[1]}]`);
        }
      }
      lines.push("");
    }

    if (this.events.length > 0) {
      lines.push("Recent (newest last):");
      for (const e of this.events) {
        lines.push(`  ${formatEvent(e, now)}`);
      }
    } else {
      lines.push("Recent: (empty)");
    }

    let out = lines.join("\n");
    // Enforce hard char budget by trimming oldest events.
    while (out.length > this.cfg.maxStmChars && this.events.length > 0) {
      this.events.shift();
      out = this.renderUncapped(now);
    }
    return out;
  }

  private renderUncapped(now: number): string {
    const lines: string[] = [];
    if (this.plan) {
      lines.push("Current Plan:");
      this.plan.steps.forEach((step, i) => lines.push(`  ${i + 1}. ${step}`));
      if (this.plan.targets.length > 0) {
        lines.push("Plan targets:");
        for (const t of this.plan.targets) {
          lines.push(`  - ${t.label} @ [y=${t.point[0]},x=${t.point[1]}]`);
        }
      }
      lines.push("");
    }
    lines.push("Recent (newest last):");
    for (const e of this.events) lines.push(`  ${formatEvent(e, now)}`);
    return lines.join("\n");
  }

  private truncate(): void {
    while (this.events.length > this.cfg.maxStmEntries) this.events.shift();
  }
}

function formatEvent(e: StmEvent, now: number): string {
  const dt = ((now - e.ts) / 1000).toFixed(1);
  const tag = `t-${dt}s`;
  let location = "";
  if (e.point) location = ` [y=${e.point[0]},x=${e.point[1]}]`;
  else if (e.box) location = ` box=[${e.box.join(",")}]`;
  return `${tag} ${e.kind}: ${e.text}${location}`;
}
