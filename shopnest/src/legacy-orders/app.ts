import express, { type NextFunction, type Request, type Response } from 'express';
import type { Config } from './config';
import type { OrderRepo } from './repo';
import { toWire } from './serialize';
import type { Status } from './types';

const STATUSES: readonly string[] = ['processing', 'invoiced', 'shipped', 'delivered', 'canceled'];

export function createApp(cfg: Config, repo: OrderRepo) {
  const app = express();
  app.disable('x-powered-by');

  // Request log (one JSON line per request)
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      if (cfg.LOG === 'on') {
        console.log(JSON.stringify({ t: new Date().toISOString(), method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - start }));
      }
    });
    next();
  });

  // Health check: no auth, no chaos
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', rows: repo.size });
  });

  const api = express.Router();

  // 1) Auth: a shared key in X-API-Key. Failures are plain text, not JSON.
  api.use((req, res, next) => {
    if (req.header('x-api-key') !== cfg.LEGACY_API_KEY) {
      res.status(401).type('text').send('Unauthorized');
      return;
    }
    next();
  });

  // 2) Rate limit: fixed one-minute window. 429 has NO Retry-After header.
  let windowStart = Date.now();
  let windowCount = 0;
  api.use((_req, res, next) => {
    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      windowCount = 0;
    }
    windowCount++;
    if (windowCount > cfg.RATE_LIMIT_PER_MIN) {
      res.status(429).type('text').send('Too Many Requests');
      return;
    }
    next();
  });

  // 3) Concurrency gate: this system was never built for ticket volume. 503 DOES carry Retry-After.
  let inFlight = 0;
  api.use((_req, res, next) => {
    if (inFlight >= cfg.MAX_CONCURRENT) {
      res.set('Retry-After', '2').status(503).type('text').send('Service Unavailable');
      return;
    }
    inFlight++;
    let released = false;
    res.on('close', () => {
      if (!released) {
        released = true;
        inFlight--;
      }
    });
    next();
  });

  // 4) Chaos: slow responses, a slow tail, random 500 HTML pages, and requests that never answer.
  api.use((req: Request, res: Response, next: NextFunction) => {
    if (cfg.CHAOS === 'off') {
      next();
      return;
    }
    if (Math.random() < cfg.HANG_RATE) {
      const drop = setTimeout(() => req.socket.destroy(), cfg.HANG_MS);
      res.on('close', () => clearTimeout(drop));
      return; // never calls next(); the client sees nothing until the connection is dropped
    }
    let delay = cfg.LATENCY_MIN_MS + Math.random() * (cfg.LATENCY_MAX_MS - cfg.LATENCY_MIN_MS);
    if (Math.random() < cfg.SLOW_TAIL_RATE) delay += cfg.SLOW_TAIL_MS * (1 + Math.random());
    const timer = setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      if (Math.random() < cfg.ERROR_RATE) {
        res
          .status(500)
          .type('html')
          .send('<html><body><h1>500 Internal Server Error</h1><pre>java.lang.NullPointerException\n  at OrderDao.load(OrderDao.java:212)</pre></body></html>');
        return;
      }
      next();
    }, delay);
    res.on('close', () => clearTimeout(timer));
  });

  // GET /api/orders/:id
  // Quirk: a missing order is HTTP 200 with an error body, not a 404.
  api.get('/orders/:id', (req, res) => {
    const order = repo.get(req.params.id);
    if (!order) {
      res.json({ error: 'ORDER_NOT_FOUND', message: `No order found for id ${req.params.id}` });
      return;
    }
    res.json({ order: toWire(order) });
  });

  // GET /api/orders?customer_id=...&status=...&limit=...&offset=...
  // Quirks: limit is silently capped at 20, results are unsorted, and duplicate rows can appear.
  api.get('/orders', (req, res) => {
    const customerId = typeof req.query.customer_id === 'string' ? req.query.customer_id : '';
    if (!customerId) {
      res.status(400).type('text').send('customer_id is required');
      return;
    }
    const statusParam = typeof req.query.status === 'string' ? req.query.status : undefined;
    const status = statusParam && STATUSES.includes(statusParam) ? (statusParam as Status) : undefined;
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '20'), 10) || 20, 1), 20);
    const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0);

    const all = repo.listByCustomer(customerId, status);
    res.json({
      results: all.slice(offset, offset + limit).map(toWire),
      total: all.length,
      limit,
      offset,
    });
  });

  app.use('/api', api);
  return app;
}
