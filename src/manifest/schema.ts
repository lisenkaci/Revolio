/**
 * Robot manifest schema.
 *
 * Every robot under `robots/<name>/` ships a `manifest.yaml` that this schema
 * validates. The runtime is robot-agnostic; everything robot-specific lives
 * here, so adding a new robot is "drop a new YAML + ltm.md" rather than
 * "edit src/".
 *
 * See `docs/MANIFEST.md` for the full reference. The schema is intentionally
 * rich enough to express the Adeept RaspTank Metal entirely declaratively
 * (auth handshake, multi-command stop, telemetry polling, home-bug workaround)
 * so that the reference robot doubles as the most thorough example.
 */
import { z } from "zod";

const NameSchema = z
  .string()
  .min(1)
  .regex(/^[a-z][a-z0-9_-]*$/i, "must be a valid identifier");

const CommandStringOrSeq = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

export const IdentitySchema = z.object({
  name: NameSchema,
  display_name: z.string().min(1).optional(),
  description: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Transport (the wire to the robot)
// ---------------------------------------------------------------------------

const HandshakeStepSchema = z.object({
  /** Literal string to send (after manifest env interpolation). */
  send: z.string().min(1),
  /** Regex to match a line in the response stream before continuing. */
  wait_for_regex: z.string().min(1),
  /** How long to wait before failing the step. */
  timeout_ms: z.number().int().positive().default(3000),
});
export type HandshakeStep = z.infer<typeof HandshakeStepSchema>;

const WebsocketTransportSchema = z.object({
  type: z.literal("websocket"),
  url: z.string().min(1),
  /** Optional list of send/wait steps to run after socket open. */
  handshake: z.array(HandshakeStepSchema).optional(),
  /** Wire strings to send once after handshake completes. */
  init: z.array(z.string().min(1)).optional(),
  /** Reply parsing. The Adeept replies with JSON of shape
   *  `{ "status": "ok", "title": "<cmd>", "data": ... }`. Other robots may
   *  use plain text. Default: jsonl with a `title` field used to route
   *  telemetry replies. */
  reply_format: z.enum(["json_with_title", "raw_lines"]).default("json_with_title"),
});
export type WebsocketTransport = z.infer<typeof WebsocketTransportSchema>;

const HttpTransportSchema = z.object({
  type: z.literal("http"),
  base_url: z.string().min(1),
  /** Per-request timeout. */
  timeout_ms: z.number().int().positive().default(2000),
});
export type HttpTransport = z.infer<typeof HttpTransportSchema>;

export const TransportSchema = z.discriminatedUnion("type", [
  WebsocketTransportSchema,
  HttpTransportSchema,
]);
export type Transport = z.infer<typeof TransportSchema>;

// ---------------------------------------------------------------------------
// Defaults (framework tunables; env vars override)
// ---------------------------------------------------------------------------

export const DefaultsSchema = z
  .object({
    tick_ms: z.number().int().positive().default(500),
    watchdog_ms: z.number().int().positive().default(3000),
    watchdog_poll_ms: z.number().int().positive().default(100),
    planner_interval_ms: z.number().int().nonnegative().default(15000),
    axis_reverse_pause_ms: z.number().int().nonnegative().default(0),
    default_drive_speed: z.number().int().min(0).max(100).default(30),
    stagger_budget_ms: z.number().int().positive().default(2500),
    max_inflight: z.number().int().positive().default(3),
    frame_max_edge: z.number().int().positive().default(512),
    jpeg_quality: z.number().int().min(1).max(100).default(80),
    telemetry_every_n_ticks: z.number().int().nonnegative().default(20),
    planner_thinking_budget: z.number().int().nonnegative().default(2048),
  })
  .default({});
export type Defaults = z.infer<typeof DefaultsSchema>;

// ---------------------------------------------------------------------------
// Sensors
// ---------------------------------------------------------------------------

const ImageStreamSensorSchema = z.object({
  id: NameSchema,
  kind: z.literal("image_stream"),
  /** Where this sensor's data lands in the agent prompt. */
  binding: z.literal("reflex_vision"),
  transport: z.object({
    type: z.literal("mjpeg_http"),
    url: z.string().min(1),
  }),
  options: z
    .object({
      max_edge_px: z.number().int().positive().optional(),
      jpeg_quality: z.number().int().min(1).max(100).optional(),
    })
    .default({}),
});
export type ImageStreamSensor = z.infer<typeof ImageStreamSensorSchema>;

const TelemetryJsonSensorSchema = z.object({
  id: NameSchema,
  kind: z.literal("telemetry_json"),
  binding: z.literal("stm_event"),
  request: z.object({
    /** Wire command to send (uses the robot's main transport). */
    send: z.string().min(1),
    /** Reply title to match (with reply_format=json_with_title). */
    response_title: z.string().min(1),
    /** Send this many ticks. 0 = on demand only. */
    every_n_ticks: z.number().int().nonnegative().default(20),
    /** Format string applied to the reply's `data` array, with `{0}`,
     *  `{1}`, ... placeholders. The result is appended to STM as a system
     *  event. */
    stm_format: z.string().min(1),
  }),
});
export type TelemetryJsonSensor = z.infer<typeof TelemetryJsonSensorSchema>;

export const SensorSchema = z.discriminatedUnion("kind", [
  ImageStreamSensorSchema,
  TelemetryJsonSensorSchema,
]);
export type Sensor = z.infer<typeof SensorSchema>;

// ---------------------------------------------------------------------------
// Effectors
// ---------------------------------------------------------------------------

const PositionSchema = z.object({
  /** Set true to enable client-side dead-reckoning of the angle. */
  tracked: z.literal(true),
  init_angle: z.number(),
  min_angle: z.number(),
  max_angle: z.number(),
  /** Approximate degrees per second of motion in either direction. */
  rate_deg_per_sec: z.number().positive(),
  /** Per non-idle state, +1 = command increases angle, -1 = decreases. */
  direction: z.record(z.string(), z.union([z.literal(1), z.literal(-1)])),
  /** Non-idle states whose direction would push past `min_angle`. Used
   *  to render the "SERVO LIMITS" hint into the prompt. Auto-derived
   *  from `direction` if omitted. */
  at_min_blocks: z.array(z.string()).optional(),
  at_max_blocks: z.array(z.string()).optional(),
});
export type PositionSpec = z.infer<typeof PositionSchema>;

const ContinuousStateEffectorSchema = z.object({
  id: NameSchema,
  kind: z.literal("continuous_state"),
  /** All states, including `idle`. The first state must be `idle`. */
  states: z.array(z.string().min(1)).min(2),
  /** Optional human-readable description per state, used to populate
   *  the LTM body description. Keys must be a subset of `states`. */
  semantics: z.record(z.string(), z.string()).optional(),
  /** Map of state -> wire string (or sequence of wire strings). The
   *  framework sends these on transitions. Must cover every state. */
  commands: z.record(z.string(), CommandStringOrSeq),
  /** Optional client-side position model. Present only when
   *  `tracked: true`; absent for unbounded effectors like a tank base. */
  position: PositionSchema.optional(),
  /** Free-form notes for the LTM body description. */
  notes: z.string().optional(),
});
export type ContinuousStateEffector = z.infer<typeof ContinuousStateEffectorSchema>;

export const EffectorSchema = z.discriminatedUnion("kind", [
  ContinuousStateEffectorSchema,
]);
export type Effector = z.infer<typeof EffectorSchema>;

/**
 * Cross-field validation for a single effector: states must include `idle`
 * first, every state must have a `commands` entry, and (if `position` is
 * set) every non-idle state must have a `direction` entry. Applied at the
 * manifest level so the discriminatedUnion above stays a plain ZodObject.
 */
function validateEffectorShape(
  eff: Effector,
  ctx: z.RefinementCtx,
  basePath: (string | number)[],
): void {
  if (eff.kind !== "continuous_state") return;
  if (eff.states[0] !== "idle") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `effector '${eff.id}': the first state must be 'idle'`,
      path: [...basePath, "states"],
    });
  }
  for (const s of eff.states) {
    if (eff.commands[s] === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `effector '${eff.id}': commands missing entry for state '${s}'`,
        path: [...basePath, "commands"],
      });
    }
  }
  if (eff.position) {
    for (const s of eff.states) {
      if (s === "idle") continue;
      if (eff.position.direction[s] === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `effector '${eff.id}': position.direction missing entry for state '${s}'`,
          path: [...basePath, "position", "direction"],
        });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Builtin tools
// ---------------------------------------------------------------------------

export const BuiltinToolsSchema = z
  .object({
    pursue_target: z
      .object({
        enabled: z.boolean().default(true),
        /** Effector id whose states `forward`, `turn_left`, `turn_right`
         *  the tool will drive when targeting [y,x]. */
        drive_effector: NameSchema.default("drive"),
      })
      .default({}),
    home_servos: z
      .object({
        enabled: z.boolean().default(true),
        /** "wire_command": send a literal wire command to home all servos.
         *  "client_side_recenter": replicate via per-axis wiggles (used by
         *  the Adeept due to a Pi-side bug in its home handler).
         *  "disabled": tool is not exposed. */
        via: z
          .enum(["wire_command", "client_side_recenter", "disabled"])
          .default("client_side_recenter"),
        /** Only used when via=wire_command: the wire string to send. */
        wire_command: z.string().optional(),
      })
      .default({}),
    stop_all: z
      .object({ enabled: z.boolean().default(true) })
      .default({}),
    pursue_disabled_when_drive_missing: z.boolean().default(true),
  })
  .default({});
export type BuiltinTools = z.infer<typeof BuiltinToolsSchema>;

// ---------------------------------------------------------------------------
// Driver override (escape hatch for robots that need custom TS code)
// ---------------------------------------------------------------------------

export const DriverOverrideSchema = z.object({
  /** Path (relative to manifest.yaml) to a TS module exporting a
   *  `createDriver` factory. When present, the framework loads it instead
   *  of using the BuiltinDriver. */
  module: z.string().min(1),
  config: z.record(z.string(), z.unknown()).optional(),
});
export type DriverOverride = z.infer<typeof DriverOverrideSchema>;

// ---------------------------------------------------------------------------
// Top-level manifest
// ---------------------------------------------------------------------------

export const ManifestSchema = z
  .object({
    identity: IdentitySchema,
    transport: TransportSchema,
    driver: DriverOverrideSchema.optional(),
    defaults: DefaultsSchema,
    sensors: z.array(SensorSchema).min(1),
    effectors: z.array(EffectorSchema).min(1),
    builtin_tools: BuiltinToolsSchema,
  })
  .superRefine((m, ctx) => {
    // Per-effector cross-field validation (states cover commands, etc.).
    m.effectors.forEach((eff, i) => {
      validateEffectorShape(eff, ctx, ["effectors", i]);
    });
    // Effector ids must be unique.
    const ids = new Set<string>();
    m.effectors.forEach((eff, i) => {
      if (ids.has(eff.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate effector id '${eff.id}'`,
          path: ["effectors", i, "id"],
        });
      }
      ids.add(eff.id);
    });
    // Sensor ids must be unique.
    const sids = new Set<string>();
    m.sensors.forEach((s, i) => {
      if (sids.has(s.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate sensor id '${s.id}'`,
          path: ["sensors", i, "id"],
        });
      }
      sids.add(s.id);
    });
    // pursue_target.drive_effector must reference an existing effector if
    // pursue_target is enabled.
    if (m.builtin_tools.pursue_target.enabled) {
      const driveId = m.builtin_tools.pursue_target.drive_effector;
      const drive = m.effectors.find((e) => e.id === driveId);
      if (!drive) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `pursue_target.drive_effector references unknown effector '${driveId}'`,
          path: ["builtin_tools", "pursue_target", "drive_effector"],
        });
      }
    }
  });
export type Manifest = z.infer<typeof ManifestSchema>;

/**
 * Helper: pick the `image_stream` sensor that binds to reflex vision (the
 * core agent expects exactly one). Returns null if none declared.
 */
export function findReflexVisionSensor(m: Manifest): ImageStreamSensor | null {
  for (const s of m.sensors) {
    if (s.kind === "image_stream" && s.binding === "reflex_vision") return s;
  }
  return null;
}

/** Helper: find an effector by id. */
export function findEffector(m: Manifest, id: string): Effector | undefined {
  return m.effectors.find((e) => e.id === id);
}
