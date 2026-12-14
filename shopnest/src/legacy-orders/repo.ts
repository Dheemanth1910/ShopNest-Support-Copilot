import fs from 'node:fs';
import type { Config } from './config';
import { generateDataset } from './seed';
import type { Order, Status } from './types';

export class OrderRepo {
  private byId = new Map<string, Order>();
  private byCustomer = new Map<string, Order[]>();

  constructor(private rows: Order[]) {
    for (const o of rows) {
      // Duplicate rows exist in the data. Single-order lookup returns the first one it finds.
      if (!this.byId.has(o.orderId)) this.byId.set(o.orderId, o);
      const list = this.byCustomer.get(o.customerId) ?? [];
      list.push(o);
      this.byCustomer.set(o.customerId, list);
    }
  }

  get(orderId: string): Order | undefined {
    return this.byId.get(orderId);
  }

  /** Listing is unsorted and includes duplicate rows. */
  listByCustomer(customerId: string, status?: Status): Order[] {
    const rows = this.byCustomer.get(customerId) ?? [];
    return status ? rows.filter((o) => o.status === status) : rows;
  }

  get size(): number {
    return this.rows.length;
  }
}

export function loadOrders(cfg: Config): Order[] {
  if (fs.existsSync(cfg.DATA_FILE)) {
    return JSON.parse(fs.readFileSync(cfg.DATA_FILE, 'utf8')) as Order[];
  }
  return generateDataset({ seed: cfg.SEED, now: new Date(cfg.SEED_NOW), count: cfg.ORDER_COUNT }).orders;
}
