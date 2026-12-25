'use strict';
// Runs in its own process, so the check of the tables has not happened yet.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startService } = require('./helpers');

const body = { name: 'shop', scopes: ['quotes:read'], limit: 5, window_seconds: 60 };

for (const column of ['window_key', 'key_id', 'rotated_from']) {
  test(`no key can be created while ${column} is not unique`, async (t) => {
    const { admin, catalyst, stop } = await startService({ notUnique: column });
    t.after(stop);
    const refused = await admin('POST', '/admin/keys', body);
    assert.equal(refused.status, 500);
    assert.match(refused.body.error, new RegExp(`Not unique: \\w+\\.${column}\\.`));
    assert.equal(catalyst.tables.ApiKeys.rows.length + catalyst.tables.RateWindows.rows.length, 0); // nothing left behind
  });
}

test('with all unique columns the check runs once and leaves nothing behind', async (t) => {
  const { admin, catalyst, stop } = await startService();
  t.after(stop);
  assert.equal((await admin('POST', '/admin/keys', body)).status, 201);
  assert.equal(catalyst.requests.length, 1); // only the insert of the key
  assert.equal(catalyst.tables.ApiKeys.rows.length, 1);
  assert.equal(catalyst.tables.RateWindows.rows.length, 0);
});
