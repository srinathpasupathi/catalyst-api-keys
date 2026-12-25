# Test results

Measured on 25 December 2026 against a real Catalyst project, with Claude Code driving the tests. They are observations from one morning, not a documented guarantee.

## Setup

| | |
|---|---|
| Catalyst environment | Development, India data centre |
| Function | Advanced I/O, stack `node24`, 256 MB |
| Packages | `@zcatalyst/auth` 1.0.1, `@zcatalyst/datastore` 1.0.0, `@zcatalyst/cache` 1.0.0 |
| Tables | Exactly as in the README, including the three unique columns |
| Data | Made-up keys, function deleted afterwards |

Other tests ran in the same project at the same time, so the number of requests that Catalyst refused by itself is not a clean limit.

## The limiters under parallel load

```bash
API_KEY=cak_... npm run burst -- "$URL" 40
```

Data Store, limit 5, a new key each time. `429 (not from the limiter)` is Catalyst's own answer, given before the function runs.

```text
{ '200': 5, '429': 9, '429 (not from the limiter)': 26 }     stored hits 11
{ '200': 5, '429': 11, '429 (not from the limiter)': 24 }    stored hits 16
{ '200': 5, '429': 9, '429 (not from the limiter)': 26 }     stored hits 13
{ '200': 5, '429': 16, '429 (not from the limiter)': 19 }    stored hits 16
{ '200': 5, '429': 11, '429 (not from the limiter)': 24 }    stored hits 15
```

Four more runs also let in 5. The stored count is higher than the limit because overlapping refused requests are counted too.

| Limiter | Limit | Sent | Let in |
|---|---|---|---|
| Data Store | 1 | 14 at once, 3 runs | 1, 1, 1 |
| Data Store | 10 | 14 at once, twice with the same key, 5 runs | 10 in every run |
| Data Store | 20 | 30 at once, three times with the same key, 2 runs | 20, 20 |
| Cache | 5 | 40 at once, 5 runs | 8, 10, 11, 10, 10 |
| Cache | 5 | 14 at once, three times with the same key, 3 runs | 32, 34, 27 |
| both | 3 | 5, one at a time | 3 |

## How a request is counted

The limiter adds one first and decides on the number that comes back. It does not rely on the `WHERE` of the update, because a conditional UPDATE is not a lock. A rotation is decided by an insert into the unique column `rotated_from`: of 20 overlapping inserts of the same value, one was saved in each of 6 runs, and the others got `DUPLICATE_VALUE`.

## Keys

| Test | Result |
|---|---|
| Create, use, list | 201, 200, 200. The list has no hash in it |
| No key, unknown id, wrong secret | 401, all with the same text |
| Scope missing | 403, not counted |
| 5 parallel requests right after a revoke, 10 tries | all 401 |
| Rotate without grace | the old key got 401 on the next request, the new one kept the count |
| Rotate with 8 seconds of grace | the old key stopped within about 0.1 seconds of `expires_at`, after correcting for the clock of the test machine |
| 10 rotations of one key at once, 5 runs | one 201 and nine 409 each time, one new key each time |
| Rotate a revoked key, rotate twice | 409 |
| Bad JSON, bad name, 20,000 byte body, bad id | 400, 400, 413, 400 |
| Admin routes without a key | 401 on all five |
| `ADMIN_KEY_HASH` missing | 503 on admin routes, with or without a key |
| Old settings after a deploy | last seen after 4.5 seconds, one measurement |
| 3 cleanups at once with 400 old rows, 5 runs | all 200, no old row left |

An allowed request took 103 ms (median of 40, one at a time), and a route that calls nothing in Catalyst took 62 ms. Both include the network between the test machine and Catalyst.

## What Catalyst returned

- `UPDATE` returns the row with the new `hits`.
- `getValue` for a key that does not exist returns `null`.
- `deleteRows` with 100 ids works and returns nothing. If none of the rows exist any more, it fails with `INVALID_ID` and status 404.
- `ORDER BY ROWID` sorts correctly, but ROWID order is not the order of creation.
- The first number in `LIMIT a, b` starts at 1. `LIMIT 0, 5` and `LIMIT 1, 5` give the same rows.

## Not tested live

- Lost connections and the repeated writes of the SDK, and a table without the unique columns. Both are covered by local tests.
- Production, paid plans, other data centres, and sustained load on one key.
