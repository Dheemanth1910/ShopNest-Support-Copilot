import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { simClock, type HelpdeskConfig } from "./config";
import type { HelpdeskStore } from './store';
import {
  CATEGORIES, CHANNELS, CUSTOM_FIELD_KEYS, TICKET_STATUSES, WEBHOOK_EVENTS, type Scope,
} from './types';
import type { WebhookDispatcher } from './webhooks';

interface Principal {
  name: string;
  scopes: ReadonlySet<Scope>;
}

// The service account the copilot will use can READ tickets and WRITE INTERNAL NOTES and its own custom
// fields. It cannot reply to customers, change status/category/assignee, or create tickets.
// That is how "the copilot never sends anything to a customer" is enforced by the customer's own system.
const COPILOT_SCOPES: Scope[] = ['tickets:read', 'messages:read', 'notes:write', 'custom_fields:write', 'webhooks:manage'];
const AGENT_SCOPES: Scope[] = ['tickets:read', 'messages:read', 'notes:write', 'replies:write', 'tickets:write', 'custom_fields:write'];
const ADMIN_SCOPES: Scope[] = [...AGENT_SCOPES, 'tickets:create', 'webhooks:manage'];

function apiError(res: Response, status: number, code: string, message: string, details?: unknown): void {
  res.status(status).json({ error: { code, message, ...(details ? { details } : {}) } });
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset })).toString('base64url');
}

function decodeCursor(cursor: string | undefined): number | null {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown };
    return typeof parsed.o === 'number' && Number.isInteger(parsed.o) && parsed.o >= 0 ? parsed.o : null;
  } catch {
    return null;
  }
}

const ListQuery = z.object({
  status: z.enum(TICKET_STATUSES).optional(),
  category: z.enum(CATEGORIES).optional(),
  queue: z.string().min(1).optional(),
  updated_since: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(25),
  cursor: z.string().optional(),
});

const CreateTicket = z.object({
  subject: z.string().min(1).max(200),
  body: z.string().min(1).max(20_000),
  body_format: z.enum(['text', 'html']).default('text'),
  channel: z.enum(CHANNELS),
  category: z.enum(CATEGORIES).nullable().optional(),
  attachments: z.array(z.object({ filename: z.string().min(1), content_type: z.string().min(1), size: z.number().int().min(0) })).default([]),
  requester: z.object({ name: z.string().min(1), email: z.string().email(), external_id: z.string().nullable().optional() }),
});

const PatchTicket = z
  .object({
    status: z.enum(TICKET_STATUSES).optional(),
    category: z.enum(CATEGORIES).nullable().optional(),
    assignee_id: z.number().int().nullable().optional(),
    tags: z.array(z.string().min(1).max(40)).max(20).optional(),
    custom_fields: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  })
  .strict();

const NoteBody = z.object({ body: z.string().min(1).max(20_000) });
const ReplyBody = z.object({ body: z.string().min(1).max(20_000), status: z.enum(['pending', 'solved']).default('pending') });
const HookBody = z.object({
  url: z.string().url(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1),
  secret: z.string().min(8),
});

