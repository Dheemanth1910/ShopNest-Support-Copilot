# ShopNest: Simulated Customer Systems + Support Copilot

This repo plays two roles:

1. **The customer's world** (`src/legacy-orders/`, soon `src/helpdesk/`): systems you did *not* write and *cannot change*. You build them once, then treat them as someone else's.
2. **Your deliverable** (`src/copilot/`, coming later): the support copilot, which only talks to the customer's systems through the API contract below.

**The rule:** when the legacy system is slow, inconsistent, or wrong, do not fix it. Handle it in the copilot (timeouts, retries, caching, validation, fallbacks). That is the skill being practiced.

## Quick start

```bash
npm install
cp .env.example .env     # optional, defaults work
npm run start:legacy     # serves on http://localhost:4001 (generates data in memory if none exists)
npm run seed             # optional: write data/orders.json + data/seed-manifest.json
npm test
npm run typecheck
```

```bash
curl -H "X-API-Key: legacy-dev-key" http://localhost:4001/api/orders/<orderId>
curl -H "X-API-Key: legacy-dev-key" "http://localhost:4001/api/orders?customer_id=<id>&limit=20&offset=0"
```

Turn the nastiness off while debugging your own code with `CHAOS=off`.

## The API contract (legacy order system)

Base URL `http://localhost:4001`. All `/api/*` routes need header `X-API-Key`.

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | No auth. Returns `{status, rows}` |
| GET | `/api/orders/:id` | Returns `{order}` |
| GET | `/api/orders?customer_id=&status=&limit=&offset=` | Returns `{results, total, limit, offset}`. `customer_id` required |

Statuses (v2 names): `processing`, `invoiced`, `shipped`, `delivered`, `canceled`.

## Known quirks (the "documentation the customer wishes they had written")

| # | Quirk | What your copilot must do |
|---|---|---|
| 1 | **Two wire formats** live side by side (about 35% v1, 65% v2). Nothing says which you got | Detect by shape (`order_id` vs `orderId`) and normalize to one internal type |
| 2 | **v1 dates** are `DD/MM/YYYY HH:mm` in UTC-3 with no timezone marker. v2 dates are ISO 8601 UTC | Parse carefully. Convert everything to UTC |
| 3 | **v1 money** is a string with a decimal comma (`"79,22"`). v2 is a number | Parse and validate |
| 4 | **v1 codes**: `DLVRD`, `SHPD`, `PROC`, `INVC`, `CNCL`; payment `CC`, `BOL`, `VCH`, `COD`; sale flag `Y`/`N`; installments as a string | Map to the v2 vocabulary |
| 5 | **Missing values**: v1 uses empty strings, v2 uses `null` | Treat both as missing |
| 6 | **Not found is HTTP 200** with `{error: "ORDER_NOT_FOUND"}` | Check the body, not just the status |
| 7 | **List `limit` is silently capped at 20**, no error | Paginate with `offset` and compare to `total` |
| 8 | **List results are unsorted** and can contain **duplicate rows** | Dedupe by order ID |
| 9 | **Latency** is 200 to 1200 ms normally, with a slow tail of several extra seconds | Set timeouts, never block a rep on it |
| 10 | **About 5% of requests return a 500 HTML page** (not JSON) | Retry with backoff. Don't assume JSON on errors |
| 11 | **About 1% of requests never answer**; the connection is dropped after 30 s | Use `AbortController` timeouts |
| 12 | **More than 4 concurrent requests get 503** with `Retry-After: 2` | Limit your own concurrency. Honor `Retry-After` |
| 13 | **More than 60 requests per minute get 429**, with **no** `Retry-After` header | Throttle yourself and use backoff |
| 14 | **Auth failures are plain-text 401** | Don't assume JSON on errors |
| 15 | **Messy data**: delivered orders with no delivery date, delivery dates before purchase dates, duplicate rows | Data quality checks (Phase 2) |

## Seed data

`npm run seed` writes about 3,000 orders (deterministic for a given `SEED`), shaped like the Olist dataset (32-character hex IDs, Olist-style product categories, payment types), with a `data/seed-manifest.json` listing the planted problems:

- `windowConflict`: purchased 31+ days ago, delivered 20 to 29 days ago. These land in the middle of the "30 days from delivery vs. purchase" policy conflict.
- `boundaryDelivery`: delivered exactly 29, 30 and 31 days before the reference date (`SEED_NOW`).
- `deliveredMissingDate`, `deliveredBeforePurchase`, `duplicateRows`: data quality traps.
- About 24% of orders include a sale item, for the "sale vs. defective" conflict.

The manifest is your answer key: a good data quality report should find these.

Using the real Olist CSVs instead: write a loader that outputs this `Order[]` JSON to `data/orders.json`. Olist has no sale flag, so you'd add one yourself.

## What's next

1. `src/helpdesk/`: fake helpdesk (list tickets, get ticket, post note, webhook on new ticket)
2. `src/copilot/adapters/`: `OrderClient` and `HelpdeskClient` with Zod normalization, retries, timeouts, and a concurrency limit
3. Synthetic data: policy docs with the four conflicts planted, about 250 tickets, a messy refund sample
