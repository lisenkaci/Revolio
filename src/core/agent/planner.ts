import { type Logger } from "../../log.js";
import { type Config } from "../../config.js";
import { type GeminiClient } from "../llm/gemini.js";
import { type ShortTermMemory, type CurrentPlan, type PlanTarget } from "../memory/stm.js";
import { downscaleJpeg } from "../../sensors/image.js";

/** Minimal interface the planner needs from a vision source. */
export interface VisionSource {
  getLatestFrame(): Buffer | null;
  latestFrameAgeMs(): number;
}
import { type EffectorBus, renderServoLimitsHint } from "../effectors/bus.js";

/**
 * Slow planner tier: produces a numbered subtask list + JSON [y,x] points.
 * Writes the result atomically into STM.currentPlan. Multiple concurrent
 * runs are coalesced — only the most recent one wins.
 */
export class Planner {
  private currentRun = 0;

  constructor(
    private readonly cfg: Config,
    private readonly log: Logger,
    private readonly gemini: GeminiClient,
    private readonly stm: ShortTermMemory,
    private readonly mjpeg: VisionSource,
    private readonly getLtm: () => string,
    private readonly getMission: () => string,
    private readonly bus?: EffectorBus,
  ) {}

  /** Run a plan. Safe to call concurrently; only the latest result is kept. */
  async run(reason: string): Promise<void> {
    // No active mission ⇒ nothing to plan. Avoids the periodic timer
    // burning Gemini tokens (with code_execution enabled this is the
    // most expensive call we make) between missions.
    if (!this.getMission()) {
      this.log.trace({ reason }, "[planner] no active mission; skip run");
      return;
    }
    const myRun = ++this.currentRun;
    const frame = this.mjpeg.getLatestFrame();
    if (!frame) {
      this.log.warn("[planner] no frame yet; skipping run");
      return;
    }
    this.stm.append({
      kind: "replan_started",
      text: `replanning: ${reason}`,
    });

    try {
      const downscaled = await downscaleJpeg(frame, this.cfg.frameMaxEdge, this.cfg.jpegQuality);
      const servoLimits = this.bus ? renderServoLimitsHint(this.bus.snapshot()) : "";
      const result = await this.gemini.planOnce({
        ltm: this.getLtm(),
        stmRendered: this.stm.render(),
        mission: this.getMission(),
        jpeg: downscaled,
        servoLimits,
      });

      if (myRun !== this.currentRun) {
        this.log.debug({ myRun, currentRun: this.currentRun }, "[planner] superseded; discarding");
        return;
      }

      const plan = parsePlannerOutput(result.text);
      this.stm.setCurrentPlan(plan);
      this.log.info(
        { steps: plan.steps.length, targets: plan.targets.length, ms: result.durationMs },
        "[planner] new plan",
      );
    } catch (err) {
      this.log.error({ err: (err as Error).message }, "[planner] run failed");
    }
  }
}

/** Tolerant parser: extract numbered subtasks and any JSON points. */
export function parsePlannerOutput(text: string): CurrentPlan {
  const steps = extractNumberedList(text);
  const targets = extractTargets(text);
  return {
    ts: Date.now(),
    steps,
    targets,
    rawText: text.slice(0, 4000),
  };
}

function extractNumberedList(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*\d+[\.\)]\s+(.*\S)\s*$/.exec(line);
    if (m && m[1]) out.push(m[1]);
    if (out.length >= 12) break;
  }
  return out;
}

function extractTargets(text: string): PlanTarget[] {
  const out: PlanTarget[] = [];
  const objRe = /\{\s*"point"\s*:\s*\[\s*(\d+)\s*,\s*(\d+)\s*\]\s*,\s*"label"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"\s*\}/g;
  let match: RegExpExecArray | null;
  while ((match = objRe.exec(text)) !== null) {
    const y = clampInt(Number(match[1]), 0, 1000);
    const x = clampInt(Number(match[2]), 0, 1000);
    const label = match[3] ?? "target";
    out.push({ label, point: [y, x] });
    if (out.length >= 16) break;
  }
  return out;
}

function clampInt(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.round(n)));
}
