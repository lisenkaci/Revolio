/**
 * Generate Gemini function declarations + Zod validators from a manifest.
 *
 * Per `manifest.effectors[*]` we emit one `set_<id>` tool whose `state` enum
 * is the effector's `states` array, plus an optional `next_intent` of the
 * same enum (Level-3 lookahead hint). Built-in tools (`stop_all`,
 * `home_servos`, `pursue_target`, `report_observation`, `remember`,
 * `request_replan`, `task_complete`) are always included unless explicitly
 * disabled via `manifest.builtin_tools`.
 *
 * The output preserves the same shape as the old hardcoded `tools.ts` so
 * the executor / dispatcher / validator layers can consume it without
 * change. The validator map is keyed by tool name and returns typed args.
 */
import { z, type ZodType } from "zod";
import { type FunctionDeclaration, Type } from "@google/genai";
import type { Manifest } from "../../manifest/schema.js";

const yx = z.tuple([
  z.number().int().min(0).max(1000),
  z.number().int().min(0).max(1000),
]);
const box = z.tuple([
  z.number().int().min(0).max(1000),
  z.number().int().min(0).max(1000),
  z.number().int().min(0).max(1000),
  z.number().int().min(0).max(1000),
]);

const continuousNote =
  "This effector is CONTINUOUS: once set to a non-idle state it stays there across reflex ticks until you call this tool again with a different state. Re-issuing the same state next tick is fine and keeps motion smooth (no stop-and-restart). To halt this effector, call this tool with state='idle'.";

const nextIntentDesc =
  "Optional hint about which state you expect to set on the very next tick. Helps the executor anticipate your motion. Set to the same value as `state` if you intend to keep going; set to 'idle' if you expect to stop next tick.";

/**
 * The runtime tool catalog: declarations sent to Gemini and validators
 * used by the executor before the call is dispatched.
 */
export interface ToolCatalog {
  declarations: FunctionDeclaration[];
  validators: Record<string, ZodType<unknown>>;
  /** Tool names known to command motion (vs. memory-only ones). The
   *  dispatcher uses this to know which tool calls require a state-clean
   *  shutdown when the mission ends. */
  motionTools: string[];
  /** Tool name -> the effector id it drives (only for `set_<id>` tools).
   *  The executor uses this to forward the call to EffectorBus.setState. */
  setToolToEffector: Record<string, string>;
  /** True if a `pursue_target` tool was generated; the executor needs this
   *  to know whether to wire its drive-effector handler. */
  pursueTargetEnabled: boolean;
  /** Resolved drive effector id for pursue_target, if enabled. */
  pursueTargetDriveEffector: string | null;
  /** Resolved home behavior; the executor branches on this. */
  homeBehavior: "wire_command" | "client_side_recenter" | "disabled";
  /** Wire command for home_servos when via=wire_command. */
  homeWireCommand: string | null;
}

