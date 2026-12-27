// In-memory domain: orders, rider locations, dispatch queue, payments, support.
// Node runs JS on one thread, so a function with no `await` is atomic.
const crypto = require('crypto');
const OFFER_MS = +process.env.OFFER_MS || 30000, RADIUS_KM = +process.env.RADIUS_KM || 5, CELL = 0.01;
const db = { users: new Map(), orders: new Map(), riders: new Map(), offers: new Map(),
  grid: new Map(), idem: new Map(), events: new Set(), subs: new Map() };
const queue = new Set();
class Err extends Error { constructor(status, code, msg) { super(msg); Object.assign(this, { status, code }); } }
const fail = (s, c, m) => { throw new Err(s, c, m); };
const id = p => p + '_' + crypto.randomBytes(6).toString('hex');
const point = p => p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180
  ? { lat: p.lat, lng: p.lng } : fail(400, 'VALIDATION', 'lat and lng are required numbers');
const km = (a, b) => { const r = Math.PI / 180, x = (b.lng - a.lng) * r * Math.cos((a.lat + b.lat) * r / 2), y = (b.lat - a.lat) * r;
  return Math.hypot(x, y) * 6371; };

function addUser(role, extra = {}) {
  const u = { id: id(role), role, ...extra };
  db.users.set(u.id, u);
  if (role === 'rider') db.riders.set(u.id, { id: u.id, capacity: extra.capacity || 2, load: new Set(), pending: new Set(), pos: null, seen: 0, cell: null });
  return u;
}

// Spatial grid: each cell is about 1.1 km
const cellOf = p => Math.floor(p.lat / CELL) + ':' + Math.floor(p.lng / CELL);
function offline(r) { db.grid.get(r.cell)?.delete(r.id); r.cell = null; }
function ping(riderId, body) {
  const r = db.riders.get(riderId), pos = point(body), cell = cellOf(pos);
  if (cell !== r.cell) { offline(r); if (!db.grid.has(cell)) db.grid.set(cell, new Set()); db.grid.get(cell).add(r.id); r.cell = cell; }
  r.pos = pos; r.seen = Date.now();
  for (const o of r.load) emit(db.orders.get(o), 'location');
}
const online = r => r.cell && Date.now() - r.seen < 60000;
function nearest(from, skip) {
  const [a, b] = cellOf(from).split(':').map(Number), n = Math.ceil(RADIUS_KM / 1.1);
  const m = Math.ceil(n / Math.max(Math.cos(from.lat * Math.PI / 180), 0.2));
  let best = null, bd = RADIUS_KM;
  for (let i = -n; i <= n; i++) for (let j = -m; j <= m; j++)
    for (const rid of db.grid.get(`${a + i}:${b + j}`) || []) {
      const r = db.riders.get(rid);
      if (!online(r) || skip.has(rid) || r.load.size + r.pending.size >= r.capacity) continue;
      const d = km(from, r.pos);
      if (d <= bd) { best = r; bd = d; }
    }
  return best;
}

function eta(o) {
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return null;
  const r = db.riders.get(o.rider_id), mins = d => d / 20 * 60; // 20 km/h
  let m = mins(km(o.pickup, o.drop));
  if (o.status === 'PICKED_UP') m = mins(km(r.pos || o.pickup, o.drop));
  else m += Math.max(r?.pos ? mins(km(r.pos, o.pickup)) : 5, o.status === 'READY' ? 0 : 10);
  return Math.ceil(m);
}
const view = o => ({ id: o.id, status: o.status, total: o.total, payment_status: o.paid ? 'PAID' : 'PENDING', items: o.items,
  customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id, eta_minutes: eta(o),
  rider_location: db.riders.get(o.rider_id)?.pos || null, history: o.history });
function emit(o, type) { for (const send of db.subs.get(o.id) || []) send(type, view(o)); }

function createOrder(user, body, key) {
  if (!key) fail(400, 'VALIDATION', 'Idempotency-Key header is required');
  const k = user.id + ':' + key, hash = JSON.stringify(body), old = db.idem.get(k);
  if (old) return old.hash === hash ? { order: db.orders.get(old.orderId), replay: true } : fail(422, 'IDEMPOTENCY_MISMATCH', 'Key reused with a different body');
  const rest = db.users.get(body.restaurant_id);
  if (rest?.role !== 'restaurant') fail(400, 'VALIDATION', 'Unknown restaurant_id');
  const items = body.items;
  if (!Array.isArray(items) || !items.length || !items.every(i => i && typeof i.name === 'string' && i.price > 0 && Number.isInteger(i.qty) && i.qty > 0))
    fail(400, 'VALIDATION', 'items must be [{name, price, qty}]');
  const o = { id: id('ord'), customer_id: user.id, restaurant_id: rest.id, rider_id: null, status: 'PLACED', paid: false, items,
    total: items.reduce((s, i) => s + i.price * i.qty, 0), pickup: rest.location, drop: point(body.drop), tried: new Set(), offer: null,
    history: [{ status: 'PLACED', at: new Date().toISOString() }] };
  db.orders.set(o.id, o); db.idem.set(k, { hash, orderId: o.id });
  return { order: o };
}

