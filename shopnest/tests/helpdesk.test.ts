import { createHmac } from 'node:crypto';
import http, { type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/helpdesk/app';
import { loadHelpdeskConfig } from '../src/helpdesk/config';
import { HelpdeskStore } from '../src/helpdesk/store';
import { classifyWindow, generateTickets } from '../src/helpdesk/ticketgen';
import { WebhookDispatcher } from '../src/helpdesk/webhooks';
import { generateDataset } from '../src/legacy-orders/seed';

const COPILOT = 'hd-copilot-token';
const AGENT = 'hd-agent-token';
const ADMIN = 'hd-admin-token';
const servers: Server[] = [];

function build(env: Record<string, string> = {}) {
  const cfg = loadHelpdeskConfig({
    HELPDESK_CHAOS: 'off', HELPDESK_LOG: 'off', HELPDESK_RATE_LIMIT_PER_MIN: '10000',
    WEBHOOK_JITTER_MS: '0', WEBHOOK_DUPLICATE_RATE: '0', WEBHOOK_RETRY_BASE_MS: '20',
    ORDER_COUNT: '600', TICKET_COUNT: '120', ...env,
  });
  const now = new Date(cfg.SEED_NOW);
  const { orders, manifest } = generateDataset({ seed: cfg.SEED, now, count: cfg.ORDER_COUNT });
  const gen = generateTickets({ seed: cfg.TICKET_SEED, now, count: cfg.TICKET_COUNT, orders, manifest });
  const store = new HelpdeskStore({ tickets: gen.tickets, messages: gen.messages });
  const server = createApp(cfg, store, new WebhookDispatcher(cfg, store)).listen(0);
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, token: string | null, init: RequestInit = {}) =>
    fetch(base + path, {
      ...init,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', ...(init.headers ?? {}) },
    });
  return { cfg, base, call, orders, manifest, gen, store };
}

