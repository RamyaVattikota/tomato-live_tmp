// Usage: node scripts/simulate.js http://localhost:3000   (server needs EVAL_ENABLED=true)
const crypto = require('crypto');
const BASE = process.argv[2] || 'http://localhost:3000';
const call = async (path, token, body, headers = {}) => {
  const r = await fetch(BASE + path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, ...headers }, body: typeof body === 'string' ? body : body && JSON.stringify(body) });
  const json = await r.json();
  if (!r.ok) throw new Error(path + ' ' + JSON.stringify(json));
  return json;
};
(async () => {
  const near = { lat: 13.2172, lng: 79.1003 };
  const a = await call('/api/eval/actors', '', { riders: 100, restaurants: 10, customers: 20, near, rider_capacity: 2 });
  const move = () => Promise.all(a.riders.map(r => call(`/api/riders/${r.id}/location`, r.token, { lat: near.lat + Math.random() / 200, lng: near.lng + Math.random() / 200 })));
  await move();
  const orders = await Promise.all(Array.from({ length: 200 }, async (_, i) => {
    const cu = a.customers[i % 20], re = a.restaurants[i % 10];
    const o = await call('/api/orders', cu.token, { restaurant_id: re.id, items: [{ name: 'Meal', price: 100, qty: 1 }], drop: near }, { 'idempotency-key': crypto.randomUUID() });
    const raw = JSON.stringify({ id: 'evt_' + o.id, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } }), t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex');
    await call('/api/payments/webhook', '', raw, { 'x-signature': `t=${t},v1=${sig}` });
    for (const status of ['ACCEPTED', 'READY']) await call(`/api/orders/${o.id}/status`, re.token, { status });
    return o.id;
  }));
  const assigned = new Map(); let maxLoad = 0;
  for (let round = 0; round < 60 && assigned.size < orders.length; round++) {
    await new Promise(r => setTimeout(r, 500)); await move();
    for (const r of a.riders) {
      const got = [];
      for (const f of (await call(`/api/riders/${r.id}/offers`, r.token)).offers) {
        await call(`/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token, {});
        if (assigned.has(f.order_id)) throw new Error('DOUBLE ASSIGNMENT');
        assigned.set(f.order_id, r.id); got.push(f.order_id);
      }
      maxLoad = Math.max(maxLoad, got.length);
      for (const oid of got) for (const status of ['PICKED_UP', 'DELIVERED']) await call(`/api/orders/${oid}/status`, r.token, { status });
    }
  }
  console.log({ orders: orders.length, assigned: assigned.size, maxOffersPerRiderPerRound: maxLoad });
})().catch(e => { console.error(e.message); process.exit(1); });
