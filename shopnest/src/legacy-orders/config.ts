import { z } from 'zod';

const rate = z.coerce.number().min(0).max(1);

export const ConfigSchema = z.object({
  PORT: z.coerce.number().int().default(4001),
  LEGACY_API_KEY: z.string().min(1).default('legacy-dev-key'),
  CHAOS: z.enum(['on', 'off']).default('on'),
  LOG: z.enum(['on', 'off']).default('on'),
  LATENCY_MIN_MS: z.coerce.number().min(0).default(200),
  LATENCY_MAX_MS: z.coerce.number().min(0).default(1200),
  SLOW_TAIL_RATE: rate.default(0.08),
  SLOW_TAIL_MS: z.coerce.number().min(0).default(4000),
  ERROR_RATE: rate.default(0.05),
  HANG_RATE: rate.default(0.01),
  HANG_MS: z.coerce.number().min(0).default(30_000),
  MAX_CONCURRENT: z.coerce.number().int().min(1).default(4),
  RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(60),
  DATA_FILE: z.string().default('data/orders.json'),
  SEED: z.coerce.number().int().default(42),
  SEED_NOW: z.string().default('2026-12-14T00:00:00Z'),
  ORDER_COUNT: z.coerce.number().int().min(100).default(3000),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  return ConfigSchema.parse(env);
}
