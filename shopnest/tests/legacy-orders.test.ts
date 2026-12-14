import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/legacy-orders/app';
import { loadConfig } from '../src/legacy-orders/config';
import { OrderRepo } from '../src/legacy-orders/repo';
import { generateDataset } from '../src/legacy-orders/seed';

const KEY = { 'x-api-key': 'legacy-dev-key' };
const servers: Server[] = [];

function start(env: Record<string, string> = {}) {
  const cfg = loadConfig({ CHAOS: 'off', LOG: 'off', RATE_LIMIT_PER_MIN: '10000', ...env });
  const { orders, manifest } = generateDataset({ seed: 42, now: new Date(cfg.SEED_NOW), count: 600 });
  const server = createApp(cfg, new OrderRepo(orders)).listen(0);
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, orders, manifest, cfg };
}

afterEach(() => {
  while (servers.length) servers.pop()!.close();
});

describe('legacy order system', () => {
  it('health check needs no key', async () => {
    const { base } = start();
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it('rejects a missing key with plain-text 401', async () => {
    const { base, orders } = start();
    const res = await fetch(`${base}/api/orders/${orders[0]!.orderId}`);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('Unauthorized');
  });

  it('serves two different wire formats for different orders', async () => {
    const { base, orders } = start();
    let v1 = 0;
    let v2 = 0;
    for (const o of orders.slice(0, 40)) {
      const body = (await (await fetch(`${base}/api/orders/${o.orderId}`, { headers: KEY })).json()) as { order: Record<string, unknown> };
      if ('order_id' in body.order) v1++;
      if ('orderId' in body.order) v2++;
    }
    expect(v1).toBeGreaterThan(0);
    expect(v2).toBeGreaterThan(0);
  });

  it('returns HTTP 200 with an error body for an unknown order', async () => {
    const { base } = start();
    const res = await fetch(`${base}/api/orders/doesnotexist`, { headers: KEY });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { error: string }).error).toBe('ORDER_NOT_FOUND');
  });

  it('silently caps list limit at 20', async () => {
    const { base, orders } = start();
    const counts = new Map<string, number>();
    for (const o of orders) counts.set(o.customerId, (counts.get(o.customerId) ?? 0) + 1);
    const [busiest] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]!;
    const body = (await (await fetch(`${base}/api/orders?customer_id=${busiest}&limit=100`, { headers: KEY })).json()) as {
      results: unknown[];
      limit: number;
    };
    expect(body.limit).toBe(20);
    expect(body.results.length).toBeLessThanOrEqual(20);
  });

  it('returns 429 once the rate limit is exceeded', async () => {
    const { base, orders } = start({ RATE_LIMIT_PER_MIN: '3' });
    const url = `${base}/api/orders/${orders[0]!.orderId}`;
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await fetch(url, { headers: KEY })).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it('returns 503 with Retry-After when too many requests are in flight', async () => {
    const { base, orders } = start({
      CHAOS: 'on', MAX_CONCURRENT: '1', LATENCY_MIN_MS: '200', LATENCY_MAX_MS: '200',
      SLOW_TAIL_RATE: '0', ERROR_RATE: '0', HANG_RATE: '0',
    });
    const url = `${base}/api/orders/${orders[0]!.orderId}`;
    const results = await Promise.all([1, 2, 3].map(() => fetch(url, { headers: KEY })));
    const rejected = results.filter((r) => r.status === 503);
    expect(rejected.length).toBeGreaterThan(0);
    expect(rejected[0]!.headers.get('retry-after')).toBe('2');
  });
});

describe('seed data', () => {
  it('is deterministic for a given seed', () => {
    const a = generateDataset({ seed: 7, now: new Date('2026-12-14T00:00:00Z'), count: 300 });
    const b = generateDataset({ seed: 7, now: new Date('2026-12-14T00:00:00Z'), count: 300 });
    expect(a.orders.map((o) => o.orderId)).toEqual(b.orders.map((o) => o.orderId));
  });

  it('plants window-conflict orders: delivered within 30 days, purchased more than 30 days ago', () => {
    const { orders, manifest } = start();
    const now = Date.parse(manifest.now);
    const byId = new Map(orders.map((o) => [o.orderId, o]));
    expect(manifest.anomalies.windowConflict.length).toBeGreaterThan(0);
    for (const id of manifest.anomalies.windowConflict) {
      const o = byId.get(id)!;
      expect((now - Date.parse(o.deliveredAt!)) / 86_400_000).toBeLessThanOrEqual(30);
      expect((now - Date.parse(o.purchasedAt)) / 86_400_000).toBeGreaterThan(30);
    }
  });

  it('plants boundary deliveries at exactly 29, 30 and 31 days', () => {
    const { orders, manifest } = start();
    const now = Date.parse(manifest.now);
    const byId = new Map(orders.map((o) => [o.orderId, o]));
    for (const n of ['29', '30', '31'] as const) {
      for (const id of manifest.anomalies.boundaryDelivery[n]) {
        expect((now - Date.parse(byId.get(id)!.deliveredAt!)) / 86_400_000).toBe(Number(n));
      }
    }
  });

  it('contains planted duplicates and missing delivery dates', () => {
    const { manifest } = start();
    expect(manifest.anomalies.duplicateRows.length).toBeGreaterThan(0);
    expect(manifest.anomalies.deliveredMissingDate.length).toBeGreaterThan(0);
    expect(manifest.totals.rows).toBeGreaterThan(manifest.totals.uniqueOrders);
  });
});
