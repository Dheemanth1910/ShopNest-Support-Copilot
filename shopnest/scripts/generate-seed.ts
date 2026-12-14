import 'dotenv/config';
import fs from 'node:fs';
import { loadConfig } from '../src/legacy-orders/config';
import { generateDataset } from '../src/legacy-orders/seed';

const cfg = loadConfig();
const { orders, manifest } = generateDataset({ seed: cfg.SEED, now: new Date(cfg.SEED_NOW), count: cfg.ORDER_COUNT });

fs.mkdirSync('data', { recursive: true });
fs.writeFileSync(cfg.DATA_FILE, JSON.stringify(orders));
fs.writeFileSync('data/seed-manifest.json', JSON.stringify(manifest, null, 2));

console.log(`Wrote ${orders.length} rows to ${cfg.DATA_FILE}`);
console.log(`Wrote data/seed-manifest.json (planted anomalies, for checking your data quality report)`);
console.log(JSON.stringify(manifest.totals, null, 2));
