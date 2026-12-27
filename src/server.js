const http = require('http'), crypto = require('crypto');
const c = require('./core');
const { db, fail } = c;
const SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');

const b64 = x => Buffer.from(JSON.stringify(x)).toString('base64url');
const mac = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const sign = u => { const s = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ sub: u.id, role: u.role, exp: Math.floor(Date.now() / 1000) + 86400 }); return s + '.' + mac(s); };
function auth(token) {
  const [h, p, s] = (token || '').split('.');
  if (!s || s.length !== 43 || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(mac(h + '.' + p)))) fail(401, 'UNAUTHORIZED', 'Missing or invalid token');
  const d = JSON.parse(Buffer.from(p, 'base64url'));
  if (d.exp < Date.now() / 1000 || !db.users.has(d.sub)) fail(401, 'UNAUTHORIZED', 'Token expired');
  return db.users.get(d.sub);
}
const hash = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
function register({ email, password, role, location }, allowAdmin) {
  if (typeof email !== 'string' || !email.includes('@') || typeof password !== 'string' || password.length < 8) fail(400, 'VALIDATION', 'Valid email and password of 8+ characters required');
  if (!['customer', 'restaurant', 'rider', ...(allowAdmin ? ['admin'] : [])].includes(role)) fail(400, 'VALIDATION', 'Invalid role');
  if ([...db.users.values()].some(u => u.email === email)) fail(409, 'CONFLICT', 'Email already registered');
  const salt = crypto.randomBytes(16).toString('hex');
  return c.addUser(role, { email, salt, pw: hash(password, salt), location: role === 'restaurant' ? c.point(location) : undefined });
}

const owns = (u, o) => u.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(u.id);
const order = (u, oid) => { const o = db.orders.get(oid); if (!o) fail(404, 'NOT_FOUND', 'Order not found'); if (!owns(u, o)) fail(403, 'FORBIDDEN', 'Not your order'); return o; };
const rider = (u, rid) => { if (u.role !== 'rider' || u.id !== rid) fail(403, 'FORBIDDEN', 'Only this rider'); };
const only = (u, role) => { if (u.role !== role) fail(403, 'FORBIDDEN', `Requires ${role} role`); };

// [method, path, needsAuth, handler]
const routes = [
  ['POST', '/api/auth/register', false, x => { const u = register(x.body); return [201, { id: u.id, token: sign(u) }]; }],
  ['POST', '/api/auth/login', false, ({ body }) => {
    const u = [...db.users.values()].find(u => u.email && u.email === body.email);
    if (!u || hash(String(body.password), u.salt) !== u.pw) fail(401, 'UNAUTHORIZED', 'Wrong email or password');
    return [200, { id: u.id, token: sign(u) }]; }],
  ['POST', '/api/eval/actors', false, ({ body }) => {
    if (process.env.EVAL_ENABLED !== 'true') fail(404, 'NOT_FOUND', 'Not found');
    const near = c.point(body.near), jitter = () => ({ lat: near.lat + (Math.random() - .5) / 100, lng: near.lng + (Math.random() - .5) / 100 });
    const make = (role, n) => Array.from({ length: Math.min(+n || 0, 1000) }, () => {
      const u = c.addUser(role, { capacity: +body.rider_capacity || 2, location: jitter() });
      return { id: u.id, token: sign(u), ...(role === 'rider' && { capacity: db.riders.get(u.id).capacity }) }; });
    return [200, { riders: make('rider', body.riders), restaurants: make('restaurant', body.restaurants), customers: make('customer', body.customers) }]; }],
  ['POST', '/api/orders', true, ({ user, body, req }) => { only(user, 'customer');
    const r = c.createOrder(user, body, req.headers['idempotency-key']); return [r.replay ? 200 : 201, c.view(r.order)]; }],
  ['GET', '/api/orders/:id', true, ({ user, p }) => [200, c.view(order(user, p[0]))]],
  ['POST', '/api/orders/:id/status', true, ({ user, p, body }) => { const o = order(user, p[0]); c.setStatus(user, o, body.status); return [200, c.view(o)]; }],
  ['GET', '/api/orders/:id/track', true, ({ user, p, res }) => {
    const o = order(user, p[0]);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    if (!db.subs.has(o.id)) db.subs.set(o.id, new Set());
    db.subs.get(o.id).add(send); send('snapshot', c.view(o));
    const beat = setInterval(() => res.write(': ping\n\n'), 15000);
    res.on('close', () => { clearInterval(beat); db.subs.get(o.id).delete(send); }); }],
  ['POST', '/api/riders/:id/location', true, ({ user, p, body }) => { rider(user, p[0]); c.ping(user.id, body); return [200, { ok: true }]; }],
  ['GET', '/api/riders/:id/offers', true, ({ user, p }) => { rider(user, p[0]);
    return [200, { offers: [...db.riders.get(user.id).pending].map(i => db.offers.get(i)).map(({ offer_id, order_id }) => ({ offer_id, order_id })) }]; }],
  ['POST', '/api/riders/:id/offers/:offerId/accept', true, ({ user, p }) => { rider(user, p[0]); return [200, c.view(c.accept(user.id, p[1]))]; }],
  ['POST', '/api/payments/webhook', false, ({ raw, req }) => [200, c.webhook(raw, req.headers['x-signature'])]],
  ['POST', '/api/support/ask', true, ({ user, body }) => { only(user, 'customer');
    if (typeof body.question !== 'string') fail(400, 'VALIDATION', 'question is required');
    const o = body.order_id ? order(user, body.order_id) : [...db.orders.values()].filter(o => o.customer_id === user.id).at(-1);
    if (!o) fail(404, 'NOT_FOUND', 'You have no orders');
    return [200, c.support(o, body.question)]; }],
];

