import type { ServerResponse } from 'node:http';

/**
 * Bounds every API request and tells the liveness probe when the control
 * plane is stuck.
 *
 * On 10/12 the token exchanges of a home hung on an outbound call that never
 * settled: clients timed out one after the other while the pod stayed "ready",
 * and only a restart cleared it. Here a request that has not answered within
 * `timeoutMs` gets a retryable 503, and once requests keep timing out with
 * none completing for `stallMs`, {@link healthy} turns false so that the
 * kubelet restarts the pod.
 */
export const REQUEST_TIMEOUT_MS = 30_000;
export const STALL_RESTART_MS = 60_000;

const TIMEOUT_BODY = JSON.stringify({
  error: {
    code: 'temporarily_unavailable',
    message: 'Service is temporarily unavailable',
    retryable: true,
  },
});

export class RequestWatchdog {
  readonly #timeoutMs: number;
  readonly #stallMs: number;
  readonly #now: () => number;
  #stalledSince: number | null = null;
  #timedOut = 0;

  constructor(options: Readonly<{
    readonly timeoutMs?: number;
    readonly stallMs?: number;
    readonly now?: () => number;
  }> = {}) {
    this.#timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.#stallMs = options.stallMs ?? STALL_RESTART_MS;
    this.#now = options.now ?? Date.now;
    for (const value of [this.#timeoutMs, this.#stallMs]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid watchdog delay');
    }
  }

  /** Requests answered by the watchdog since the process started. */
  get timedOut(): number {
    return this.#timedOut;
  }

  /** Arms the deadline of one request; call it before handing it to the API. */
  guard(response: ServerResponse): void {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      this.#timedOut += 1;
      this.#stalledSince ??= this.#now();
      if (response.headersSent) {
        response.destroy();
      } else {
        response.writeHead(503, {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json; charset=utf-8',
          'Retry-After': '5',
        }).end(TIMEOUT_BODY);
      }
      silence(response);
    }, this.#timeoutMs);
    timer.unref();
    response.once('close', () => {
      clearTimeout(timer);
      if (!expired && response.writableFinished) this.#stalledSince = null;
    });
  }

  /** False once requests have kept timing out, with none completing, for `stallMs`. */
  healthy(): boolean {
    return this.#stalledSince === null || this.#now() - this.#stalledSince < this.#stallMs;
  }
}

/**
 * The handler of an expired request may still answer later: drop that answer
 * instead of letting it throw ERR_HTTP_HEADERS_SENT.
 */
function silence(response: ServerResponse): void {
  const ignored = response as unknown as Record<string, unknown>;
  ignored.setHeader = () => response;
  ignored.removeHeader = () => undefined;
  ignored.writeHead = () => response;
  ignored.write = () => true;
  ignored.end = () => response;
}
