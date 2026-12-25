'use strict';
// The only file that talks to Catalyst.
const crypto = require('node:crypto');
const { zcAuth } = require('@zcatalyst/auth');
const { Datastore } = require('@zcatalyst/datastore');
const { Cache } = require('@zcatalyst/cache');

const KEY_COLUMNS = 'key_id, family_id, key_hash, key_name, scopes, limit_count, window_seconds, created_at, expires_at, revoked_at, rotated_to';
const NOT_ROTATED = 'none'; // a plain value is easier to compare in ZCQL than an empty column

const toKey = (row) => ({
  id: row.key_id,
  familyId: row.family_id,
  hash: row.key_hash,
  name: row.key_name,
  scopes: row.scopes.split(' '),
  // Numbers come back from Data Store as strings.
  limit: Number(row.limit_count),
  windowSeconds: Number(row.window_seconds),
  createdAt: Number(row.created_at),
  expiresAt: Number(row.expires_at),
  revokedAt: Number(row.revoked_at),
  rotatedTo: row.rotated_to === NOT_ROTATED ? null : row.rotated_to,
});

// Every value that goes into a ZCQL string passes through here.
function safe(value, pattern) {
  if (!pattern.test(String(value))) throw new Error('Refusing to put an unexpected value into ZCQL');
  return value;
}
const ID = /^[0-9a-f]{16}$/;
const INT = /^\d{1,16}$/;
const WINDOW = /^[0-9a-f]{16}\.\d{1,5}\.\d{1,12}$/;

async function insertOnce(table, row) {
  try {
    await table.insertRow(row);
    return true;
  } catch (err) {
    // The SDK rejects with a plain object here, not with an Error.
    if (err && err.code === 'DUPLICATE_VALUE') return false;
    throw err;
  }
}

