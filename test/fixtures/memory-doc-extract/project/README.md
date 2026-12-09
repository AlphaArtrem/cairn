# Ledger Sync

Ledger Sync copies settled invoices from the billing database into the reporting warehouse every
fifteen minutes. This file is the entry point; the operational detail lives under `docs/`.

## Quick Start

Install dependencies and run the checks before opening a pull request:

```sh
npm ci
npm test
```

Start a local worker against the seeded fixture database:

```bash
npm run worker -- --config config/local.json
```

## Rules

- The worker MUST stay idempotent: replaying a batch may never create a second warehouse row.
- Always run `npm run migrate:check` before merging a schema change.
- Never commit files under `config/secrets/`.

## Layout

- `src/` holds the worker and the warehouse client.
- `scripts/` holds one-off maintenance scripts.
- See [the runbook](docs/runbook.md) for deploys.
