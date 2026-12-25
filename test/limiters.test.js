'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startService, gate } = require('./helpers');
const { createDatastoreLimiter } = require('../functions/api_keys_demo/api-keys/limiters');

async function start(t, options) {
  const service = await startService(options);
  t.after(service.stop);
  return service;
}
const isHit = (r) => r.path === '/query' && r.body.query.startsWith('UPDATE RateWindows ');
const count = (results, status) => results.filter((r) => r.status === status).length;
const parallel = (n, f) => Promise.all(Array.from({ length: n }, f));

for (const limiter of ['datastore', 'cache']) {
  test(`${limiter}: one request at a time is counted exactly`, async (t) => {
    const { create, use } = await start(t, { limiter });
    const { apiKey } = await create({ limit: 3 });
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await use(apiKey));
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 429, 429]);
    assert.deepEqual(results.map((r) => r.headers.get('x-ratelimit-remaining')), ['2', '1', '0', '0', '0']);
    const wait = Number(results[4].headers.get('retry-after'));
    assert.ok(wait >= 1 && wait <= 86400);
  });
}

test('datastore: 40 requests at once on a new window, exactly 5 get in', async (t) => {
  const { create, use, catalyst } = await start(t);
  const { apiKey } = await create({ limit: 5 });
  // All 40 see that the window has no row yet: the hardest moment.
  catalyst.intercept = gate(40, isHit);
  const results = await parallel(40, () => use(apiKey));
  assert.equal(count(results, 200), 5);
  assert.equal(count(results, 429), 35);
  // Every caller got its own number.
  assert.deepEqual(results.filter((r) => r.status === 200).map((r) => r.headers.get('x-ratelimit-remaining')).sort(), ['0', '1', '2', '3', '4']);
  assert.ok(catalyst.tables.RateWindows.rows[0].hits >= 5); // the counter itself may go past the limit
});

test('datastore: 40 requests at once on a window that is in use, exactly the free places get in', async (t) => {
  // All 40 updates pass "hits < 5" before the first one is written, as on the live service.
  const { create, use, catalyst } = await start(t);
  const { apiKey } = await create({ limit: 5 });
  await use(apiKey);
  catalyst.intercept = gate(40, isHit);
  const results = await parallel(40, () => use(apiKey));
  assert.equal(count(results, 200), 4);
  assert.equal(count(results, 429), 36);
  assert.equal((await use(apiKey)).status, 429);
});

test('cache: 40 requests at once all get in, although the limit is 5', async (t) => {
  // Not a wish, a warning. If this ever fails, the README is wrong.
  const { create, use, catalyst } = await start(t, { limiter: 'cache' });
  const { apiKey } = await create({ limit: 5 });
  catalyst.intercept = gate(40, (r) => r.path === '/cache' && r.method === 'GET');
  const results = await parallel(40, () => use(apiKey));
  assert.equal(count(results, 200), 40);
  const [counter] = catalyst.cache.values();
  assert.equal(counter.value, '1'); // 39 requests were never counted
  assert.equal(counter.hours, 25);
});

test('datastore: a lost answer makes the SDK count one request twice, so fewer get in, never more', async (t) => {
  const { create, use, catalyst } = await start(t);
  const { apiKey } = await create({ limit: 5 });
  assert.equal((await use(apiKey)).status, 200); // creates the row
  let lost = 0;
  catalyst.intercept = (r) => (isHit(r) && lost++ === 0 ? 'lose-answer' : undefined);
  const results = [];
  for (let i = 0; i < 5; i++) results.push(await use(apiKey));
  assert.equal(1 + count(results, 200), 4); // the limit was 5
  assert.equal(catalyst.tables.RateWindows.rows[0].hits, 5);
});

test('datastore: a lost answer on the last place refuses the request that got it', async (t) => {
  const { create, use, catalyst } = await start(t);
  const { apiKey } = await create({ limit: 2 });
  await use(apiKey);
  let lost = 0;
  catalyst.intercept = (r) => (isHit(r) && lost++ === 0 ? 'lose-answer' : undefined);
  assert.equal((await use(apiKey)).status, 429);
  assert.equal(catalyst.tables.RateWindows.rows[0].hits, 2);
});

test('cache: a lost answer writes the same number again, so nothing is counted twice', async (t) => {
  const { create, use, catalyst } = await start(t, { limiter: 'cache' });
  const { apiKey } = await create({ limit: 3 });
  let lost = 0;
  catalyst.intercept = (r) => (r.path === '/cache' && r.method === 'PUT' && lost++ === 0 ? 'lose-answer' : undefined);
  const results = [];
  for (let i = 0; i < 4; i++) results.push(await use(apiKey));
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 429]);
});

test('datastore: a window created by another request a moment earlier is not mistaken for a full one', async () => {
  let hits = null;
  const store = {
    addHit: async (_, limit) => (hits !== null && hits < limit ? ++hits : null),
    getHits: async () => (hits ??= 1), // the other request creates the row just before we look
    insertWindow: async () => false,
  };
  const result = await createDatastoreLimiter(store).hit('0123456789abcdef', 5, 60);
  assert.deepEqual([result.allowed, result.remaining], [true, 3]);
});

test('two keys do not share a limit', async (t) => {
  const { create, use } = await start(t);
  const [a, b] = [await create({ limit: 1 }), await create({ limit: 1 })];
  assert.equal((await use(a.apiKey)).status, 200);
  assert.equal((await use(b.apiKey)).status, 200);
  assert.equal((await use(a.apiKey)).status, 429);
});

test('fixed windows: up to twice the limit can pass around the change of window', async () => {
  let clock = 59_000;
  const rows = new Map();
  const store = {
    addHit: async (k, limit) => (rows.has(k) && rows.get(k) < limit ? (rows.set(k, rows.get(k) + 1), rows.get(k)) : null),
    getHits: async (k) => rows.get(k) ?? null,
    insertWindow: async (k) => !rows.has(k) && Boolean(rows.set(k, 1)),
  };
  const limiter = createDatastoreLimiter(store, { now: () => clock });
  const burst = async () => {
    let ok = 0;
    for (let i = 0; i < 10; i++) if ((await limiter.hit('0123456789abcdef', 5, 60)).allowed) ok++;
    return ok;
  };
  assert.equal(await burst(), 5);
  clock = 60_000;
  assert.equal(await burst(), 5); // 10 requests in about one second
});

test('cleanup deletes ended windows only', async (t) => {
  const { create, use, admin, catalyst } = await start(t);
  const { apiKey } = await create();
  await use(apiKey);
  const [live] = catalyst.tables.RateWindows.rows;
  for (let i = 0; i < 250; i++) catalyst.tables.RateWindows.rows.push({ ...live, ROWID: String(1000 + i), window_key: `old-${i}`, window_end: 1 });
  assert.deepEqual((await admin('POST', '/admin/cleanup')).body, { deleted: 250, more: false });
  assert.deepEqual(catalyst.tables.RateWindows.rows, [live]);
  // Two cleanups that pick the same rows do not fail.
  catalyst.tables.RateWindows.rows.push({ ...live, ROWID: '5000', window_key: 'old', window_end: 1 });
  catalyst.intercept = gate(2, (r) => r.method === 'DELETE');
  assert.deepEqual((await parallel(2, () => admin('POST', '/admin/cleanup'))).map((r) => r.status), [200, 200]);
});

test('an unknown LIMITER setting refuses requests instead of running without a limit', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { use } = await start(t, { limiter: 'none' });
  assert.equal((await use('x')).status, 503);
});