export function createApp(cfg: HelpdeskConfig, store: HelpdeskStore, dispatcher: WebhookDispatcher, clock: () => Date = simClock(cfg)) {
  const app = express();
  app.disable('x-powered-by');

  const principals = new Map<string, Principal>([
    [cfg.HELPDESK_COPILOT_TOKEN, { name: 'copilot', scopes: new Set(COPILOT_SCOPES) }],
    [cfg.HELPDESK_AGENT_TOKEN, { name: 'agent', scopes: new Set(AGENT_SCOPES) }],
    [cfg.HELPDESK_ADMIN_TOKEN, { name: 'admin', scopes: new Set(ADMIN_SCOPES) }],
  ]);

  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      if (cfg.HELPDESK_LOG === 'on') {
        console.log(JSON.stringify({ t: new Date().toISOString(), method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - start }));
      }
    });
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', tickets: store.size });
  });

  const v1 = express.Router();

  // 1) Auth: bearer token. Errors are always JSON of the form { error: { code, message } }.
  v1.use((req, res, next) => {
    const match = /^Bearer (.+)$/.exec(req.header('authorization') ?? '');
    const token = match?.[1];
    const principal = token ? principals.get(token) : undefined;
    if (!token || !principal) {
      apiError(res, 401, 'unauthorized', 'Missing or invalid bearer token');
      return;
    }
    res.locals.principal = principal;
    res.locals.token = token;
    next();
  });

  // 2) Rate limit per token, with the standard headers and a Retry-After on 429.
  const buckets = new Map<string, { start: number; count: number }>();
  v1.use((_req, res, next) => {
    const token = res.locals.token as string;
    const now = Date.now();
    let bucket = buckets.get(token);
    if (!bucket || now - bucket.start >= 60_000) {
      bucket = { start: now, count: 0 };
      buckets.set(token, bucket);
    }
    bucket.count++;
    const resetSec = Math.ceil((bucket.start + 60_000) / 1000);
    res.set({
      'X-RateLimit-Limit': String(cfg.HELPDESK_RATE_LIMIT_PER_MIN),
      'X-RateLimit-Remaining': String(Math.max(0, cfg.HELPDESK_RATE_LIMIT_PER_MIN - bucket.count)),
      'X-RateLimit-Reset': String(resetSec),
    });
    if (bucket.count > cfg.HELPDESK_RATE_LIMIT_PER_MIN) {
      res.set('Retry-After', String(Math.max(1, resetSec - Math.floor(now / 1000))));
      apiError(res, 429, 'rate_limited', 'Rate limit exceeded');
      return;
    }
    next();
  });

  // 3) Light chaos: small latency and the occasional JSON 503.
  v1.use((_req, res, next) => {
    if (cfg.HELPDESK_CHAOS === 'off') {
      next();
      return;
    }
    const delay = cfg.HELPDESK_LATENCY_MIN_MS + Math.random() * (cfg.HELPDESK_LATENCY_MAX_MS - cfg.HELPDESK_LATENCY_MIN_MS);
    const timer = setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      if (Math.random() < cfg.HELPDESK_ERROR_RATE) {
        res.set('Retry-After', '1');
        apiError(res, 503, 'unavailable', 'Service temporarily unavailable');
        return;
      }
      next();
    }, delay);
    res.on('close', () => clearTimeout(timer));
  });

  const need = (res: Response, ...scopes: Scope[]): boolean => {
    const principal = res.locals.principal as Principal;
    const missing = scopes.find((s) => !principal.scopes.has(s));
    if (missing) {
      apiError(res, 403, 'insufficient_scope', `Token lacks required scope: ${missing}`);
      return false;
    }
    return true;
  };

  const ticketId = (req: Request): number | null => {
    const n = Number(req.params.id);
    return Number.isInteger(n) ? n : null;
  };

  const notFound = (res: Response, what: string) => apiError(res, 404, 'not_found', `${what} not found`);
  const invalid = (res: Response, err: z.ZodError) =>
    apiError(res, 422, 'validation_failed', 'Request validation failed', err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));

  // ---- Tickets ----

  v1.get('/tickets', (req, res) => {
    if (!need(res, 'tickets:read')) return;
    const q = ListQuery.safeParse(req.query);
    if (!q.success) return invalid(res, q.error);
    const offset = decodeCursor(q.data.cursor);
    if (offset === null) return apiError(res, 422, 'invalid_cursor', 'Cursor is not valid');
    const rows = store.list({ status: q.data.status, category: q.data.category, queue: q.data.queue, updatedSince: q.data.updated_since });
    const next = offset + q.data.limit;
    res.json({ data: rows.slice(offset, next), next_cursor: next < rows.length ? encodeCursor(next) : null });
  });

  v1.get('/tickets/:id', (req, res) => {
    if (!need(res, 'tickets:read')) return;
    const id = ticketId(req);
    const ticket = id === null ? undefined : store.get(id);
    if (!ticket) return notFound(res, 'Ticket');
    res.json({ data: ticket });
  });

  v1.post('/tickets', (req, res) => {
    if (!need(res, 'tickets:create')) return;
    const body = CreateTicket.safeParse(req.body);
    if (!body.success) return invalid(res, body.error);
    const { ticket, message } = store.create(body.data, clock().toISOString());
    dispatcher.emit('ticket.created', { ticket_id: ticket.id });
    dispatcher.emit('message.created', { ticket_id: ticket.id, message_id: message.id, author_type: 'customer', visibility: 'public' });
    res.status(201).json({ data: ticket });
  });

  v1.patch('/tickets/:id', (req, res) => {
    const id = ticketId(req);
    const parsed = PatchTicket.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const p = parsed.data;
    if (Object.keys(p).length === 0) return apiError(res, 422, 'validation_failed', 'No fields to update');
    const needsWrite = p.status !== undefined || p.category !== undefined || p.assignee_id !== undefined || p.tags !== undefined;
    if (needsWrite && !need(res, 'tickets:write')) return;
    if (p.custom_fields && !need(res, 'custom_fields:write')) return;
    const unknown = Object.keys(p.custom_fields ?? {}).filter((k) => !(CUSTOM_FIELD_KEYS as readonly string[]).includes(k));
    if (unknown.length > 0) {
      return apiError(res, 422, 'unknown_custom_field', `Unknown custom fields: ${unknown.join(', ')}. Allowed: ${CUSTOM_FIELD_KEYS.join(', ')}`);
    }
    const result = id === null ? undefined : store.patch(id, p, clock().toISOString());
    if (!result) return notFound(res, 'Ticket');
    dispatcher.emit('ticket.updated', { ticket_id: result.view.id, changed_fields: result.changed });
    res.json({ data: result.view });
  });

  // ---- Messages ----
  // Quirk: there is NO Idempotency-Key support. If you retry a POST that actually succeeded, you get a duplicate.

  v1.get('/tickets/:id/messages', (req, res) => {
    if (!need(res, 'messages:read')) return;
    const id = ticketId(req);
    const list = id === null ? undefined : store.messages(id);
    if (!list) return notFound(res, 'Ticket');
    res.json({ data: list });
  });

  v1.post('/tickets/:id/notes', (req, res) => {
    if (!need(res, 'notes:write')) return;
    const id = ticketId(req);
    const body = NoteBody.safeParse(req.body);
    if (!body.success) return invalid(res, body.error);
    const principal = res.locals.principal as Principal;
    const message = id === null ? undefined : store.addMessage(id, {
      author_type: principal.name === 'agent' ? 'agent' : 'integration',
      author_id: null,
      visibility: 'internal',
      body: body.data.body,
    }, clock().toISOString());
    if (!message || id === null) return notFound(res, 'Ticket');
    dispatcher.emit('message.created', { ticket_id: id, message_id: message.id, author_type: message.author_type, visibility: 'internal' });
    dispatcher.emit('ticket.updated', { ticket_id: id, changed_fields: ['updated_at'] });
    res.status(201).json({ data: message });
  });

  // Public replies. In this simulation nothing is really emailed, but the message is recorded as public.
  v1.post('/tickets/:id/replies', (req, res) => {
    if (!need(res, 'replies:write')) return;
    const id = ticketId(req);
    const body = ReplyBody.safeParse(req.body);
    if (!body.success) return invalid(res, body.error);
    const message = id === null ? undefined : store.addMessage(id, { author_type: 'agent', author_id: null, visibility: 'public', body: body.data.body }, clock().toISOString());
    if (!message || id === null) return notFound(res, 'Ticket');
    store.patch(id, { status: body.data.status }, clock().toISOString());
    dispatcher.emit('message.created', { ticket_id: id, message_id: message.id, author_type: 'agent', visibility: 'public' });
    dispatcher.emit('ticket.updated', { ticket_id: id, changed_fields: ['status'] });
    res.status(201).json({ data: message });
  });

  // ---- Webhooks ----

  v1.post('/webhooks', (req, res) => {
    if (!need(res, 'webhooks:manage')) return;
    const body = HookBody.safeParse(req.body);
    if (!body.success) return invalid(res, body.error);
    const hook = store.addHook(body.data, clock().toISOString());
    res.status(201).json({ data: { id: hook.id, url: hook.url, events: hook.events, created_at: hook.created_at } });
  });

  v1.get('/webhooks', (_req, res) => {
    if (!need(res, 'webhooks:manage')) return;
    res.json({ data: [...store.hooks.values()].map((h) => ({ id: h.id, url: h.url, events: h.events, created_at: h.created_at })) });
  });

  v1.get('/webhooks/:id/deliveries', (req, res) => {
    if (!need(res, 'webhooks:manage')) return;
    const id = String(req.params.id);
    if (!store.hooks.has(id)) return notFound(res, 'Webhook');
    res.json({ data: dispatcher.deliveries(id) });
  });

  v1.delete('/webhooks/:id', (req, res) => {
    if (!need(res, 'webhooks:manage')) return;
    if (!store.hooks.delete(String(req.params.id))) return notFound(res, 'Webhook');
    res.status(204).end();
  });

  app.use('/v1', v1);
  app.use((_req, res) => notFound(res, 'Route'));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if ((err as { type?: string }).type === 'entity.parse.failed') {
      apiError(res, 400, 'invalid_json', 'Request body is not valid JSON');
      return;
    }
    console.error(err);
    apiError(res, 500, 'internal', 'Internal error');
  });

  return app;
}
