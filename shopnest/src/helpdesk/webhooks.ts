import { createHmac, randomUUID } from 'node:crypto';
import type { HelpdeskConfig } from './config';
import type { HelpdeskStore } from './store';
import type { Webhook, WebhookEvent } from './types';

export interface DeliveryRecord {
  webhook_id: string;
  event_id: string;
  type: WebhookEvent;
  attempt: number;
  status_code: number | null;
  error: string | null;
  at: string;
}

/**
 * Delivers webhooks the way real SaaS products do:
 *  - at-least-once: some events are delivered twice (same event_id)
 *  - unordered: each delivery is delayed by a random jitter
 *  - retried with exponential backoff if you don't answer 2xx within the timeout
 *  - thin payloads: ids only, you must fetch the ticket yourself
 *  - signed: X-Helpdesk-Signature = sha256 HMAC of "<timestamp>.<raw body>" with your secret
 */
export class WebhookDispatcher {
  private log: DeliveryRecord[] = [];

  constructor(private cfg: HelpdeskConfig, private store: HelpdeskStore, private clock: () => Date = () => new Date()) {}

  deliveries(hookId: string): DeliveryRecord[] {
    return this.log.filter((d) => d.webhook_id === hookId).slice(-100);
  }

  emit(type: WebhookEvent, data: Record<string, unknown>): void {
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ event_id: eventId, type, occurred_at: this.clock().toISOString(), data });
    for (const hook of this.store.hooks.values()) {
      if (!hook.events.includes(type)) continue;
      const delay = Math.random() * this.cfg.WEBHOOK_JITTER_MS;
      this.schedule(() => void this.attempt(hook, eventId, type, body, 1), delay);
      if (Math.random() < this.cfg.WEBHOOK_DUPLICATE_RATE) {
        this.schedule(() => void this.attempt(hook, eventId, type, body, 1), delay + 50 + Math.random() * 500);
      }
    }
  }

  private schedule(fn: () => void, ms: number): void {
    setTimeout(fn, ms).unref();
  }

  private async attempt(hook: Webhook, eventId: string, type: WebhookEvent, body: string, attempt: number): Promise<void> {
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', hook.secret).update(`${ts}.${body}`).digest('hex');
    let status: number | null = null;
    let error: string | null = null;
    try {
      const res = await fetch(hook.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-helpdesk-event-id': eventId,
          'x-helpdesk-timestamp': ts,
          'x-helpdesk-signature': `sha256=${signature}`,
        },
        body,
        signal: AbortSignal.timeout(this.cfg.WEBHOOK_TIMEOUT_MS),
      });
      status = res.status;
      await res.text().catch(() => '');
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    this.log.push({ webhook_id: hook.id, event_id: eventId, type, attempt, status_code: status, error, at: new Date().toISOString() });
    if (this.log.length > 2000) this.log.splice(0, 500);

    const ok = status !== null && status >= 200 && status < 300;
    if (!ok && attempt < this.cfg.WEBHOOK_MAX_ATTEMPTS) {
      this.schedule(() => void this.attempt(hook, eventId, type, body, attempt + 1), this.cfg.WEBHOOK_RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }
}
