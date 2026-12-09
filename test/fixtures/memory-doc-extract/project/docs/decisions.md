# Decisions

## 2026-02: Polling Instead Of Change Data Capture

We decided to poll the billing database every fifteen minutes instead of using change data capture,
because the billing team cannot grant replication access. Revisit this if replication becomes
available.

## 2026-03: One Warehouse Table Per Currency

We chose one warehouse table per currency rather than a single table with a currency column, since
the reporting tool cannot filter large tables fast enough.

## Rejected Ideas

- Streaming every invoice through a queue was tried in March and did not work: the queue reordered
  corrections before their originals.
