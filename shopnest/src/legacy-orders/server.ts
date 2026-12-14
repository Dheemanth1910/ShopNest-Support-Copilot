import 'dotenv/config';
import { createApp } from './app';
import { loadConfig } from './config';
import { loadOrders, OrderRepo } from './repo';

const cfg = loadConfig();
const repo = new OrderRepo(loadOrders(cfg));
const app = createApp(cfg, repo);

app.listen(cfg.PORT, () => {
  console.log(`Legacy order system listening on :${cfg.PORT} (${repo.size} rows, chaos ${cfg.CHAOS})`);
  console.log(`Auth header: X-API-Key: ${cfg.LEGACY_API_KEY}`);
});
