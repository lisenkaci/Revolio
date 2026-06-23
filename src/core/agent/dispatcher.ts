import { type Logger } from "../../log.js";
import { type Config } from "../../config.js";
import { type GeminiClient } from "../llm/gemini.js";
import { type ShortTermMemory } from "../memory/stm.js";
import { downscaleJpeg } from "../../sensors/image.js";
import { type Executor } from "./executor.js";
import { type EffectorBus, renderServoLimitsHint } from "../effectors/bus.js";
import { type VisionSource } from "./planner.js";

interface InflightEntry {
  controller: AbortController;
  startedAt: number;
}

export interface DispatcherDeps {
  /** Called whenever a reflex tick produces a non-stale, executable result.
   *  The watchdog uses this to know the agent is alive. */
  onTickComplete?: () => void;
  /** Source of the latest per-effector state. The dispatcher pulls a
   *  snapshot per tick to extract servo-limit hints for the reflex prompt. */
  bus?: EffectorBus;
}

/**
 * Staggered Inference dispatcher (Reflex tier).
 *
 * Each tick assigns a monotonic seq, fires a non-streaming generateContent
 * with an AbortController, and races against newer ticks. After the await,
 * if a higher seq has already been executed, the response is dropped.
 */
export class Dispatcher {
  private nextSeq = 0;
  private highestExecutedSeq = 0;
  private inflight = new Map<number, InflightEntry>();

  constructor(
    private readonly cfg: Config,
    private readonly log: Logger,
    private readonly gemini: GeminiClient,
    private readonly stm: ShortTermMemory,
    private readonly mjpeg: VisionSource,
    private readonly executor: Executor,
    private readonly getLtm: () => string,
    private readonly getMission: () => string,
    private readonly deps: DispatcherDeps = {},
  ) {}

  inflightCount(): number {
    return this.inflight.size;
  }

  abortAll(): void {
    for (const [, entry] of this.inflight) entry.controller.abort();
    this.inflight.clear();
  }

  async tick(): Promise<void> {
    if (!this.getMission()) {
      this.log.trace("[dispatcher] no active mission; skip tick");
      return;
    }
    const frame = this.mjpeg.getLatestFrame();
    if (!frame) {
      this.log.trace("[dispatcher] no frame yet; skip tick");
      return;
    }
    if (this.mjpeg.latestFrameAgeMs() > 5000) {
      this.log.warn(
        { ageMs: Math.round(this.mjpeg.latestFrameAgeMs()) },
        "[dispatcher] frame is stale; skip tick",
      );
      return;
    }
    if (this.inflight.size >= this.cfg.maxInflight) {
      this.evictOldestInflight();
    }

    const seq = ++this.nextSeq;
    const controller = new AbortController();
    this.inflight.set(seq, { controller, startedAt: Date.now() });

    const watchdog = setTimeout(() => {
      if (!controller.signal.aborted) {
        this.log.warn({ seq, ms: this.cfg.staggerBudgetMs }, "[dispatcher] watchdog abort");
        controller.abort();
      }
    }, this.cfg.staggerBudgetMs);

    try {
      const downscaled = await downscaleJpeg(
        frame,
        this.cfg.frameMaxEdge,
        this.cfg.jpegQuality,
      );

      const servoLimits = this.deps.bus
        ? renderServoLimitsHint(this.deps.bus.snapshot())
        : "";

      const t0 = Date.now();
      const result = await this.gemini.reflexCall(
        {
          ltm: this.getLtm(),
          stmRendered: this.stm.render(),
          mission: this.getMission(),
          jpeg: downscaled,
          servoLimits,
        },
        controller.signal,
      );
      const elapsed = Date.now() - t0;

      if (seq <= this.highestExecutedSeq) {
        this.log.debug(
          { seq, highestExecutedSeq: this.highestExecutedSeq, elapsed },
          "[dispatcher] stale; drop",
        );
        return;
      }

      if (!result.functionCalls || result.functionCalls.length === 0) {
        this.log.warn(
          { seq, text: result.rawText.slice(0, 200) },
          "[dispatcher] no function call returned",
        );
        return;
      }

      this.highestExecutedSeq = seq;
      this.abortOlderThan(seq);

      this.deps.onTickComplete?.();

      for (const call of result.functionCalls) {
        if (seq < this.highestExecutedSeq) break;
        await this.executor.run(call);
      }
    } catch (err) {
      const e = err as Error;
      if (controller.signal.aborted) {
        this.log.trace({ seq }, "[dispatcher] aborted");
      } else {
        this.log.warn({ seq, err: e.message }, "[dispatcher] tick error");
      }
    } finally {
      clearTimeout(watchdog);
      this.inflight.delete(seq);
    }
  }

  private abortOlderThan(seq: number): void {
    for (const [otherSeq, entry] of this.inflight) {
      if (otherSeq < seq) entry.controller.abort();
    }
  }

  private evictOldestInflight(): void {
    let oldestSeq = -1;
    let oldestStart = Number.POSITIVE_INFINITY;
    for (const [s, e] of this.inflight) {
      if (e.startedAt < oldestStart) {
        oldestStart = e.startedAt;
        oldestSeq = s;
      }
    }
    if (oldestSeq >= 0) {
      const e = this.inflight.get(oldestSeq);
      if (e) {
        this.log.debug({ seq: oldestSeq }, "[dispatcher] evicting oldest inflight");
        e.controller.abort();
        this.inflight.delete(oldestSeq);
      }
    }
  }
}
