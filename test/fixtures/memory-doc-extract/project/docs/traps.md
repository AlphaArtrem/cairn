# Known Traps

These are problems we have actually hit. Each one cost at least an afternoon.

## Time Zones

- Billing timestamps are stored in local time without an offset; the warehouse expects UTC, so convert with `toUtc()` before comparing dates.
- Daylight-saving days produce 23-hour and 25-hour batches; batch sizes on those days are not a sign of data loss.

## Warehouse Client

- The warehouse client retries on timeout, which silently duplicates a write if the first attempt actually committed.
- Do not raise `WAREHOUSE_POOL_SIZE` above 8: the warehouse rejects the extra connections and the worker stalls.

## Tests

The integration tests share one database. Running two test suites at once corrupts the fixtures, so run them serially.
