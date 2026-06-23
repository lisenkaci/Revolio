/**
 * Generic WebSocket transport.
 *
 * Reads everything it needs from `manifest.transport` (URL, handshake
 * sequence, init commands, reply format). Reconnects with exponential
 * backoff and re-runs handshake + init each time. While disconnected,
 * commands are dropped (motion shouldn't queue across disconnects; the
 * core's reconnect handler decides what to do).
 *
 * Replaces the Adeept-specific brainstem client: same wire behavior,
 * driven by config rather than hardcoded constants.
 */
import WebSocket, { type RawData } from "ws";
import { EventEmitter } from "node:events";
import type { Logger } from "../log.js";
import type { WebsocketTransport, HandshakeStep } from "../manifest/schema.js";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 3000;

export interface WebsocketTransportEvents {
  ready: () => void;
  disconnected: (downtimeMs: number, reason: string) => void;
  reconnected: (downtimeMs: number) => void;
  /** A line received while in `ready` state (and not consumed by handshake). */
  message: (text: string) => void;
}

export interface WebsocketTransportOpts {
  /** Cap on total reconnect attempts before giving up. */
  maxDisconnectMs: number;
  /** When true, never opens a real socket; logs and pretends to be ready. */
  dryRun: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class WebsocketTransportClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private state:
    | "idle"
    | "connecting"
    | "handshaking"
    | "ready"
    | "closed" = "idle";
  private readyResolvers: Array<() => void> = [];
  private readyRejecters: Array<(err: Error) => void> = [];
  private handshakeStepIdx = 0;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private lastDisconnectAt: number | null = null;
  private closedByUser = false;

  constructor(
    private readonly cfg: WebsocketTransport,
    private readonly opts: WebsocketTransportOpts,
    private readonly log: Logger,
  ) {
    super();
  }