const EXAMPLES = { '/api/auth/register': { email: 'a@b.com', password: 'password123', role: 'customer' }, '/api/auth/login': { email: 'customer@demo.com', password: 'demo1234' },
  '/api/orders': { restaurant_id: '', items: [{ name: 'Dosa', price: 100, qty: 1 }], drop: { lat: 13.22, lng: 79.1 } }, '/api/orders/:id/status': { status: 'ACCEPTED' },
  '/api/riders/:id/location': { lat: 13.21, lng: 79.1 }, '/api/support/ask': { question: 'where is my order?' },
  '/api/eval/actors': { riders: 2, restaurants: 1, customers: 1, near: { lat: 13.21, lng: 79.1 }, rider_capacity: 2 } };
const spec = { openapi: '3.0.0', info: { title: 'Tomato Live', version: '1.0.0' }, components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }, paths: {} };
for (const [m, path, secured] of routes) {
  const key = path.replace(/:(\w+)/g, '{$1}');
  (spec.paths[key] ||= {})[m.toLowerCase()] = { security: secured ? [{ bearer: [] }] : [], responses: { 200: { description: 'OK' }, 400: { description: '{error:{code,message}}' } },
    parameters: [...[...path.matchAll(/:(\w+)/g)].map(x => ({ name: x[1], in: 'path', required: true, schema: { type: 'string' } })),
      ...(key === '/api/orders' ? [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }] : [])],
    ...(EXAMPLES[path] && { requestBody: { content: { 'application/json': { schema: { type: 'object' }, example: EXAMPLES[path] } } } }) };
}
const DOCS = `<!doctype html><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui.css"><div id="d"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui-bundle.js"></script><script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#d'})</script>`;

const server = http.createServer(async (req, res) => {
  const reply = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/openapi.json') return reply(200, spec);
    if (url.pathname === '/docs' || url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(DOCS); }
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) { raw += chunk; if (raw.length > 65536) fail(413, 'TOO_LARGE', 'Body too large'); }
    for (const [method, path, secured, handler] of routes) {
      const match = url.pathname.match(new RegExp('^' + path.replace(/:\w+/g, '([^/]+)') + '$'));
      if (!match || method !== req.method) continue;
      const user = secured ? auth(req.headers.authorization?.replace('Bearer ', '') || url.searchParams.get('token')) : null;
      let body = {};
      if (raw && !path.endsWith('webhook')) { try { body = JSON.parse(raw) || {}; } catch { fail(400, 'VALIDATION', 'Invalid JSON'); } }
      const out = handler({ req, res, user, body, raw, p: match.slice(1) });
      return out && reply(...out);
    }
    fail(404, 'NOT_FOUND', 'Route not found');
  } catch (e) {
    if (!(e instanceof c.Err)) console.error(e);
    reply(e.status || 500, { error: { code: e.code && e.status ? e.code : 'INTERNAL', message: e.status ? e.message : 'Something went wrong' } });
  }
});

if (process.env.SEED === 'true') for (const role of ['customer', 'restaurant', 'rider', 'admin'])
  register({ email: `${role}@demo.com`, password: role === 'admin' ? process.env.ADMIN_PASSWORD || crypto.randomUUID() : 'demo1234', role, location: { lat: 13.2172, lng: 79.1003 } }, true);
setInterval(c.tick, 250).unref();
if (require.main === module) server.listen(process.env.PORT || 3000, () => console.log('listening'));
module.exports = server;
