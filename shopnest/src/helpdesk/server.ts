import 'dotenv/config';
import fs from 'node:fs';
import { generateDataset } from '../legacy-orders/seed';
import { createApp } from './app';
import { loadHelpdeskConfig, simClock } from './config';
import { HelpdeskStore } from './store';
import { generateTickets } from './ticketgen';
import type { Message, Ticket } from './types';
import { WebhookDispatcher } from './webhooks';

const cfg = loadHelpdeskConfig();

let seed: { tickets: Ticket[]; messages: Message[] };
if (fs.existsSync(cfg.HELPDESK_DATA_FILE)) {
  seed = JSON.parse(fs.readFileSync(cfg.HELPDESK_DATA_FILE, 'utf8')) as typeof seed;
} else {
  const { orders, manifest } = generateDataset({ seed: cfg.SEED, now: new Date(cfg.SEED_NOW), count: cfg.ORDER_COUNT });
  const { tickets, messages } = generateTickets({ seed: cfg.TICKET_SEED, now: new Date(cfg.SEED_NOW), count: cfg.TICKET_COUNT, orders, manifest });
  seed = { tickets, messages };
}

const store = new HelpdeskStore(seed);
const clock = simClock(cfg);
const app = createApp(cfg, store, new WebhookDispatcher(cfg, store, clock), clock);

app.listen(cfg.HELPDESK_PORT, () => {
  console.log(`Fake helpdesk listening on :${cfg.HELPDESK_PORT} (${store.size} tickets, chaos ${cfg.HELPDESK_CHAOS})`);
  console.log(`Tokens: copilot=${cfg.HELPDESK_COPILOT_TOKEN} agent=${cfg.HELPDESK_AGENT_TOKEN} admin=${cfg.HELPDESK_ADMIN_TOKEN}`);
  console.log('Data lives in memory and resets on restart.');
});
