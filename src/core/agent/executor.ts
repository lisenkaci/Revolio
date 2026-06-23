/**
 * Manifest-driven executor.
 *
 * The reflex tier produces Gemini function calls; the executor validates
 * them against the generated tool catalog and dispatches them to the
 * EffectorBus, the planner, or STM as appropriate.
 *
 * Tool routing:
 *   set_<id>           -> bus.setState(id, args.state, args.next_intent)
 *   stop_all           -> bus.idleAll
 *   home_servos        -> bus.homeViaClientRecenter (or driver wire command)
 *   pursue_target      -> servo.plan -> bus.setState(driveId, ...)
 *   report_observation -> stm.append (kind=observation)
 *   remember           -> stm.append (kind=lesson)
 *   request_replan     -> planner.run
 *   task_complete      -> bus.idleAll + home + stm.clear + onTaskComplete
 *
 * Continuity: queued calls are dropped if the mission was cleared while
 * they were waiting (e.g. behind a long-running home_servos op). Without
 * this, the queue would drain stale calls after task_complete.
 */
import { type FunctionCall } from "@google/genai";
import { type Logger } from "../../log.js";
import { type ShortTermMemory } from "../memory/stm.js";
import { type EffectorBus } from "../effectors/bus.js";
import { type ToolCatalog, validateCatalogArgs } from "../llm/toolGenerator.js";
import { plan as planServo, type PursueStateNames } from "./servo.js";
import { type Planner } from "./planner.js";
import { type Driver } from "../../driver/types.js";

export interface ExecutorDeps {
  bus: EffectorBus;
  driver: Driver;
  catalog: ToolCatalog;
  stm: ShortTermMemory;
  planner: Planner;
  log: Logger;
  onTaskComplete: (summary: string) => Promise<void>;
  /** Returns the active mission. When empty, the executor drops queued
   *  tool calls instead of running them. Critical because reflex ticks
   *  can be queued behind a long-running op (home), and when that op
   *  finishes the queue would otherwise drain stale calls. */
  getMission: () => string;
  /**
   * Optional: when set, used to send a wire command directly. Required
   * only when `home_servos.via=wire_command` in the manifest.
   */
  sendRaw?: (cmd: string | readonly string[]) => Promise<void>;
}

export class Executor {
  private queue: Promise<void> = Promise.resolve();
  private readonly pursueStates: PursueStateNames | null;

  constructor(private readonly deps: ExecutorDeps) {
    this.pursueStates = derivePursueStates(deps.catalog);
  }

