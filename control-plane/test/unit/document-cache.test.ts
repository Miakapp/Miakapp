import { describe, expect, test } from 'bun:test';

import type { DocumentReference, DocumentSnapshot } from 'firebase-admin/firestore';

import { DocumentCache } from '../../src/document-cache.js';

function reference(path: string) {
  let reads = 0;
  let version = 0;
  let release: (() => void) | null = null;
  let held = false;
  const ref = {
    path,
    get: async () => {
      reads += 1;
      const seen = version;
      if (held) await new Promise<void>((resolve) => { release = resolve; });
      return { exists: seen > 0, version: seen } as unknown as DocumentSnapshot;
    },
  } as unknown as DocumentReference;
  return {
    ref,
    reads: () => reads,
    write: () => { version += 1; },
    hold: () => { held = true; },
    release: () => { held = false; release?.(); },
  };
}

const versionOf = (snapshot: DocumentSnapshot) => (snapshot as unknown as { version: number }).version;

describe('document cache', () => {
  test('serves a document from memory until it expires', async () => {
    let now = 1_000;
    const cache = new DocumentCache({ ttlMs: 600_000, now: () => now });
    const doc = reference('controlHomes/ma-maison');
    doc.write();
    await cache.get(doc.ref);
    await cache.get(doc.ref);
    expect(doc.reads()).toBe(1);
    now += 599_999;
    await cache.get(doc.ref);
    expect(doc.reads()).toBe(1);
    now += 1;
    await cache.get(doc.ref);
    expect(doc.reads()).toBe(2);
  });

  test('caches a missing document too', async () => {
    const cache = new DocumentCache({ ttlMs: 60_000 });
    const doc = reference('controlHomes/deleted');
    expect((await cache.get(doc.ref)).exists).toBe(false);
    expect((await cache.get(doc.ref)).exists).toBe(false);
    expect(doc.reads()).toBe(1);
  });

  test('a clear makes the next read fresh', async () => {
    const cache = new DocumentCache({ ttlMs: 60_000 });
    const doc = reference('homeKeyIndex/k');
    doc.write();
    expect(versionOf(await cache.get(doc.ref))).toBe(1);
    doc.write();
    cache.clear();
    expect(versionOf(await cache.get(doc.ref))).toBe(2);
    expect(doc.reads()).toBe(2);
  });

  test('a read in flight during a clear does not fill the cache', async () => {
    const cache = new DocumentCache({ ttlMs: 60_000 });
    const doc = reference('components/ma-maison');
    doc.write();
    doc.hold();
    const stale = cache.get(doc.ref);
    doc.write();
    cache.clear();
    doc.release();
    expect(versionOf(await stale)).toBe(1);
    expect(versionOf(await cache.get(doc.ref))).toBe(2);
    expect(doc.reads()).toBe(2);
  });

  test('shares one read between concurrent callers', async () => {
    const cache = new DocumentCache({ ttlMs: 60_000 });
    const doc = reference('homes/ma-maison');
    await Promise.all([cache.get(doc.ref), cache.get(doc.ref), cache.get(doc.ref)]);
    expect(doc.reads()).toBe(1);
  });

  test('disabled, it reads every time', async () => {
    const cache = DocumentCache.disabled();
    const doc = reference('homes/ma-maison');
    await cache.get(doc.ref);
    await cache.get(doc.ref);
    expect(doc.reads()).toBe(2);
  });

  test('stays bounded', async () => {
    const cache = new DocumentCache({ ttlMs: 60_000, maxEntries: 2 });
    const a = reference('homes/a');
    const b = reference('homes/b');
    const c = reference('homes/c');
    await cache.get(a.ref);
    await cache.get(b.ref);
    await cache.get(c.ref);
    await cache.get(c.ref);
    await cache.get(b.ref);
    await cache.get(a.ref);
    expect([a.reads(), b.reads(), c.reads()]).toEqual([2, 1, 1]);
  });
});

describe('document cache deadline', () => {
  test('a read that never settles fails in bounded time and does not block the next one', async () => {
    const cache = new DocumentCache({ ttlMs: 60_000, readTimeoutMs: 50 });
    let reads = 0;
    const ref = {
      path: 'homeKeyIndex/stuck',
      get: () => {
        reads += 1;
        if (reads === 1) return new Promise<DocumentSnapshot>(() => undefined);
        return Promise.resolve({ exists: true } as unknown as DocumentSnapshot);
      },
    } as unknown as DocumentReference;

    const started = Date.now();
    const waiting = await Promise.allSettled([cache.get(ref), cache.get(ref), cache.get(ref)]);
    expect(Date.now() - started).toBeLessThan(2_000);
    for (const result of waiting) {
      expect(result.status).toBe('rejected');
      expect((result as PromiseRejectedResult).reason.code).toBe('temporarily_unavailable');
    }
    expect(reads).toBe(1);
    expect((await cache.get(ref)).exists).toBe(true);
    expect(reads).toBe(2);
  });

  test('a disabled cache bounds its reads too', async () => {
    const cache = DocumentCache.disabled(50);
    const ref = {
      path: 'controlHomes/stuck',
      get: () => new Promise<DocumentSnapshot>(() => undefined),
    } as unknown as DocumentReference;
    await expect(cache.get(ref)).rejects.toMatchObject({ code: 'temporarily_unavailable' });
  });
});
