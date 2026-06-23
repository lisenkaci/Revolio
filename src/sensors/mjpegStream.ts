import { type Logger } from "../log.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface MjpegStreamOpts {
  /** The full MJPEG URL (e.g. http://10.0.0.205:5000/video_feed). */
  url: string;
}

/**
 * Persistent MJPEG (multipart/x-mixed-replace) stream parser.
 *
 * Holds only the most recent JPEG frame in memory (no queueing, no history).
 * Reconnects with exponential backoff on disconnect. Resilient to varying
 * boundary strings (Adeept's `app.py` uses `--frame`).
 */
export class MjpegStream {
  private latest: Buffer | null = null;
  private latestTs = 0;
  private abortController = new AbortController();
  private running = false;
  private firstFrameWaiters: Array<(b: Buffer) => void> = [];

  constructor(
    private readonly log: Logger,
    private readonly opts: MjpegStreamOpts,
  ) {}

  /** Start the persistent connection loop. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.abortController = new AbortController();
    void this.runLoop();
  }

  /** Stop the persistent connection loop. */
  stop(): void {
    this.running = false;
    this.abortController.abort();
    this.firstFrameWaiters = [];
  }

  /** The freshest frame, or null if none has been received yet. */
  getLatestFrame(): Buffer | null {
    return this.latest;
  }

  /** Age (ms) of the freshest frame; +Infinity if none. */
  latestFrameAgeMs(): number {
    return this.latest ? Date.now() - this.latestTs : Number.POSITIVE_INFINITY;
  }

  /** Wait for the first frame, or timeout. */
  async waitForFirstFrame(timeoutMs = 10_000): Promise<Buffer> {
    if (this.latest) return this.latest;
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.firstFrameWaiters = this.firstFrameWaiters.filter((w) => w !== resolve);
        reject(new Error(`no MJPEG frame within ${timeoutMs}ms`));
      }, timeoutMs);
      this.firstFrameWaiters.push((buf) => {
        clearTimeout(timer);
        resolve(buf);
      });
    });
  }

  // ---- internals ----

  private async runLoop(): Promise<void> {
    const url = this.opts.url;
    let attempt = 0;
    while (this.running) {
      try {
        await this.connectOnce(url);
        attempt = 0;
      } catch (err) {
        if (!this.running) return;
        const backoff = Math.min(5000, 250 * Math.pow(2, attempt));
        attempt += 1;
        this.log.warn(
          { url, err: (err as Error).message, attempt, backoff },
          "[mjpeg] connection failed; retrying",
        );
        await sleep(backoff);
      }
    }
  }

  private async connectOnce(url: string): Promise<void> {
    this.log.info({ url }, "[mjpeg] connecting");
    const res = await fetch(url, { signal: this.abortController.signal });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    const boundary = parseBoundary(contentType);
    if (!boundary) throw new Error(`no boundary in content-type: ${contentType}`);
    this.log.debug({ boundary }, "[mjpeg] parsed boundary");

    await this.parseStream(res.body, boundary);
  }

  private async parseStream(body: ReadableStream<Uint8Array>, boundary: string): Promise<void> {
    // The boundary in the body is preceded by "--" (per RFC 2046).
    const boundaryBytes = Buffer.from(`--${boundary}`);
    const headerSeparator = Buffer.from("\r\n\r\n");

    const reader = body.getReader();
    let buf = Buffer.alloc(0);

    while (this.running) {
      const { value, done } = await reader.read();
      if (done) throw new Error("MJPEG stream ended");
      buf = Buffer.concat([buf, Buffer.from(value)]);

      // Extract as many complete parts as we can find.
      while (true) {
        const startIdx = buf.indexOf(boundaryBytes);
        if (startIdx < 0) break;
        const headerStart = startIdx + boundaryBytes.length;
        const sepIdx = buf.indexOf(headerSeparator, headerStart);
        if (sepIdx < 0) break; // need more data
        const headers = buf.slice(headerStart, sepIdx).toString("utf8");
        const bodyStart = sepIdx + headerSeparator.length;
        const len = parseContentLength(headers);

        let payloadEnd: number;
        if (len !== null) {
          if (buf.length < bodyStart + len) break; // need more bytes
          payloadEnd = bodyStart + len;
        } else {
          // No content-length header: search for the next boundary.
          const nextIdx = buf.indexOf(boundaryBytes, bodyStart);
          if (nextIdx < 0) break;
          // Strip the trailing CRLF before the next boundary.
          payloadEnd = nextIdx;
          while (payloadEnd > bodyStart && (buf[payloadEnd - 1] === 0x0a || buf[payloadEnd - 1] === 0x0d)) {
            payloadEnd -= 1;
          }
        }

        const jpeg = Buffer.from(buf.slice(bodyStart, payloadEnd));
        this.onFrame(jpeg);

        // Advance past this part.
        buf = buf.slice(payloadEnd);
      }
    }
  }

  private onFrame(frame: Buffer): void {
    if (frame.length < 100) return; // sanity: skip absurdly small "frames"
    this.latest = frame;
    this.latestTs = Date.now();
    if (this.firstFrameWaiters.length > 0) {
      const waiters = this.firstFrameWaiters;
      this.firstFrameWaiters = [];
      for (const w of waiters) w(frame);
    }
  }
}

function parseBoundary(contentType: string): string | null {
  const match = /boundary=([^;]+)/i.exec(contentType);
  if (!match || !match[1]) return null;
  return match[1].trim().replace(/^"|"$/g, "");
}

function parseContentLength(headers: string): number | null {
  const match = /content-length:\s*(\d+)/i.exec(headers);
  if (!match || !match[1]) return null;
  return Number.parseInt(match[1], 10);
}
