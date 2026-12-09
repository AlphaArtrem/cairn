# Operations Runbook

This page describes how the worker is deployed and operated.

## Deploy

Deploys go out from `main` only. Build and ship the bundle:

```sh
npm run build
./scripts/deploy.sh --env production
```

Only the operator runs `./scripts/deploy.sh --env production`; agents prepare the release notes and stop there.

After a deploy, confirm the worker picked up the new build:

```console
$ ./scripts/status.sh --env production
worker: running (build 4812)
```

## Pausing The Worker

1. Create the pause flag with `./scripts/pause.sh --env production`.
2. Wait for the in-flight batch to finish; it can take up to ten minutes.
3. Never kill the worker process while a batch is open, because the half-written batch is not rolled back.

## Backfills

A backfill replays one day of invoices. The operator approves every backfill longer than seven days.

```sh
node scripts/backfill.mjs --from 2026-01-01 --to 2026-01-02 --dry-run
```

Backfills must run with `--dry-run` first and the diff must be reviewed before the real run.

## Contacts

The on-call rotation is listed in the team calendar.
