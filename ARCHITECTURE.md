# Architecture
```mermaid
flowchart LR
  Client --> API --> State[(In-memory state)]
  API -- READY --> Queue --> Worker[Dispatch tick, 250 ms] --> State
  Rider -- ping --> Grid[(Spatial grid)] --> Worker
  State --> SSE --> Customer
```
## Data model
User(id, role), Rider(capacity, load, pending, pos, seen), Order(status, paid, rider_id, offer, tried), Offer(state, expires).

## Concurrency
One process, one thread. Choosing a rider and reserving capacity happen with no `await` between them, so they cannot interleave. A pending offer counts toward capacity and an order has at most one. An accept after 30 s returns 409 and the order moves on.

## Trade-offs
- In memory: simple and fast, but data is lost on restart and only one instance can run.
- To scale: Postgres for orders, idempotency keys and events (unique constraints, row locks), Redis GEO for locations, a durable queue, pub/sub for SSE.
- Location writes are O(1): one map update, moving cells only when needed.
