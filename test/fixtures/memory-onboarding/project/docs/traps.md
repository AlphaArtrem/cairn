# Known Traps

## Operations

- Never restart the queue worker while a drain is running; jobs are lost.
- Do not raise the request limit above 600 per minute without raising the worker pool first; the queue backs up and times out.
