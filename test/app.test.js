const test = require('node:test'), assert = require('assert');
const c = require('../src/core');
const at = { lat: 13.2, lng: 79.1 };
const items = [{ name: 'Idli', price: 50, qty: 2 }];

test('dispatch respects capacity, one rider per order, and late accepts fail', () => {
  const rest = c.addUser('restaurant', { location: at }), cust = c.addUser('customer'), rider = c.addUser('rider', { capacity: 2 });
  c.ping(rider.id, at);
  const orders = [1, 2, 3].map(i => c.createOrder(cust, { restaurant_id: rest.id, items, drop: at }, 'k' + i).order);
  assert.equal(c.createOrder(cust, { restaurant_id: rest.id, items, drop: at }, 'k1').order.id, orders[0].id);
  for (const o of orders) { assert.throws(() => c.setStatus(rest, o, 'ACCEPTED'), /Payment/); o.paid = true; c.setStatus(rest, o, 'ACCEPTED'); c.setStatus(rest, o, 'READY'); }
  c.tick();
  const pending = [...c.db.riders.get(rider.id).pending];
  assert.equal(pending.length, 2);
  c.accept(rider.id, pending[0]);
  c.db.offers.get(pending[1]).expires = 0;
  assert.throws(() => c.accept(rider.id, pending[1]), /no longer/);
  assert.throws(() => c.setStatus(rest, orders[0], 'DELIVERED'));
});

test('forged webhook is rejected', () => {
  assert.throws(() => c.webhook('{}', `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`), /signature/);
});