const NEXT = { PLACED: ['ACCEPTED', 'CANCELLED'], ACCEPTED: ['READY', 'CANCELLED'], READY: ['PICKED_UP', 'CANCELLED'], PICKED_UP: ['DELIVERED'] };
function setStatus(user, o, status) {
  const mine = user.role === 'admin' || (user.role === 'restaurant' && user.id === o.restaurant_id);
  const allowed = status === 'CANCELLED' ? mine || (user.id === o.customer_id && o.status !== 'READY')
    : ['ACCEPTED', 'READY'].includes(status) ? mine : user.role === 'admin' || user.id === o.rider_id;
  if (!allowed) fail(403, 'FORBIDDEN', 'You cannot set this status');
  if (!NEXT[o.status]?.includes(status)) fail(409, 'ILLEGAL_TRANSITION', `${o.status} -> ${status} is not allowed`);
  if (status === 'ACCEPTED' && !o.paid) fail(409, 'PAYMENT_REQUIRED', 'Payment has not succeeded');
  if (status === 'PICKED_UP' && !o.rider_id) fail(409, 'NO_RIDER', 'No rider assigned');
  o.status = status; o.history.push({ status, at: new Date().toISOString() });
  if (status === 'READY') queue.add(o.id);
  if (status === 'CANCELLED') { queue.delete(o.id); closeOffer(o, 'cancelled'); }
  if (['CANCELLED', 'DELIVERED'].includes(status)) db.riders.get(o.rider_id)?.load.delete(o.id);
  emit(o, 'status');
}

// Dispatch. A pending offer reserves one capacity slot; an order has at most one.
function closeOffer(o, state) {
  const f = db.offers.get(o.offer);
  if (!f) return;
  f.state = state; db.riders.get(f.rider_id).pending.delete(f.offer_id); o.offer = null;
}
function tick() {
  const now = Date.now();
  for (const r of db.riders.values()) if (r.cell && !online(r)) offline(r);
  for (const f of db.offers.values()) if (f.state === 'pending' && now >= f.expires) {
    closeOffer(db.orders.get(f.order_id), 'expired'); queue.add(f.order_id);
  }
  for (const oid of queue) {
    const o = db.orders.get(oid), r = nearest(o.pickup, o.tried);
    if (!r) { o.tried.clear(); continue; } // nobody free: retry on the next tick
    const f = { offer_id: id('off'), order_id: oid, rider_id: r.id, state: 'pending', expires: now + OFFER_MS };
    db.offers.set(f.offer_id, f); r.pending.add(f.offer_id); o.offer = f.offer_id; o.tried.add(r.id); queue.delete(oid);
  }
}
function accept(riderId, offerId) {
  const f = db.offers.get(offerId);
  if (!f || f.rider_id !== riderId) fail(404, 'NOT_FOUND', 'Offer not found');
  const o = db.orders.get(f.order_id);
  if (f.state === 'accepted') return o;
  if (f.state !== 'pending' || Date.now() >= f.expires) fail(409, 'OFFER_EXPIRED', 'Offer is no longer available');
  closeOffer(o, 'accepted'); o.rider_id = riderId; db.riders.get(riderId).load.add(o.id);
  emit(o, 'status');
  return o;
}

function webhook(raw, header = '') {
  const [, t, sig] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header) || [];
  const want = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest();
  if (!sig || Math.abs(Date.now() / 1000 - t) > 300 || !crypto.timingSafeEqual(want, Buffer.from(sig, 'hex')))
    fail(401, 'BAD_SIGNATURE', 'Invalid or stale signature');
  let e; try { e = JSON.parse(raw); } catch { fail(400, 'VALIDATION', 'Invalid JSON'); }
  if (db.events.has(e.id)) return { received: true, duplicate: true };
  const o = db.orders.get(e.data?.order_id);
  if (!e.id || e.type !== 'payment.succeeded' || !o) fail(400, 'VALIDATION', 'Unknown event or order');
  if (e.data.amount !== o.total) fail(400, 'AMOUNT_MISMATCH', 'Amount does not match order total');
  db.events.add(e.id); o.paid = true; emit(o, 'status');
  return { received: true };
}

// Support agent: rule-based, answers only from tool results.
const tools = {
  get_order_status: o => ({ status: o.status, paid: o.paid, eta_minutes: eta(o) }),
  classify_delay: o => {
    if (['DELIVERED', 'CANCELLED'].includes(o.status)) return 'NOT_ACTIVE';
    if (!o.paid) return 'PAYMENT_PENDING';
    const mins = (Date.now() - Date.parse(o.history.at(-1).at)) / 60000;
    if (o.status === 'PLACED' || o.status === 'ACCEPTED') return mins > 15 ? 'RESTAURANT_DELAY' : 'NO_DELAY';
    if (!o.rider_id) return 'NO_RIDER_AVAILABLE';
    return mins > 20 ? 'TRANSIT_DELAY' : 'NO_DELAY';
  },
};
function support(o, question) {
  const s = tools.get_order_status(o), reason = tools.classify_delay(o);
  let answer = `Your order is ${s.status}.` + (s.eta_minutes ? ` Estimated arrival in about ${s.eta_minutes} minutes.` : '');
  if (/late|delay|why/i.test(question)) answer += ' ' + ({ PAYMENT_PENDING: 'Payment is not confirmed yet.', RESTAURANT_DELAY: 'The restaurant is taking longer than usual.',
    NO_RIDER_AVAILABLE: 'We are still finding a rider.', TRANSIT_DELAY: 'It is taking longer than usual after being marked ready.',
    NO_DELAY: 'The records show no unusual delay.', NOT_ACTIVE: 'The order is no longer active.' })[reason];
  return { answer, delay_reason: reason, tool_calls: [{ name: 'get_order_status', result: s }, { name: 'classify_delay', result: reason }] };
}

module.exports = { db, fail, Err, point, addUser, ping, view, createOrder, setStatus, accept, webhook, support, tick };