export function generateToolCatalog(manifest: Manifest): ToolCatalog {
  const declarations: FunctionDeclaration[] = [];
  const validators: Record<string, ZodType<unknown>> = {};
  const motionTools: string[] = [];
  const setToolToEffector: Record<string, string> = {};

  // -- per-effector set_<id> tools -----------------------------------------
  for (const eff of manifest.effectors) {
    if (eff.kind !== "continuous_state") continue;
    const toolName = `set_${eff.id}`;
    const states = eff.states;

    const description = buildEffectorDescription(eff);
    declarations.push({
      name: toolName,
      description: `${description} ${continuousNote}`,
      parameters: {
        type: Type.OBJECT,
        properties: {
          state: { type: Type.STRING, enum: [...states] },
          next_intent: {
            type: Type.STRING,
            enum: [...states],
            description: nextIntentDesc,
          },
        },
        required: ["state"],
      },
    });

    // Use a non-empty literal-tuple so z.enum's type signature is happy.
    const enumStates = states as unknown as readonly [string, ...string[]];
    validators[toolName] = z.object({
      state: z.enum(enumStates),
      next_intent: z.enum(enumStates).optional(),
    });
    motionTools.push(toolName);
    setToolToEffector[toolName] = eff.id;
  }

  // -- builtin tools -------------------------------------------------------
  const bt = manifest.builtin_tools;

  if (bt.stop_all.enabled) {
    declarations.push({
      name: "stop_all",
      description:
        "Emergency halt: set every effector to 'idle' in one shot. Safe to call any time. Does NOT end the mission.",
      parameters: { type: Type.OBJECT, properties: {} },
    });
    validators["stop_all"] = z.object({}).strict();
    motionTools.push("stop_all");
  }

  let homeBehavior: ToolCatalog["homeBehavior"] = bt.home_servos.via;
  let homeWireCommand: string | null = null;
  if (bt.home_servos.enabled && bt.home_servos.via !== "disabled") {
    declarations.push({
      name: "home_servos",
      description:
        "Recenter every tracked servo to neutral. Implicitly idles every tracked effector. Does not affect untracked effectors (e.g. the drive base).",
      parameters: { type: Type.OBJECT, properties: {} },
    });
    validators["home_servos"] = z.object({}).strict();
    motionTools.push("home_servos");
    if (bt.home_servos.via === "wire_command") {
      homeWireCommand = bt.home_servos.wire_command ?? null;
    }
  } else {
    homeBehavior = "disabled";
  }

  let pursueTargetEnabled = false;
  let pursueTargetDriveEffector: string | null = null;
  if (bt.pursue_target.enabled) {
    const driveId = bt.pursue_target.drive_effector;
    const drive = manifest.effectors.find((e) => e.id === driveId);
    if (drive && drive.kind === "continuous_state") {
      pursueTargetEnabled = true;
      pursueTargetDriveEffector = driveId;
      declarations.push({
        name: "pursue_target",
        description:
          "Move toward a target point in the current image. Provide [y, x] normalized 0..1000. The framework picks a safe drive state (forward / turn_left / turn_right) based on the offset from center. The chosen drive state will persist until you change it, just like set_<drive>.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            target_yx: {
              type: Type.ARRAY,
              minItems: "2",
              maxItems: "2",
              items: { type: Type.INTEGER },
              description: "[y, x] normalized 0..1000",
            },
          },
          required: ["target_yx"],
        },
      });
      validators["pursue_target"] = z.object({ target_yx: yx });
      motionTools.push("pursue_target");
    }
  }

  // Always-on memory + control tools.
  declarations.push({
    name: "report_observation",
    description:
      "Record a short observation to short-term memory (no motion). Optionally include a [y, x] point or [ymin, xmin, ymax, xmax] box. Does not change effector state.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        text: { type: Type.STRING, description: "Concise observation, <=280 chars." },
        target_yx: {
          type: Type.ARRAY,
          minItems: "2",
          maxItems: "2",
          items: { type: Type.INTEGER },
        },
        target_box: {
          type: Type.ARRAY,
          minItems: "4",
          maxItems: "4",
          items: { type: Type.INTEGER },
        },
      },
      required: ["text"],
    },
  });
  validators["report_observation"] = z.object({
    text: z.string().min(1).max(280),
    target_yx: yx.optional(),
    target_box: box.optional(),
  });

  declarations.push({
    name: "remember",
    description:
      "Record a durable lesson in short-term memory. Does not change effector state.",
    parameters: {
      type: Type.OBJECT,
      properties: { lesson: { type: Type.STRING } },
      required: ["lesson"],
    },
  });
  validators["remember"] = z.object({ lesson: z.string().min(1).max(280) });

  declarations.push({
    name: "request_replan",
    description:
      "Ask the slower planner tier to produce a new plan. Use when the situation has materially changed. Use AT MOST ONCE per major change. Does not change effector state.",
    parameters: {
      type: Type.OBJECT,
      properties: { reason: { type: Type.STRING } },
      required: ["reason"],
    },
  });
  validators["request_replan"] = z.object({ reason: z.string().min(1).max(280) });

  declarations.push({
    name: "task_complete",
    description:
      "The mission has been accomplished. Idles every effector, recenters tracked servos, clears short-term memory, and asks the operator for the next mission.",
    parameters: {
      type: Type.OBJECT,
      properties: { summary: { type: Type.STRING } },
      required: ["summary"],
    },
  });
  validators["task_complete"] = z.object({ summary: z.string().min(1).max(280) });
  motionTools.push("task_complete");

  return {
    declarations,
    validators,
    motionTools,
    setToolToEffector,
    pursueTargetEnabled,
    pursueTargetDriveEffector,
    homeBehavior,
    homeWireCommand,
  };
}

/**
 * Build a one-line description from an effector's id, semantics, and notes.
 * Used as the leading sentence of the function declaration's description.
 */
function buildEffectorDescription(
  eff: Extract<Manifest["effectors"][number], { kind: "continuous_state" }>,
): string {
  const head = `Command the '${eff.id}' effector.`;
  const stateNotes: string[] = [];
  for (const state of eff.states) {
    if (state === "idle") continue;
    const sem = eff.semantics?.[state];
    if (sem) stateNotes.push(`'${state}' = ${sem}`);
    else stateNotes.push(`'${state}'`);
  }
  const states = stateNotes.length ? ` States: ${stateNotes.join("; ")}.` : "";
  const notes = eff.notes ? ` ${eff.notes}` : "";
  return `${head}${states}${notes}`;
}

/** Helper: validate args against the catalog. Throws if name is unknown. */
export function validateCatalogArgs(
  catalog: ToolCatalog,
  name: string,
  rawArgs: unknown,
): unknown {
  const schema = catalog.validators[name];
  if (!schema) throw new Error(`unknown tool: ${name}`);
  return schema.parse(rawArgs ?? {});
}
