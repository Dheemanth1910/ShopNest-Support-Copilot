import type { Order, OrderItem, PaymentType, Status } from './types';

const DAY = 86_400_000;

const CATEGORIES = [
  'bed_bath_table', 'health_beauty', 'sports_leisure', 'furniture_decor', 'computers_accessories',
  'watches_gifts', 'housewares', 'toys', 'telephony', 'auto',
] as const;

export interface SeedOptions {
  seed: number;
  now: Date;
  count: number;
}

export interface Manifest {
  seed: number;
  now: string;
  totals: {
    rows: number;
    uniqueOrders: number;
    customers: number;
    byStatus: Record<string, number>;
    ordersWithSaleItems: number;
  };
  /** Problems planted on purpose, so your data quality checks can be tested against known answers. */
  anomalies: {
    deliveredMissingDate: string[];
    deliveredBeforePurchase: string[];
    duplicateRows: string[];
    /** Purchased 31+ days ago but delivered 20-29 days ago: inside the window by delivery date, outside by purchase date. */
    windowConflict: string[];
    /** Delivered exactly 29 / 30 / 31 days before `now`. */
    boundaryDelivery: Record<'29' | '30' | '31', string[]>;
  };
}

/** Small deterministic PRNG so the same seed always produces the same dataset. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateDataset(opts: SeedOptions): { orders: Order[]; manifest: Manifest } {
  const r = mulberry32(opts.seed);
  const nowMs = opts.now.getTime();

  const int = (a: number, b: number) => Math.floor(r() * (b - a + 1)) + a;
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(r() * arr.length)] as T;
  const hex32 = () => {
    let s = '';
    for (let i = 0; i < 32; i++) s += '0123456789abcdef'[Math.floor(r() * 16)];
    return s;
  };
  const money = (n: number) => Math.round(n * 100) / 100;
  const iso = (ms: number) => new Date(Math.round(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

  const customers = Array.from({ length: Math.max(1, Math.round(opts.count * 0.8)) }, () => hex32());

  const makeItems = (): OrderItem[] =>
    Array.from({ length: pick([1, 1, 1, 2, 2, 3]) }, () => ({
      productId: hex32(),
      category: pick(CATEGORIES),
      price: money(Math.exp(3.4 + r() * 2.2)),
      freight: money(8 + r() * 25),
      onSale: r() < 0.15,
    }));

  const payType = (): PaymentType => {
    const x = r();
    return x < 0.74 ? 'credit_card' : x < 0.93 ? 'boleto' : x < 0.98 ? 'voucher' : 'cod';
  };

  /** Build an order from a purchase time and lags (in days). Status follows from what has happened by `now`. */
  const build = (purchasedMs: number, approve: number, ship: number, transit: number): Order => {
    const approvedMs = purchasedMs + approve * DAY;
    const shippedMs = approvedMs + ship * DAY;
    const deliveredMs = shippedMs + transit * DAY;
    const items = makeItems();
    const type = payType();
    const status: Status =
      deliveredMs <= nowMs ? 'delivered' : shippedMs <= nowMs ? 'shipped' : approvedMs <= nowMs ? 'invoiced' : 'processing';
    const reached = (ms: number) => (ms <= nowMs ? iso(ms) : null);
    return {
      orderId: hex32(),
      customerId: pick(customers),
      status,
      purchasedAt: iso(purchasedMs),
      approvedAt: reached(approvedMs),
      shippedAt: reached(shippedMs),
      deliveredAt: reached(deliveredMs),
      estimatedDeliveryAt: iso(approvedMs + int(8, 20) * DAY),
      items,
      payment: {
        type,
        installments: type === 'credit_card' ? pick([1, 1, 2, 3, 6, 10]) : 1,
        value: money(items.reduce((sum, i) => sum + i.price + i.freight, 0)),
      },
    };
  };

  const anomalies: Manifest['anomalies'] = {
    deliveredMissingDate: [],
    deliveredBeforePurchase: [],
    duplicateRows: [],
    windowConflict: [],
    boundaryDelivery: { '29': [], '30': [], '31': [] },
  };

  const WINDOW_PLANTS = 60;
  const BOUNDARY_PLANTS = 30;
  const mainCount = Math.max(0, opts.count - WINDOW_PLANTS - BOUNDARY_PLANTS);
  const orders: Order[] = [];

  // 1) Ordinary population over the last ~4 months
  for (let i = 0; i < mainCount; i++) {
    let o = build(nowMs - (2 + r() * 118) * DAY, r() * 1.5, 0.5 + r() * 2.5, 2 + r() * 10);
    if (r() < 0.03) o = { ...o, status: 'canceled', shippedAt: null, deliveredAt: null };
    orders.push(o);
  }

  // 2) Messy-data anomalies on delivered orders
  for (let i = 0; i < orders.length; i++) {
    const o = orders[i]!;
    if (o.status !== 'delivered' || o.deliveredAt === null) continue;
    const x = r();
    if (x < 0.02) {
      orders[i] = { ...o, deliveredAt: null };
      anomalies.deliveredMissingDate.push(o.orderId);
    } else if (x < 0.03) {
      orders[i] = { ...o, deliveredAt: iso(Date.parse(o.purchasedAt) - int(1, 5) * DAY) };
      anomalies.deliveredBeforePurchase.push(o.orderId);
    }
  }

  // 3) Duplicate rows (same orderId, one copy missing its approval time)
  const dupes = Math.round(mainCount * 0.005);
  for (let k = 0; k < dupes; k++) {
    const src = orders[int(0, mainCount - 1)]!;
    orders.push({ ...src, approvedAt: null });
    anomalies.duplicateRows.push(src.orderId);
  }

  // 4) Planted window conflicts: delivered 20-29 days ago, purchased 31+ days ago
  for (let k = 0; k < WINDOW_PLANTS; k++) {
    const deliveredAgo = int(20, 29);
    const total = int(Math.max(6, 31 - deliveredAgo), 14);
    const approve = 0.5;
    const ship = 1.5;
    const o = build(nowMs - (deliveredAgo + total) * DAY, approve, ship, total - approve - ship);
    orders.push(o);
    anomalies.windowConflict.push(o.orderId);
  }

  // 5) Boundary cases: delivered exactly 29, 30 and 31 days ago
  for (const n of [29, 30, 31] as const) {
    for (let k = 0; k < BOUNDARY_PLANTS / 3; k++) {
      const total = int(5, 12);
      const o = build(nowMs - (n + total) * DAY, 0.5, 1.5, total - 2);
      orders.push(o);
      anomalies.boundaryDelivery[String(n) as '29' | '30' | '31'].push(o.orderId);
    }
  }

  const byStatus: Record<string, number> = {};
  for (const o of orders) byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;

  return {
    orders,
    manifest: {
      seed: opts.seed,
      now: opts.now.toISOString(),
      totals: {
        rows: orders.length,
        uniqueOrders: new Set(orders.map((o) => o.orderId)).size,
        customers: new Set(orders.map((o) => o.customerId)).size,
        byStatus,
        ordersWithSaleItems: orders.filter((o) => o.items.some((i) => i.onSale)).length,
      },
      anomalies,
    },
  };
}