async function createStore(req) {
  // Admin scope: callers of an API key service are not Catalyst users, so there is no user to act as.
  // Always pass the app to the service class, so calls run with the scope you chose.
  const app = await zcAuth.init(req, { scope: 'admin' });
  const datastore = new Datastore(app);
  const segment = new Cache(app).segment(); // the default segment
  const query = (text) => datastore.executeZCQLQuery(text);

  async function deleteRows(ids) {
    try {
      await datastore.table('RateWindows').deleteRows(ids);
    } catch (err) {
      // None of the rows is there any more: another cleanup, or our own first try, was faster.
      if (err?.code !== 'INVALID_ID') throw err;
    }
  }

  // Inserts the same value twice. true means the second insert was refused.
  async function isUnique(name, column, makeRow) {
    const table = datastore.table(name);
    const first = makeRow();
    const second = { ...makeRow(), [column]: first[column] };
    const added = [];
    try {
      for (const row of [first, second]) added.push((await table.insertRow(row)).ROWID);
      return false;
    } catch (err) {
      if (err?.code === 'DUPLICATE_VALUE') return true;
      throw err;
    } finally {
      if (added.length) await table.deleteRows(added);
    }
  }

  return {
    // Returns the columns that should be unique and are not. Without the unique column, inserts do not
    // exclude each other and "hits + 1" loses counts, so the limit would silently mean nothing.
    async missingUniqueColumns() {
      const hex = () => crypto.randomBytes(8).toString('hex');
      const windowRow = () => ({ window_key: `check.${hex()}`, hits: 1, window_end: 1 });
      const keyRow = () => ({
        key_id: hex(), family_id: hex(), key_hash: '0'.repeat(64), key_name: 'table check', scopes: 'none:none', limit_count: 1,
        window_seconds: 1, created_at: 1, expires_at: 1, revoked_at: 1, rotated_to: NOT_ROTATED, rotated_from: `new:${hex()}`,
      });
      const missing = [];
      for (const [table, column, makeRow] of [['RateWindows', 'window_key', windowRow], ['ApiKeys', 'key_id', keyRow], ['ApiKeys', 'rotated_from', keyRow]]) {
        if (!(await isUnique(table, column, makeRow))) missing.push(`${table}.${column}`);
      }
      return missing;
    },

    async getKey(id) {
      const rows = await query(`SELECT ${KEY_COLUMNS} FROM ApiKeys WHERE key_id = '${safe(id, ID)}' LIMIT 1`);
      return rows.length ? toKey(rows[0].ApiKeys) : null;
    },

    // The key that a rotation of this one created, if there is one.
    async getSuccessor(id) {
      const rows = await query(`SELECT ${KEY_COLUMNS} FROM ApiKeys WHERE rotated_from = '${safe(id, ID)}' LIMIT 1`);
      return rows.length ? toKey(rows[0].ApiKeys) : null;
    },

    // ROWID order is stable, but it is not the order of creation.
    async listKeys(offset, limit) {
      // The first number in LIMIT is a position that starts at 1.
      const rows = await query(`SELECT ${KEY_COLUMNS} FROM ApiKeys ORDER BY ROWID ASC LIMIT ${safe(offset + 1, INT)}, ${safe(limit, INT)}`);
      return rows.map((row) => toKey(row.ApiKeys));
    },

    // Returns false if the id is taken, or if the key it replaces already has a successor.
    // rotated_from is unique. That insert, not an UPDATE, decides who may rotate a key.
    insertKey: (key) => insertOnce(datastore.table('ApiKeys'), {
      key_id: key.id,
      family_id: key.familyId,
      key_hash: key.hash,
      key_name: key.name,
      scopes: key.scopes.join(' '),
      limit_count: key.limit,
      window_seconds: key.windowSeconds,
      created_at: key.createdAt,
      expires_at: key.expiresAt,
      revoked_at: 0,
      rotated_to: NOT_ROTATED,
      rotated_from: key.rotatedFrom || `new:${key.id}`,
    }),

    // Returns false if the key was already revoked. Only the winner of the insert above gets here.
    async markRotated(id, newId, expiresAt) {
      const rows = await query(
        `UPDATE ApiKeys SET rotated_to = '${safe(newId, ID)}', expires_at = ${safe(expiresAt, INT)} ` +
        `WHERE key_id = '${safe(id, ID)}' AND revoked_at = 0`);
      return rows.length > 0;
    },

    async markRevoked(id, at) {
      await query(`UPDATE ApiKeys SET revoked_at = ${safe(at, INT)} WHERE key_id = '${safe(id, ID)}' AND revoked_at = 0`);
    },

    // Counts one request and returns the new count, or null if no row matched.
    // The caller must compare the count with the limit. "hits < limit" only saves writes when the window is
    // already full: do not count on it when updates overlap: they may pass it. The +1 is atomic, and each caller gets its own number.
    async addHit(windowKey, limit) {
      const rows = await query(
        `UPDATE RateWindows SET hits = hits + 1 WHERE window_key = '${safe(windowKey, WINDOW)}' AND hits < ${safe(limit, INT)}`);
      return rows.length ? Number(rows[0].RateWindows.hits) : null;
    },

    async getHits(windowKey) {
      const rows = await query(`SELECT hits FROM RateWindows WHERE window_key = '${safe(windowKey, WINDOW)}' LIMIT 1`);
      return rows.length ? Number(rows[0].RateWindows.hits) : null;
    },

    insertWindow: (windowKey, end) =>
      insertOnce(datastore.table('RateWindows'), { window_key: windowKey, hits: 1, window_end: end }),

    // Deletes counters of windows that ended before the given time (epoch seconds).
    async deleteOldWindows(before, batches = 10, batchSize = 100) {
      let deleted = 0;
      for (let i = 0; i < batches; i++) {
        const rows = await query(`SELECT ROWID FROM RateWindows WHERE window_end < ${safe(before, INT)} LIMIT ${batchSize}`);
        if (rows.length) await deleteRows(rows.map((row) => row.RateWindows.ROWID));
        deleted += rows.length;
        if (rows.length < batchSize) return { deleted, more: false };
      }
      return { deleted, more: true };
    },

    readCounter: (key) => segment.getValue(key),
    // update() also inserts. Without an expiry it would keep the counter for 48 hours.
    writeCounter: (key, value, hours) => segment.update(key, value, hours),
  };
}

module.exports = { createStore };
