/**
 * Driver interface.
 *
 * A Driver is the single layer of indirection between the agent core and the
 * physical robot. The framework ships a `BuiltinDriver` that fulfils this
 * interface entirely from the manifest YAML using built-in transports
 * (WebSocket, HTTP, ...) and built-in sensor adapters (MJPEG, telemetry).
 *
 * If a robot needs custom protocol handling that the manifest cannot
 * express, it can supply its own driver via the manifest's `driver.module`
 * field. (No bundled robot needs this today.)
 *
 * The framework's contract:
 *   1. The core calls `connect()` once at boot. The driver is responsible
 *      for any handshake, authentication, init commands, and sensor
 *      subscription setup.
 *   2. The core calls `setEffectorState(id, state)` only on actual state
 *      transitions; continuous-state dedupe happens above the driver.
 *   3. The core calls `getSensorHandle(id)` once per declared sensor at
 *      boot to wire sensor data into the prompt / STM.
 *   4. The core calls `close()` once at shutdown.
 *
 * Drivers must be safe to call `setEffectorState` concurrently for
 * different effector ids (different axes can move independently); the
 * core serializes calls within a single effector id.
 */
import type { EventEmitter } from "node:events";

/**
 * A handle the framework holds onto for the lifetime of the agent. Each
 * declared sensor has one. The shape varies by sensor kind; use the
 * type guards in `src/sensors/registry.ts` to narrow.
 */
export type SensorHandle =
  | ImageStreamHandle
  | TelemetryJsonHandle;

export interface ImageStreamHandle {
  kind: "image_stream";
  /** Latest JPEG frame buffer, or null if none received yet. */
  getLatestFrame(): Buffer | null;
  /** Wall-clock ms since the latest frame. Infinity if no frame received. */
  latestFrameAgeMs(): number;
  /** Resolve once the first frame is in. */
  waitForFirstFrame(timeoutMs: number): Promise<void>;
  /** Stop the underlying stream. */
  stop(): void;
}

export interface TelemetryJsonHandle {
  kind: "telemetry_json";
  /** Manually trigger one fetch (the periodic poll runs separately). */
  request(): Promise<void>;
  /** Stop the periodic poll. */
  stop(): void;
}

/**
 * Lifecycle events the driver emits. The core wires these to the agent's
 * dispatcher (abort inflight calls on disconnect, mark positions unknown
 * on reconnect, etc.).
 */
export interface DriverEvents {
  ready: () => void;
  disconnected: (downtimeMs: number, reason: string) => void;
  reconnected: (downtimeMs: number) => void;
  /** Free-form structured log message that the core forwards to STM. */
  stm_event: (text: string) => void;
}

export interface Driver extends EventEmitter {
  connect(): Promise<void>;
  close(): Promise<void>;
  isReady(): boolean;

  /**
   * Apply an effector state transition. The framework only calls this on
   * real transitions (continuous-state dedupe happens above). For
   * effectors whose `commands[state]` is an array, the driver MUST send
   * each wire string in order before resolving.
   */
  setEffectorState(effectorId: string, state: string): Promise<void>;

  /**
   * Return the sensor handle for a declared sensor. Called once per
   * sensor at boot.
   */
  getSensorHandle(sensorId: string): SensorHandle;

  /**
   * Called once per `tickMs`. The driver fans out to its periodic
   * sensors (e.g. telemetry pollers) so the agent core doesn't need to
   * schedule them. May be a no-op for drivers without periodic sensors.
   */
  tick(): void;
}
