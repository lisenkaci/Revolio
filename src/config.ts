/**
 * Framework configuration.
 *
 * Layered: defaults come from `manifest.defaults`, env vars override
 * everything that the framework reads at runtime. Robot-specific settings
 * (host, ports, auth) live in the manifest YAML and are interpolated from
 * env at manifest-load time, NOT here.
 *
 * Required env vars:
 *   GEMINI_API_KEY
 * Optional, common:
 *   ROBOT                   robot directory under robots/ (default adeept-rasptank-metal)
 *   GEMINI_MODEL
 *   LOG_LEVEL               trace|debug|info|warn|error|fatal
 *   DRY_RUN                 1 to run without opening robot connections
 */
import "dotenv/config";
import { z } from "zod";
import type { Defaults } from "./manifest/schema.js";

const intEnv = (name: string, fallback: number): number => {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return z.number().int().nonnegative().parse(Number(v));
};

const strEnv = (name: string, fallback: string): string => {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
};

const requiredStr = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
};

export interface Config {
  geminiApiKey: string;
  modelId: string;
  /** Robot directory under `robots/`. Default `adeept-rasptank-metal`. */
  robot: string;

  // -- runtime tunables (manifest defaults + env override) -----------------
  tickMs: number;
  watchdogMs: number;
  watchdogPollMs: number;
  plannerIntervalMs: number;
  axisReversePauseMs: number;
  staggerBudgetMs: number;
  maxInflight: number;
  frameMaxEdge: number;
  jpegQuality: number;
  telemetryEveryNTicks: number;
  plannerThinkingBudget: number;

  // -- always env-only (don't belong in the manifest) ----------------------
  maxStmEntries: number;
  maxStmChars: number;
  maxDisconnectMs: number;
  logLevel: "trace" | "debug" | "info" | "warn" | "error" | "fatal";
  dryRun: boolean;
}

/**
 * Build the runtime Config by merging manifest defaults with env overrides.
 * Pass `defaults` from `manifest.defaults`. The framework reads only this
 * Config; nothing reaches into the manifest for tunables at runtime.
 */
export function loadConfig(defaults: Defaults): Config {
  const dryRun =
    process.argv.includes("--dry-run") || process.env["DRY_RUN"] === "1";

  return {
    geminiApiKey: requiredStr("GEMINI_API_KEY"),
    modelId: strEnv("GEMINI_MODEL", "gemini-robotics-er-1.6-preview"),
    robot: strEnv("ROBOT", "adeept-rasptank-metal"),

    tickMs: intEnv("TICK_MS", defaults.tick_ms),
    watchdogMs: intEnv("WATCHDOG_MS", defaults.watchdog_ms),
    watchdogPollMs: intEnv("WATCHDOG_POLL_MS", defaults.watchdog_poll_ms),
    plannerIntervalMs: intEnv("PLANNER_INTERVAL_MS", defaults.planner_interval_ms),
    axisReversePauseMs: intEnv("AXIS_REVERSE_PAUSE_MS", defaults.axis_reverse_pause_ms),
    staggerBudgetMs: intEnv("STAGGER_BUDGET_MS", defaults.stagger_budget_ms),
    maxInflight: intEnv("MAX_INFLIGHT", defaults.max_inflight),
    frameMaxEdge: intEnv("FRAME_MAX_EDGE", defaults.frame_max_edge),
    jpegQuality: intEnv("JPEG_QUALITY", defaults.jpeg_quality),
    telemetryEveryNTicks: intEnv(
      "TELEMETRY_EVERY_N_TICKS",
      defaults.telemetry_every_n_ticks,
    ),
    plannerThinkingBudget: intEnv(
      "PLANNER_THINKING_BUDGET",
      defaults.planner_thinking_budget,
    ),

    maxStmEntries: intEnv("MAX_STM_ENTRIES", 24),
    maxStmChars: intEnv("MAX_STM_CHARS", 1500),
    maxDisconnectMs: intEnv("MAX_DISCONNECT_MS", 15000),
    logLevel: (process.env["LOG_LEVEL"] as Config["logLevel"]) ?? "info",
    dryRun,
  };
}

/** Read just `ROBOT` (used before the manifest is loaded). */
export function readRobotName(): string {
  return strEnv("ROBOT", "adeept-rasptank-metal");
}

export function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
