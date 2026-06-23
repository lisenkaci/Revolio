/**
 * Sensor kind registry.
 *
 * Each sensor `kind` declared in the manifest maps to a factory that the
 * BuiltinDriver invokes to construct the runtime handle. Adding support
 * for a new sensor kind = registering a new factory here + extending
 * `manifest.schema.ts` with its variant.
 *
 * The factories return objects that satisfy `SensorHandle` from
 * `src/driver/types.ts`. They own their underlying network resource and
 * stop it cleanly when `handle.stop()` is called.
 */
import type { Logger } from "../log.js";
import type {
  ImageStreamSensor,
  TelemetryJsonSensor,
} from "../manifest/schema.js";
import type {
  ImageStreamHandle,
  TelemetryJsonHandle,
} from "../driver/types.js";
import { MjpegStream } from "./mjpegStream.js";

/**
 * Build an `image_stream` handle. The driver is expected to call
 * `stream.start()` once the transport is healthy.
 */
export function createImageStream(
  sensor: ImageStreamSensor,
  log: Logger,
): { handle: ImageStreamHandle; start(): void } {
  if (sensor.transport.type !== "mjpeg_http") {
    throw new Error(
      `image_stream sensor '${sensor.id}': transport.type must be mjpeg_http`,
    );
  }
  const stream = new MjpegStream(
    log.child({ module: `sensor:${sensor.id}` }),
    { url: sensor.transport.url },
  );
  return {
    handle: {
      kind: "image_stream",
      getLatestFrame: () => stream.getLatestFrame(),
      latestFrameAgeMs: () => stream.latestFrameAgeMs(),
      waitForFirstFrame: async (t) => {
        await stream.waitForFirstFrame(t);
      },
      stop: () => stream.stop(),
    },
    start: () => stream.start(),
  };
}

/**
 * Caller-supplied glue for telemetry polling: the sensor sends a wire
 * command via `sendCmd` and consumes JSON replies via `consumeReply` (the
 * driver routes incoming messages here based on `response_title`).
 */
export interface TelemetryPollerHooks {
  /** Send the request command over the robot's main transport. */
  sendCmd(cmd: string): Promise<void>;
  /** Whether the transport is currently ready to accept commands. */
  isTransportReady(): boolean;
  /** Forward a parsed STM line to the agent core. */
  emitStmEvent(line: string): void;
}

export interface TelemetryPoller {
  handle: TelemetryJsonHandle;
  /** Called by the driver each tick. The poller decides internally whether
   *  to send a request based on `every_n_ticks`. */
  onTick(tickCount: number): void;
  /** Called by the driver when a JSON reply matches our `response_title`. */
  consumeReply(data: unknown): void;
}

export function createTelemetryPoller(
  sensor: TelemetryJsonSensor,
  hooks: TelemetryPollerHooks,
): TelemetryPoller {
  let stopped = false;
  const handle: TelemetryJsonHandle = {
    kind: "telemetry_json",
    request: async () => {
      if (stopped) return;
      if (!hooks.isTransportReady()) return;
      await hooks.sendCmd(sensor.request.send);
    },
    stop: () => {
      stopped = true;
    },
  };
  return {
    handle,
    onTick(tickCount: number): void {
      if (stopped) return;
      const every = sensor.request.every_n_ticks;
      if (every <= 0) return;
      if (tickCount % every !== 0) return;
      void handle.request();
    },
    consumeReply(data: unknown): void {
      if (stopped) return;
      const arr = Array.isArray(data) ? data : [data];
      const text = formatTemplate(sensor.request.stm_format, arr);
      hooks.emitStmEvent(text);
    },
  };
}

/** Tiny `{0}, {1}, ...` template renderer. Missing indices render as empty. */
export function formatTemplate(tpl: string, args: readonly unknown[]): string {
  return tpl.replace(/\{(\d+)\}/g, (_m, i) => {
    const v = args[Number(i)];
    if (v === undefined || v === null) return "";
    return typeof v === "string" ? v : JSON.stringify(v);
  });
}
