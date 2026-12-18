import 'dotenv/config';
import fs from 'node:fs';
import { loadHelpdeskConfig } from '../src/helpdesk/config';
import { generateTickets } from '../src/helpdesk/ticketgen';
import { generateDataset } from '../src/legacy-orders/seed';

const cfg = loadHelpdeskConfig();
const now = new Date(cfg.SEED_NOW);
const { orders, manifest } = generateDataset({ seed: cfg.SEED, now, count: cfg.ORDER_COUNT });
const { tickets, messages, truth } = generateTickets({ seed: cfg.TICKET_SEED, now, count: cfg.TICKET_COUNT, orders, manifest });

fs.mkdirSync('data', { recursive: true });
fs.writeFileSync(cfg.HELPDESK_DATA_FILE, JSON.stringify({ tickets, messages }));
fs.writeFileSync('data/tickets-truth.json', JSON.stringify(truth, null, 2));

const count = (f: (t: (typeof truth)[number]) => string) => {
  const m: Record<string, number> = {};
  for (const t of truth) m[f(t)] = (m[f(t)] ?? 0) + 1;
  return m;
};
console.log(`Wrote ${tickets.length} tickets to ${cfg.HELPDESK_DATA_FILE}`);
console.log('Wrote data/tickets-truth.json (ground truth for your eval set. The API never exposes it.)');
console.log('By expected action:', count((t) => t.expectedAction));
console.log('By intent:', count((t) => t.intent));
console.log(`Misrouted (wrong category selected): ${truth.filter((t) => t.misrouted).length}, unset: ${truth.filter((t) => t.selectedCategory === null).length}`);
console.log(`Tickets with PII: ${truth.filter((t) => t.pii.length > 0).length}`);
