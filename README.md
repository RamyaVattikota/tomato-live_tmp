# Tomato Live
Order dispatch and live tracking backend. Node 20+, no dependencies.

## Setup
    cp .env.example .env
    node --env-file=.env src/server.js
    npm test
    npm run simulate -- http://localhost:3000
API docs: `/docs`.

## Test logins (SEED=true)
customer@demo.com, restaurant@demo.com, rider@demo.com, password `demo1234`. admin@demo.com uses ADMIN_PASSWORD.

## Tracking
SSE at `GET /api/orders/:id/track` with a Bearer header or `?token=`. Events: snapshot, status, location (each includes the ETA).

## Feature status
- Done: M1 to M6, G1 (race rules), G2.
- Partial: M7 is rule-based over two internal tools (no LLM). Data is in memory and lost on restart. No bonus features.

## AI usage log
- Claude generated the first version of the code, tests and docs.
- My changes and review: (write yours here)
