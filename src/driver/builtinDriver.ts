/**
 * Built-in driver: implements `Driver` entirely from the manifest.
 *
 * For most robots this is the only driver needed. It:
 *   - opens the manifest's `transport` (only `websocket` supported in v1)
 *   - exposes `setEffectorState(id, state)` by sending the manifest's
 *     `commands[state]` (string or string[]) over the transport
 *   - constructs sensor handles from the manifest's `sensors` block via
 *     the sensor registry (see `src/sensors/registry.ts`)
 *   - schedules periodic telemetry polls itself (drivers own this; the
 *     core just calls `driver.tick()` every tickMs)
 *   - forwards lifecycle events (ready / disconnected / reconnected) and
 *     stm_event lines to the agent core
 *
 * Robots whose protocol can't be expressed declaratively can ship their
 * own driver via `manifest.driver.module` and bypass this entirely.
 */
import { EventEmitter } from "node:events";
import type { Logger } from "../log.js";
import type {
  Manifest,
  ContinuousStateEffector,
  ImageStreamSensor,
  TelemetryJsonSensor,
} from "../manifest/schema.js";
import type {
  Driver,
  SensorHandle,
} from "./types.js";
import { WebsocketTransportClient } from "../transports/websocket.js";
import {
  createImageStream,
  createTelemetryPoller,
  type TelemetryPoller,
} from "../sensors/registry.js";

export interface BuiltinDriverOpts {
  /** Cap on total reconnect downtime before declaring the connection dead. */
  maxDisconnectMs: number;
  /** When true, the driver pretends to be ready and just logs every
   *  effector command. No socket is opened, no sensors run. */
  dryRun: boolean;
}

export class BuiltinDriver extends EventEmitter implements Driver {
  private readonly transport: WebsocketTransportClient;
  private readonly effectorIndex = new Map<string, ContinuousStateEffector>();
  private readonly sensorHandles = new Map<string, SensorHandle>();
  private readonly imageStreamStarters: Array<() => void> = [];
  private readonly imageStreamStoppers: Array<() => void> = [];
  private readonly telemetryPollers = new Map<string, {
    sensor: TelemetryJsonSensor;
    poller: TelemetryPoller;
  }>();
  private tickCount = 0;

  constructor(
    private readonly manifest: Manifest,
    private readonly opts: BuiltinDriverOpts,
    private readonly log: Logger,
  ) {
    super();
    if (manifest.transport.type !== "websocket") {
      throw new Error(
        `BuiltinDriver: transport.type=${manifest.transport.type} not supported in v1; supported: websocket`,
      );
    }
    this.transport = new WebsocketTransportClient(
      manifest.transport,
      { maxDisconnectMs: opts.maxDisconnectMs, dryRun: opts.dryRun },
      log.child({ module: "transport:ws" }),
    );

    this.transport.on("ready", () => this.emit("ready"));
    this.transport.on("disconnected", (downtime, reason) =>
      this.emit("disconnected", downtime, reason),
    );
    this.transport.on("reconnected", (downtime) =>
      this.emit("reconnected", downtime),
    );

    for (const eff of manifest.effectors) {
      if (eff.kind === "continuous_state") this.effectorIndex.set(eff.id, eff);
    }

    for (const sensor of manifest.sensors) {
      if (sensor.kind === "image_stream") this.buildImageStream(sensor);
      else if (sensor.kind === "telemetry_json") this.buildTelemetry(sensor);
    }

    this.transport.on("message", (msg) => this.handleTransportMessage(msg));
  }

  isReady(): boolean {
    return this.transport.isReady();
  }

  async connect(): Promise<void> {
    await this.transport.connect();
    if (!this.opts.dryRun) {
      for (const start of this.imageStreamStarters) start();
    }
  }

  async close(): Promise<void> {
    for (const stop of this.imageStreamStoppers) stop();
    for (const { poller } of this.telemetryPollers.values()) poller.handle.stop();
    await this.transport.close();
  }

  async setEffectorState(effectorId: string, state: string): Promise<void> {
    const eff = this.effectorIndex.get(effectorId);
    if (!eff) {
      this.log.warn({ effectorId }, "[driver] setEffectorState: unknown effector");
      return;
    }
    if (!eff.states.includes(state)) {
      this.log.warn({ effectorId, state }, "[driver] setEffectorState: invalid state");
      return;
    }
    const cmds = eff.commands[state];
    if (cmds === undefined) {
      this.log.warn({ effectorId, state }, "[driver] no command for state");
      return;
    }
    await this.transport.send(cmds);
  }

  getSensorHandle(sensorId: string): SensorHandle {
    const h = this.sensorHandles.get(sensorId);
    if (!h) throw new Error(`unknown sensor id: ${sensorId}`);
    return h;
  }

  /**
   * Called by the agent core once per `tickMs`. The driver fans out to
   * its periodic sensors (telemetry pollers), so the core doesn't need
   * to know about them.
   */
  tick(): void {
    if (this.opts.dryRun) return;
    this.tickCount += 1;
    for (const { poller } of this.telemetryPollers.values()) {
      poller.onTick(this.tickCount);
    }
  }

  /** Send a raw wire command. Escape hatch for tools that need bespoke
   *  commands (e.g. home_servos via wire_command). */
  async sendRaw(cmd: string | readonly string[]): Promise<void> {
    await this.transport.send(cmd);
  }

  /** External helper: trigger one specific telemetry poll on demand. */
  triggerTelemetry(sensorId: string): void {
    const entry = this.telemetryPollers.get(sensorId);
    if (entry) void entry.poller.handle.request();
  }

  // ---- internal: sensor builders ----

  private buildImageStream(sensor: ImageStreamSensor): void {
    const { handle, start } = createImageStream(sensor, this.log);
    this.sensorHandles.set(sensor.id, handle);
    this.imageStreamStarters.push(start);
    this.imageStreamStoppers.push(() => handle.stop());
  }

  private buildTelemetry(sensor: TelemetryJsonSensor): void {
    const poller = createTelemetryPoller(sensor, {
      sendCmd: (cmd) => this.transport.send(cmd),
      isTransportReady: () => this.transport.isReady(),
      emitStmEvent: (line) => this.emit("stm_event", line),
    });
    this.sensorHandles.set(sensor.id, poller.handle);
    this.telemetryPollers.set(sensor.id, { sensor, poller });
  }

  private handleTransportMessage(msg: string): void {
    if (
      this.manifest.transport.type === "websocket" &&
      this.manifest.transport.reply_format === "json_with_title"
    ) {
      try {
        const parsed = JSON.parse(msg) as { title?: string; data?: unknown };
        const title = parsed.title;
        if (title) {
          for (const { sensor, poller } of this.telemetryPollers.values()) {
            if (sensor.request.response_title === title) {
              poller.consumeReply(parsed.data);
            }
          }
        }
        return;
      } catch {
        this.log.trace({ msg }, "[driver] non-JSON message dropped");
      }
    }
    // raw_lines fallback: any poller whose response_title appears in the
    // line consumes it.
    for (const { sensor, poller } of this.telemetryPollers.values()) {
      if (msg.includes(sensor.request.response_title)) {
        poller.consumeReply(msg);
      }
    }
  }
}
