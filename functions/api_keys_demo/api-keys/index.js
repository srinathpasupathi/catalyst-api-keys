'use strict';
// The reusable part. Copy this folder into your own function:
//
//   const { openApiKeys } = require('./api-keys');
//   const keys = await openApiKeys(req);
//   const { key, headers } = await keys.check(req.headers['x-api-key'], 'quotes:read');
//
// check() throws an error with status (401, 403, 429) and headers when the request must be refused.
const { createStore } = require('./catalyst-store');
const { createKeys, sha256 } = require('./keys');
const { createDatastoreLimiter, createCacheLimiter } = require('./limiters');
const { httpError } = require('./errors');

const LIMITERS = { datastore: createDatastoreLimiter, cache: createCacheLimiter };

let tablesChecked = false; // once per running function instance

// One per request: the Catalyst credentials come with the request.
async function openApiKeys(req, { limiter = 'datastore' } = {}) {
  if (!Object.hasOwn(LIMITERS, limiter)) throw new Error('limiter must be "datastore" or "cache"');
  const store = await createStore(req);
  const keys = createKeys({ store, limiter: LIMITERS[limiter](store) });
  // One hour of distance, so a function with a slow clock never loses a counter it still uses.
  const cleanup = () => store.deleteOldWindows(Math.floor(Date.now() / 1000) - 3600);
  // No key can be created while a unique column is missing.
  async function create(body) {
    if (!tablesChecked) {
      const missing = await store.missingUniqueColumns();
      if (missing.length) throw httpError(500, `Not unique: ${missing.join(', ')}. Create the column again with IsUnique, see the README`);
      tablesChecked = true;
    }
    return keys.create(body);
  }
  return { ...keys, create, cleanup };
}

module.exports = { openApiKeys, httpError, sha256 };
