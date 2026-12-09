# Measurements And Open Questions

## Batch Timing

| Batch size | p95 duration | Notes |
| --- | --- | --- |
| 1,000 invoices | 42 s | measured on the staging warehouse |
| 10,000 invoices | 6 min 10 s | worker memory peaks at 1.4 GB |

We measured a 30% speedup after switching the warehouse writes to batched inserts.

## Open Questions

- Should corrections older than 90 days be replayed automatically?
- TBD: who owns the reporting tool's refresh schedule.