function receiver(statusFor: (callNumber: number) => number) {
  const events: Array<{ headers: IncomingHttpHeaders; raw: string }> = [];
  const server = http
    .createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        events.push({ headers: req.headers, raw });
        res.statusCode = statusFor(events.length);
        res.end('ok');
      });
    })
    .listen(0);
  servers.push(server);
  return { events, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook` };
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const newTicket = {
  subject: 'Where is my order?',
  body: 'My order has not arrived.',
  channel: 'email',
  requester: { name: 'Test Person', email: 'test@example.com' },
};

afterEach(() => {
  while (servers.length) servers.pop()!.close();
});

describe('auth and scopes', () => {
  it('rejects a missing token with a JSON error', async () => {
    const { call } = build();
    const res = await call('/v1/tickets', null);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('unauthorized');
  });

  it('lets the copilot token read tickets and write internal notes', async () => {
    const { call, gen } = build();
    const id = gen.tickets[0]!.id;
    expect((await call(`/v1/tickets/${id}`, COPILOT)).status).toBe(200);
    const note = await call(`/v1/tickets/${id}/notes`, COPILOT, { method: 'POST', body: JSON.stringify({ body: 'Suggested reply: ...' }) });
    expect(note.status).toBe(201);
    const msgs = (await (await call(`/v1/tickets/${id}/messages`, COPILOT)).json()) as { data: Array<{ visibility: string; author_type: string }> };
    const last = msgs.data[msgs.data.length - 1]!;
    expect(last.visibility).toBe('internal');
    expect(last.author_type).toBe('integration');
  });

  it('stops the copilot token from replying to customers, changing status, or creating tickets', async () => {
    const { call, gen } = build();
    const id = gen.tickets[0]!.id;
    const reply = await call(`/v1/tickets/${id}/replies`, COPILOT, { method: 'POST', body: JSON.stringify({ body: 'Hi' }) });
    expect(reply.status).toBe(403);
    expect(((await reply.json()) as { error: { code: string } }).error.code).toBe('insufficient_scope');
    expect((await call(`/v1/tickets/${id}`, COPILOT, { method: 'PATCH', body: JSON.stringify({ status: 'solved' }) })).status).toBe(403);
    expect((await call('/v1/tickets', COPILOT, { method: 'POST', body: JSON.stringify(newTicket) })).status).toBe(403);
  });

  it('lets the copilot token set its own custom fields, and rejects unknown ones', async () => {
    const { call, gen } = build();
    const id = gen.tickets[0]!.id;
    const ok = await call(`/v1/tickets/${id}`, COPILOT, { method: 'PATCH', body: JSON.stringify({ custom_fields: { copilot_category: 'refund', copilot_confidence: 0.92 } }) });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { data: { custom_fields: Record<string, unknown> } }).data.custom_fields.copilot_category).toBe('refund');
    const bad = await call(`/v1/tickets/${id}`, COPILOT, { method: 'PATCH', body: JSON.stringify({ custom_fields: { whatever: 1 } }) });
    expect(bad.status).toBe(422);
  });

  it('lets the agent token reply publicly and sets the ticket to pending', async () => {
    const { call, gen } = build();
    const id = gen.tickets[0]!.id;
    expect((await call(`/v1/tickets/${id}/replies`, AGENT, { method: 'POST', body: JSON.stringify({ body: 'Hello' }) })).status).toBe(201);
    const t = (await (await call(`/v1/tickets/${id}`, AGENT)).json()) as { data: { status: string } };
    expect(t.data.status).toBe('pending');
  });
});

describe('listing and pagination', () => {
  it('walks every ticket exactly once with cursors when nothing changes', async () => {
    const { call, gen } = build();
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const res = await call(`/v1/tickets?limit=50${cursor ? `&cursor=${cursor}` : ''}`, COPILOT);
      const body = (await res.json()) as { data: Array<{ id: number }>; next_cursor: string | null };
      seen.push(...body.data.map((t) => t.id));
      cursor = body.next_cursor;
    } while (cursor);
    expect(seen.length).toBe(gen.tickets.length);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('rejects limit above 50 with a 422 (unlike the legacy system, which silently caps)', async () => {
    const { call } = build();
    expect((await call('/v1/tickets?limit=51', COPILOT)).status).toBe(422);
  });

  it('shows cursor drift: a ticket arriving mid-pagination causes a repeated row', async () => {
    const { call } = build();
    const p1 = (await (await call('/v1/tickets?limit=10', ADMIN)).json()) as { data: Array<{ id: number }>; next_cursor: string };
    await call('/v1/tickets', ADMIN, { method: 'POST', body: JSON.stringify(newTicket) });
    const p2 = (await (await call(`/v1/tickets?limit=10&cursor=${p1.next_cursor}`, ADMIN)).json()) as { data: Array<{ id: number }> };
    expect(p2.data[0]!.id).toBe(p1.data[9]!.id);
  });

  it('keeps ticket text out of the list: you must fetch messages separately', async () => {
    const { call } = build();
    const body = (await (await call('/v1/tickets?limit=1', COPILOT)).json()) as { data: Array<Record<string, unknown>> };
    expect(body.data[0]).not.toHaveProperty('body');
    expect(body.data[0]).toHaveProperty('message_count');
  });
});

describe('rate limiting', () => {
  it('returns 429 with Retry-After and rate limit headers', async () => {
    const { call } = build({ HELPDESK_RATE_LIMIT_PER_MIN: '3' });
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < 4; i++) {
      last = await call('/v1/tickets?limit=1', COPILOT);
      statuses.push(last.status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(last!.headers.get('x-ratelimit-limit')).toBe('3');
  });
});

describe('webhooks', () => {
  it('delivers thin, signed events for new tickets', async () => {
    const { call } = build();
    const rx = receiver(() => 200);
    await call('/v1/webhooks', COPILOT, { method: 'POST', body: JSON.stringify({ url: rx.url, events: ['ticket.created'], secret: 'supersecret1' }) });
    const created = (await (await call('/v1/tickets', ADMIN, { method: 'POST', body: JSON.stringify(newTicket) })).json()) as { data: { id: number } };
    await waitFor(() => rx.events.length >= 1);
    const ev = rx.events[0]!;
    const payload = JSON.parse(ev.raw) as { type: string; data: Record<string, unknown> };
    expect(payload.type).toBe('ticket.created');
    expect(payload.data).toEqual({ ticket_id: created.data.id }); // ids only, no ticket text
    const expected = createHmac('sha256', 'supersecret1').update(`${ev.headers['x-helpdesk-timestamp']}.${ev.raw}`).digest('hex');
    expect(ev.headers['x-helpdesk-signature']).toBe(`sha256=${expected}`);
  });

  it('can deliver the same event twice (at-least-once)', async () => {
    const { call } = build({ WEBHOOK_DUPLICATE_RATE: '1' });
    const rx = receiver(() => 200);
    await call('/v1/webhooks', COPILOT, { method: 'POST', body: JSON.stringify({ url: rx.url, events: ['ticket.created'], secret: 'supersecret1' }) });
    await call('/v1/tickets', ADMIN, { method: 'POST', body: JSON.stringify(newTicket) });
    await waitFor(() => rx.events.length >= 2);
    expect(rx.events[0]!.headers['x-helpdesk-event-id']).toBe(rx.events[1]!.headers['x-helpdesk-event-id']);
  });

  it('retries with backoff when the receiver does not answer 2xx', async () => {
    const { call } = build();
    const rx = receiver((n) => (n === 1 ? 500 : 200));
    await call('/v1/webhooks', COPILOT, { method: 'POST', body: JSON.stringify({ url: rx.url, events: ['ticket.created'], secret: 'supersecret1' }) });
    await call('/v1/tickets', ADMIN, { method: 'POST', body: JSON.stringify(newTicket) });
    await waitFor(() => rx.events.length >= 2);
    expect(rx.events[0]!.headers['x-helpdesk-event-id']).toBe(rx.events[1]!.headers['x-helpdesk-event-id']);
  });

  it('fires events for the copilot\'s own notes (so it must ignore its own activity)', async () => {
    const { call, gen } = build();
    const rx = receiver(() => 200);
    await call('/v1/webhooks', COPILOT, { method: 'POST', body: JSON.stringify({ url: rx.url, events: ['message.created'], secret: 'supersecret1' }) });
    await call(`/v1/tickets/${gen.tickets[0]!.id}/notes`, COPILOT, { method: 'POST', body: JSON.stringify({ body: 'note' }) });
    await waitFor(() => rx.events.length >= 1);
    const payload = JSON.parse(rx.events[0]!.raw) as { data: { author_type: string; visibility: string } };
    expect(payload.data.author_type).toBe('integration');
    expect(payload.data.visibility).toBe('internal');
  });
});

describe('seeded tickets and ground truth', () => {
  it('is deterministic for a given seed', () => {
    const a = build().gen;
    const b = build().gen;
    expect(a.messages.map((m) => m.body)).toEqual(b.messages.map((m) => m.body));
  });

  it('has a realistic share of wrong or missing categories', () => {
    const { gen } = build({ TICKET_COUNT: '300' });
    const misrouted = gen.truth.filter((t) => t.misrouted).length / gen.truth.length;
    expect(misrouted).toBeGreaterThan(0.08);
    expect(misrouted).toBeLessThan(0.3);
    expect(gen.truth.some((t) => t.selectedCategory === null)).toBe(true);
  });

  it('labels window outcomes consistently with the order data', () => {
    const { gen, orders, cfg } = build({ TICKET_COUNT: '300' });
    const byId = new Map(orders.map((o) => [o.orderId, o]));
    const now = Date.parse(cfg.SEED_NOW);
    for (const t of gen.truth) {
      if (!t.orderId || !t.windowClass) continue;
      expect(classifyWindow(byId.get(t.orderId)!, now)).toBe(t.windowClass);
      if (t.intent.startsWith('refund_') && t.windowClass === 'conflict') {
        expect(t.expectedAction).toBe('escalate_policy_conflict');
        expect(t.policyIssue).toBe('window_delivery_vs_purchase');
      }
      if (t.intent === 'refund_standard') expect(t.expectedAction).toBe('recommend_refund');
    }
  });

  it('includes tickets with no way to find the order, expected to ask the customer', () => {
    const { gen } = build({ TICKET_COUNT: '300' });
    const needInfo = gen.truth.filter((t) => t.expectedAction === 'needs_info');
    expect(needInfo.length).toBeGreaterThan(0);
    for (const t of needInfo) {
      expect(t.orderMentionedInText).toBe(false);
      expect(t.requesterHasExternalId).toBe(false);
    }
  });

  it('puts the order ID in the text exactly when the truth says so', () => {
    const { gen } = build({ TICKET_COUNT: '300' });
    const msgByTicket = new Map(gen.messages.map((m) => [m.ticket_id, m.body]));
    for (const t of gen.truth) {
      if (!t.orderId) continue;
      expect(msgByTicket.get(t.ticketId)!.includes(t.orderId)).toBe(t.orderMentionedInText);
    }
  });

  it('gives the copilot a customer_id via the requester only when the truth says so', () => {
    const { gen } = build({ TICKET_COUNT: '300' });
    const byId = new Map(gen.tickets.map((t) => [t.id, t]));
    for (const t of gen.truth) {
      if (!t.orderId) continue;
      expect(byId.get(t.ticketId)!.requester.external_id !== null).toBe(t.requesterHasExternalId);
    }
  });
});