  /** Run a function call. Resolves when the action completes. */
  run(call: FunctionCall): Promise<void> {
    const next = this.queue.then(() => this.handle(call));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async handle(call: FunctionCall): Promise<void> {
    const name = call.name ?? "";
    const { catalog, log, stm } = this.deps;
    if (!(name in catalog.validators)) {
      log.warn({ name }, "[executor] unknown tool; ignoring");
      return;
    }
    if (!this.deps.getMission() && name !== "task_complete") {
      log.debug({ name }, "[executor] dropping queued call: no active mission");
      return;
    }
    let args: unknown;
    try {
      args = validateCatalogArgs(catalog, name, call.args ?? {});
    } catch (err) {
      log.warn(
        { name, args: call.args, err: (err as Error).message },
        "[executor] tool args failed validation; ignoring",
      );
      stm.append({
        kind: "system",
        text: `rejected ${name}: ${(err as Error).message.slice(0, 120)}`,
      });
      return;
    }

    const t0 = Date.now();
    try {
      await this.dispatch(name, args);
    } catch (err) {
      log.error({ name, err: (err as Error).message }, "[executor] action failed");
      stm.append({
        kind: "system",
        text: `error in ${name}: ${(err as Error).message.slice(0, 120)}`,
      });
    } finally {
      log.debug({ name, ms: Date.now() - t0 }, "[executor] tool done");
    }
  }

  private async dispatch(name: string, rawArgs: unknown): Promise<void> {
    const { bus, catalog, stm, log, planner } = this.deps;

    // ---- per-effector set_<id> tool? ------------------------------------
    const effectorId = catalog.setToolToEffector[name];
    if (effectorId) {
      const args = rawArgs as { state: string; next_intent?: string };
      log.info({ effector: effectorId, state: args.state, next_intent: args.next_intent }, "[do] set");
      await bus.setState(effectorId, args.state, args.next_intent ?? null);
      stm.append({
        kind: "action",
        text: `${effectorId}=${args.state}${args.next_intent ? ` (next:${args.next_intent})` : ""}`,
      });
      return;
    }

    // ---- builtin tools --------------------------------------------------
    switch (name) {
      case "stop_all": {
        log.info("[do] stop_all");
        await bus.idleAll("model:stop_all");
        stm.append({ kind: "action", text: "stop_all (all effectors idled)" });
        return;
      }
      case "home_servos": {
        log.info("[do] home_servos");
        await this.runHome("model:home_servos");
        stm.append({ kind: "action", text: "homed servos (positions reset)" });
        return;
      }
      case "pursue_target": {
        const args = rawArgs as { target_yx: [number, number] };
        if (!catalog.pursueTargetEnabled || !this.pursueStates || !catalog.pursueTargetDriveEffector) {
          log.warn("[do] pursue_target invoked but disabled in manifest");
          return;
        }
        const cmd = planServo(args.target_yx, this.pursueStates);
        log.info({ target_yx: args.target_yx, cmd }, "[do] pursue_target");
        await bus.setState(catalog.pursueTargetDriveEffector, cmd.state);
        stm.append({
          kind: "action",
          text: `pursue: ${cmd.rationale}`,
          point: args.target_yx,
        });
        return;
      }
      case "report_observation": {
        const args = rawArgs as {
          text: string;
          target_yx?: [number, number];
          target_box?: [number, number, number, number];
        };
        log.info(args, "[do] report_observation");
        stm.append({
          kind: "observation",
          text: args.text,
          ...(args.target_yx ? { point: args.target_yx } : {}),
          ...(args.target_box ? { box: args.target_box } : {}),
        });
        return;
      }
      case "remember": {
        const args = rawArgs as { lesson: string };
        log.info({ lesson: args.lesson }, "[do] remember");
        stm.append({ kind: "lesson", text: args.lesson });
        return;
      }
      case "request_replan": {
        const args = rawArgs as { reason: string };
        log.info({ reason: args.reason }, "[do] request_replan");
        void planner.run(args.reason);
        return;
      }
      case "task_complete": {
        const args = rawArgs as { summary: string };
        if (!this.deps.getMission()) {
          log.debug({ summary: args.summary }, "[do] task_complete (duplicate, ignored)");
          return;
        }
        log.info({ summary: args.summary }, "[do] task_complete");
        await bus.idleAll("model:task_complete");
        await this.runHome("model:task_complete");
        stm.clear();
        await this.deps.onTaskComplete(args.summary);
        return;
      }
      default: {
        log.warn({ name }, "[executor] unhandled tool");
        return;
      }
    }
  }

  /** Apply the manifest's `home_servos.via` strategy. */
  private async runHome(reason: string): Promise<void> {
    const { catalog, bus, log } = this.deps;
    if (catalog.homeBehavior === "client_side_recenter") {
      await bus.homeViaClientRecenter(reason);
      return;
    }
    if (catalog.homeBehavior === "wire_command") {
      if (!catalog.homeWireCommand) {
        log.warn("[executor] home_servos via=wire_command but no command set");
        return;
      }
      if (!this.deps.sendRaw) {
        log.warn("[executor] home_servos via=wire_command but no sendRaw provided");
        return;
      }
      await this.deps.sendRaw(catalog.homeWireCommand);
      return;
    }
    // disabled: nothing to do.
  }
}

/**
 * Map the catalog's pursue-target drive effector states to the
 * conventional names that `servo.plan` uses (`forward`, `turn_left`,
 * `turn_right`, `idle`). Returns null if the effector is missing any
 * required state. (When null, pursue_target is silently a no-op even if
 * enabled, which is safer than crashing the agent on a malformed
 * manifest.)
 */
function derivePursueStates(catalog: ToolCatalog): PursueStateNames | null {
  if (!catalog.pursueTargetEnabled) return null;
  return {
    forward: "forward",
    turn_left: "turn_left",
    turn_right: "turn_right",
    idle: "idle",
  };
}