  override on<K extends keyof WebsocketTransportEvents>(
    event: K,
    listener: WebsocketTransportEvents[K],
  ): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }
  override emit<K extends keyof WebsocketTransportEvents>(
    event: K,
    ...args: Parameters<WebsocketTransportEvents[K]>
  ): boolean {
    return super.emit(event, ...args);
  }

  isReady(): boolean {
    return this.state === "ready";
  }

  isClosed(): boolean {
    return this.state === "closed";
  }

  async connect(): Promise<void> {
    if (this.opts.dryRun) {
      this.log.warn("[transport:ws] dry-run mode: no WebSocket will be opened");
      this.state = "ready";
      return;
    }
    if (this.state === "ready") return;
    return new Promise<void>((resolve, reject) => {
      this.readyResolvers.push(resolve);
      this.readyRejecters.push(reject);
      if (this.state === "idle" || this.state === "closed") {
        this.openSocket();
      }
    });
  }

  /**
   * Send a single wire frame (or several in order). In dry-run, just logs.
   * Drops if not ready (motion should not queue across disconnects).
   */
  async send(cmd: string | readonly string[]): Promise<void> {
    const cmds = Array.isArray(cmd) ? cmd : [cmd as string];
    if (this.opts.dryRun) {
      for (const c of cmds) this.log.info({ cmd: c }, "[transport:ws dry-run] send");
      return;
    }
    if (this.state === "closed") return;
    if (this.state !== "ready") {
      this.log.warn({ cmds, state: this.state }, "[transport:ws] dropping cmd (not ready)");
      return;
    }
    for (const c of cmds) this.ws?.send(c);
  }

  async close(): Promise<void> {
    this.closedByUser = true;
    this.state = "closed";
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    for (const reject of this.readyRejecters) reject(new Error("transport closed"));
    this.readyResolvers = [];
    this.readyRejecters = [];
  }

  // ---- internals ----

  private openSocket(): void {
    if (this.closedByUser) return;
    this.state = "connecting";
    this.log.info(
      { url: this.cfg.url, attempt: this.reconnectAttempt },
      "[transport:ws] connecting",
    );

    const ws = new WebSocket(this.cfg.url, { handshakeTimeout: 5000 });
    this.ws = ws;

    ws.once("open", () => {
      this.log.debug("[transport:ws] socket open");
      this.state = "handshaking";
      this.handshakeStepIdx = 0;
      void this.advanceHandshake();
    });

    ws.on("message", (raw: RawData) => this.handleMessage(raw.toString()));
    ws.on("error", (err) =>
      this.log.warn({ err: err.message }, "[transport:ws] socket error"),
    );
    ws.once("close", (code, reasonBuf) => {
      const reason = reasonBuf.toString() || `code=${code}`;
      this.handleClose(reason);
    });
  }

  /**
   * Send the next handshake step (or finish handshake if no more steps).
   * The matching `wait_for_regex` is checked in handleMessage.
   */
  private async advanceHandshake(): Promise<void> {
    const handshake = this.cfg.handshake ?? [];
    if (this.handshakeStepIdx >= handshake.length) {
      // No more steps - run init then mark ready.
      await this.finishHandshake();
      return;
    }
    const step = handshake[this.handshakeStepIdx];
    if (!step) return;
    this.log.debug(
      { step: this.handshakeStepIdx, send: step.send, wait: step.wait_for_regex },
      "[transport:ws] handshake step",
    );
    this.ws?.send(step.send);
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = setTimeout(() => {
      this.log.error(
        { step: this.handshakeStepIdx, send: step.send },
        "[transport:ws] handshake step timed out",
      );
      try {
        this.ws?.close();
      } catch {
        /* ignore */
      }
    }, step.timeout_ms ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
  }

  private async finishHandshake(): Promise<void> {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    // Run init commands (one-shots after handshake).
    for (const cmd of this.cfg.init ?? []) {
      this.ws?.send(cmd);
    }
    const downtimeMs = this.lastDisconnectAt ? Date.now() - this.lastDisconnectAt : 0;
    this.lastDisconnectAt = null;
    this.reconnectAttempt = 0;
    this.state = "ready";
    for (const resolve of this.readyResolvers) resolve();
    this.readyResolvers = [];
    this.readyRejecters = [];
    if (downtimeMs > 0) this.emit("reconnected", downtimeMs);
    else this.emit("ready");
  }

  private handleMessage(msg: string): void {
    if (this.state === "handshaking") {
      const handshake = this.cfg.handshake ?? [];
      const step: HandshakeStep | undefined = handshake[this.handshakeStepIdx];
      if (!step) return;
      const re = new RegExp(step.wait_for_regex);
      if (re.test(msg)) {
        this.log.debug(
          { step: this.handshakeStepIdx, msg: msg.slice(0, 80) },
          "[transport:ws] handshake step ok",
        );
        if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
        this.handshakeStepIdx += 1;
        void this.advanceHandshake();
        return;
      }
      // Not a match yet; wait for the next message.
      return;
    }

    if (this.state === "ready") {
      // Forward to consumers (e.g. the BuiltinDriver routes telemetry replies).
      this.emit("message", msg);
    }
  }

  private handleClose(reason: string): void {
    if (this.closedByUser) return;
    const wasReady = this.state === "ready";
    if (this.lastDisconnectAt === null) this.lastDisconnectAt = Date.now();
    this.state = "idle";
    this.ws = null;
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    const downtime = Date.now() - this.lastDisconnectAt;
    this.log.warn({ reason, wasReady, downtime }, "[transport:ws] disconnected");
    if (wasReady) this.emit("disconnected", downtime, reason);

    if (downtime > this.opts.maxDisconnectMs) {
      this.log.error(
        { downtime },
        "[transport:ws] disconnect exceeded maxDisconnectMs, giving up",
      );
      for (const reject of this.readyRejecters)
        reject(new Error(`disconnect > ${this.opts.maxDisconnectMs}ms`));
      this.readyRejecters = [];
      this.state = "closed";
      return;
    }

    const backoff = Math.min(5000, 250 * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    void sleep(backoff).then(() => this.openSocket());
  }
}
