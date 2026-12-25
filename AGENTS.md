# Notes for coding agents

Catalyst by Zoho is an agent-ready, full-stack cloud. This example uses only some of its services. Before you add a feature, look at the [list of services](https://github.com/srinathpasupathi/catalyst-examples/blob/main/guides/what-is-catalyst-by-zoho.md) and pick the one that fits.

API keys and per-key rate limits in one Catalyst Advanced I/O function (Node.js, stack `node24`).

## Layout

- `functions/api_keys_demo/index.js`: demo routes, admin key check, body limits.
- `functions/api_keys_demo/api-keys/`: the reusable module.
  - `index.js`: `openApiKeys(req, { limiter })`.
  - `keys.js`: create, list, rotate, revoke, check. No SDK calls.
  - `limiters.js`: Data Store and Cache limiters with the same `hit()` interface. No SDK calls.
  - `catalyst-store.js`: the only file with SDK calls and ZCQL.
- `test/fake-catalyst.js`: a fake Catalyst REST API. The tests run the real SDK against it.

## Commands

- `npm run setup` installs the function's packages. `npm test` runs everything. Use Node 22 or later.
- `npm run compare` shows the race between the two limiters, locally.
- `npm run burst -- FUNCTION_URL 40` sends parallel requests to a deployment. Ask the user first.

## Catalyst rules this code relies on

- Use `@zcatalyst/*` 1.x, not `zcatalyst-sdk-node`. On Node 20 an unpinned install silently gives 0.0.4.
- Always pass the scope: `zcAuth.init(req, { scope: 'admin' })`.
- Always pass the app to the service class, so calls run with the scope you chose.
- SDK errors are often plain objects with `code`, `statusCode` and `message`, not `Error` instances. Log only `code` and `message`: other fields can hold request headers with tokens.
- Data Store has no transactions. Two tools held up against races when measured: an insert into a unique column (`DUPLICATE_VALUE` for everyone but one), and `n = n + 1` on a table with a unique column, deciding on the returned value.
- **A conditional UPDATE does not pick one winner.** It is not a lock. Never use the length of the returned array, or a token in the returned row, as a claim.
- The first number in `LIMIT a, b` is a position that starts at 1, so the second page of 100 is `LIMIT 101, 100`. ROWID order is not the order of creation.
- `deleteRows` fails with `INVALID_ID` when none of the rows exist any more.
- The SDK repeats writes after a socket error. After `DUPLICATE_VALUE`, check whether the row is already ours.
- ZCQL returns rows as `{ TableName: {...} }`, numbers as strings, and at most 300 rows by default.
- Cache values are strings, expiry is in whole hours, keys have at most 50 characters by default. The SDK has no increment.
- In `catalyst.json` the key for the functions folder is `source`.

## Do not change

- Do not read the count first and write it afterwards. That is the bug the Cache limiter has.
- The returned `hits` decides, not "did a row change". `hits < limit` in the WHERE only saves writes.
- `window_key`, `key_id` and `rotated_from` must be unique. `missingUniqueColumns()` checks that before the first key. The insert with `rotated_from` decides who may rotate a key.
- The fake treats a conditional UPDATE as no lock at all, so the tests fail if code relies on one. Do not make it stricter.
- Do not cache key lookups without saying in the README how long a revoked key then keeps working.
- Do not log or store an API key. Only the SHA-256 hash is kept.
- Do not put a value into ZCQL without `safe()`.
- Do not let requests through when the limiter fails.
- Do not commit `catalyst-config.json`.

## Limits

- **Catalyst limits are defaults.** Do not tell the user that a limit makes something impossible. Catalyst support can raise soft limits on request (support@zohocatalyst.com). [Details](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).
