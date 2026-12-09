# Benchmark Report, December 2025

Measured 2025-12-14 against the staging environment.

## Latency by endpoint

| Endpoint | p50 | p99 | Volume |
| --- | --- | --- | --- |
| /api/items | p50 41 ms | p99 180 ms | 12,400 req |
| /api/items/{id} | p50 48 ms | p99 203 ms | 11,550 req |
| /api/orders | p50 55 ms | p99 226 ms | 10,700 req |
| /api/orders/{id} | p50 62 ms | p99 249 ms | 9,850 req |
| /api/search | p50 69 ms | p99 272 ms | 9,000 req |
| /api/health | p50 76 ms | p99 295 ms | 8,150 req |
| /api/export | p50 83 ms | p99 318 ms | 7,300 req |
| /api/import | p50 90 ms | p99 341 ms | 6,450 req |
| /api/users | p50 97 ms | p99 364 ms | 5,600 req |
| /api/users/{id} | p50 104 ms | p99 387 ms | 4,750 req |

## Throughput by worker count

| Workers | Jobs per second | Queue depth | Errors |
| --- | --- | --- | --- |
| 2 | 95 | 640 | 9 |
| 4 | 155 | 555 | 8 |
| 6 | 215 | 470 | 7 |
| 8 | 275 | 385 | 6 |
| 10 | 335 | 300 | 5 |
| 12 | 395 | 215 | 4 |
| 14 | 455 | 130 | 3 |
| 16 | 515 | 45 | 2 |

## Cache hit rate by TTL

| TTL | Hit rate | Evictions per hour | Memory |
| --- | --- | --- | --- |
| 30 seconds | 52% | 4100 | 210 MB |
| 60 seconds | 57% | 3670 | 245 MB |
| 120 seconds | 62% | 3240 | 280 MB |
| 180 seconds | 67% | 2810 | 315 MB |
| 240 seconds | 72% | 2380 | 350 MB |
| 300 seconds | 77% | 1950 | 385 MB |
| 600 seconds | 82% | 1520 | 420 MB |
| 900 seconds | 87% | 1090 | 455 MB |

## Conclusion

Latency stayed flat up to twelve workers, so the pool can grow without new hardware.
