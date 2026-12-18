import 'dotenv/config';
import fs from 'node:fs';
import { loadHelpdeskConfig } from '../src/helpdesk/config';
import { generateTickets } from '../src/helpdesk/ticketgen';
import { generateDataset } from '../src/legacy-orders/seed';

// Usage: npm run simulate -- --rate 2 --count 50
// Creates new tickets in the running helpdesk at a steady rate, which fires webhooks.
// Use a high --rate to simulate a promotion spike.
const args = process.argv.slice(2);
const flag = (name: string, fallback: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : fallback;
};
const rate = flag('rate', 1);
const count = flag('count', 20);

const cfg = loadHelpdeskConfig();
const base = process.env.HELPDESK_URL ?? `http://localhost:${cfg.HELPDESK_PORT}`;
const now = new Date(cfg.SEED_NOW);
const { orders, manifest } = generateDataset({ seed: cfg.SEED, now, count: cfg.ORDER_COUNT });
// A different seed from the seeded queue, so these are new tickets
const { tickets, messages, truth } = generateTickets({ seed: cfg.TICKET_SEED + Date.now() % 1000 + 1, now, count, orders, manifest });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const created: unknown[] = [];

for (let i = 0; i < count; i++) {
  const t = tickets[i]!;
  const m = messages[i]!;
  const payload = {
    subject: t.subject,
    body: m.body,
    body_format: m.body_format,
    channel: t.channel,
    category: t.category,
    attachments: m.attachments.map(({ filename, content_type, size }) => ({ filename, content_type, size })),
    requester: { name: t.requester.name, email: t.requester.email, external_id: t.requester.external_id },
  };
  for (;;) {
    const res = await fetch(`${base}/v1/tickets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.HELPDESK_ADMIN_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 429 || res.status === 503) {
      const wait = Number(res.headers.get('retry-after') ?? '1');
      console.log(`  ${res.status}, waiting ${wait}s`);
      await sleep(wait * 1000);
      continue;
    }
    const body = (await res.json()) as { data?: { id: number } };
    if (res.status === 201 && body.data) {
      created.push({ ...truth[i]!, ticketId: body.data.id });
      console.log(`created ticket ${body.data.id} (${truth[i]!.intent})`);
    } else console.log(`failed: ${res.status} ${JSON.stringify(body)}`);
    break;
  }
  await sleep(1000 / rate);
}

fs.mkdirSync('data', { recursive: true });
fs.writeFileSync('data/simulated-truth.json', JSON.stringify(created, null, 2));
console.log(`Done. Ground truth for the new tickets is in data/simulated-truth.json`);
