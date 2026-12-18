import { z } from 'zod';

const rate = z.coerce.number().min(0).max(1);

export const HelpdeskConfigSchema = z.object({
  HELPDESK_PORT: z.coerce.number().int().default(4002),
  HELPDESK_COPILOT_TOKEN: z.string().min(1).default('hd-copilot-token'),
  HELPDESK_AGENT_TOKEN: z.string().min(1).default('hd-agent-token'),
  HELPDESK_ADMIN_TOKEN: z.string().min(1).default('hd-admin-token'),
  HELPDESK_CHAOS: z.enum(['on', 'off']).default('on'),
  HELPDESK_LOG: z.enum(['on', 'off']).default('on'),
  HELPDESK_LATENCY_MIN_MS: z.coerce.number().min(0).default(50),
  HELPDESK_LATENCY_MAX_MS: z.coerce.number().min(0).default(300),
  HELPDESK_ERROR_RATE: rate.default(0.01),
  HELPDESK_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(100),
  WEBHOOK_JITTER_MS: z.coerce.number().min(0).default(1500),
  WEBHOOK_DUPLICATE_RATE: rate.default(0.1),
  WEBHOOK_TIMEOUT_MS: z.coerce.number().min(1).default(5000),
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(4),
  WEBHOOK_RETRY_BASE_MS: z.coerce.number().min(1).default(1000),
  HELPDESK_DATA_FILE: z.string().default('data/tickets.json'),
  // Shared with the legacy order system so tickets reference real orders
  SEED: z.coerce.number().int().default(42),
  SEED_NOW: z.string().default('2026-12-14T00:00:00Z'),
  ORDER_COUNT: z.coerce.number().int().min(100).default(3000),
  TICKET_SEED: z.coerce.number().int().default(1337),
  TICKET_COUNT: z.coerce.number().int().min(10).default(300),
});

export type HelpdeskConfig = z.infer<typeof HelpdeskConfigSchema>;

export function loadHelpdeskConfig(env: Record<string, string | undefined> = process.env): HelpdeskConfig {
  return HelpdeskConfigSchema.parse(env);
}

/**
 * The helpdesk lives in the same simulated world as the seeded data. Its clock starts at SEED_NOW and runs
 * in real time from there, so new tickets always sort after the seeded ones, whatever the machine's date is.
 */
export function simClock(cfg: HelpdeskConfig): () => Date {
  const startedAt = Date.now();
  const base = Date.parse(cfg.SEED_NOW);
  return () => new Date(base + (Date.now() - startedAt));
}
