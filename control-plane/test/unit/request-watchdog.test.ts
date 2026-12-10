import { describe, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { RequestWatchdog } from '../../src/request-watchdog.js';

async function serve(
  watchdog: RequestWatchdog,
  handler: (respond: (status: number) => void, path: string) => void,
): Promise<{ readonly url: string; readonly server: Server }> {
  const server = createServer((request, response) => {
    watchdog.guard(response);
    handler((status) => {
      response.statusCode = status;
      response.setHeader('Content-Type', 'text/plain');
      response.end('late');
    }, request.url ?? '/');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

describe('request watchdog', () => {
  test('answers a hung request with a retryable 503 and ignores the late answer', async () => {
    const watchdog = new RequestWatchdog({ timeoutMs: 50 });
    let late: (() => void) | null = null;
    const { url, server } = await serve(watchdog, (respond) => {
      late = () => respond(200);
    });
    try {
      const started = Date.now();
      const response = await fetch(`${url}/v1/access-tokens:exchange`);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('5');
      expect((await response.json()).error.code).toBe('temporarily_unavailable');
      expect(() => late?.()).not.toThrow();
      expect(watchdog.timedOut).toBe(1);
    } finally {
      server.close();
    }
  });

  test('turns unhealthy only after requests keep timing out with none completing', async () => {
    let now = 1_000;
    const watchdog = new RequestWatchdog({ timeoutMs: 30, stallMs: 60_000, now: () => now });
    const { url, server } = await serve(watchdog, (respond, path) => {
      if (path === '/ok') respond(200);
    });
    try {
      expect(watchdog.healthy()).toBe(true);
      expect((await fetch(`${url}/hang`)).status).toBe(503);
      expect(watchdog.healthy()).toBe(true);
      now += 59_999;
      expect(watchdog.healthy()).toBe(true);
      now += 1;
      expect(watchdog.healthy()).toBe(false);
      expect((await fetch(`${url}/ok`)).status).toBe(200);
      expect(watchdog.healthy()).toBe(true);
    } finally {
      server.close();
    }
  });
});
