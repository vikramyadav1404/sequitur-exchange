# Monitoring a server

Is the server alive, can it take orders, and how is it doing?

This guide is for whoever runs a server (`npm run serve`) and wants a program to watch it. The decision and its reasons are D93 in
[DECISIONS.md](../DECISIONS.md). The rules and their tests are N90 to N99 in [SPEC.md](../SPEC.md).

| Address | Who | What the answer says |
|---|---|---|
| `GET /livez` | everybody | 200: the program answers. If it does not, restart it |
| `GET /readyz` | everybody | 200: it can take orders. 503: it can't right now, and `why`. **Do not restart it because of a 503**: send the traders to another machine, or wait |
| `GET /metrics` | with a key | metrics in the text format of Prometheus |
| `GET /api/status` | everybody | where the market is: last event, phase, halted or not |

The first three answer under every host name and address, because a program that watches a server often does not know its name. Behind a proxy they can be
reached from outside like the rest. Close them there if you do not want that.

## Alive or ready

The two questions are different, and mixing them up makes things worse. A machine of a cluster that has no leader is not ready, but nothing is wrong with
it. A restart would not give it a leader, and after a restart it does not count until it has heard from both others (D90).

| | `/livez` | `/readyz` |
|---|---|---|
| The market is open | 200 | 200, even when the market is **halted** or closed for the night: orders get an answer |
| While it starts and reads its log | no answer yet | no answer yet |
| The server is stopping | 200 | 503 |
| The disk has failed | no answer: the program ends by itself, and the next start recovers (D49) | the same |
| Cluster: this machine leads, and has only just begun | 200 | 503 "the leader has just begun", for a moment |
| Cluster: it leads and can't reach any other machine | 200 | 503: it could not confirm anything |
| Cluster: it follows a leader | 200 | 200: it hands orders to the leader |
| Cluster: nobody leads | 200 | 503 on all machines: the operator has to choose a leader ([cluster.md](cluster.md)) |

The longer the log behind the newest snapshot, the longer a start takes. So give it time before the first check counts, for example with a `startupProbe`:

```yaml
startupProbe:   { httpGet: { path: /livez,  port: 8080 }, periodSeconds: 5, failureThreshold: 60 }
livenessProbe:  { httpGet: { path: /livez,  port: 8080 }, periodSeconds: 10, failureThreshold: 6 }
readinessProbe: { httpGet: { path: /readyz, port: 8080 }, periodSeconds: 5 }
```

The program does one thing after the other, so `/livez` also waits while it writes a large snapshot. Six misses in a row mean something else.

## The key for the metrics

The operator's key works, but it can also stop the market. Give a program that only reads a key of its own:

```bash
SEQUITUR_METRICS_KEY="$(node -p "crypto.randomBytes(24).toString('base64url')")" npm run serve
curl -s http://localhost:8080/metrics -H "authorization: Bearer $SEQUITUR_METRICS_KEY"
```

```yaml
scrape_configs:
  - job_name: sequitur
    authorization: { credentials_file: /etc/prometheus/sequitur.key }
    static_configs: [{ targets: ["market-1:8080", "market-2:8080", "market-3:8080"] }]
```

Without the variable, only the operator's key opens the metrics (`x-operator`). No metric is about a single trader, no label contains a name, and nothing shows what
somebody has sent. But together they show how much is traded, so they are not for everybody.

## The metrics

| Name | What it is good for |
|---|---|
| `sequitur_ready` | if it is 0 for longer than a moment, look at `/readyz` for the reason |
| `sequitur_commands_total` | what comes in, by `type`. Counted since the program started, like every `_total` that says so |
| `sequitur_rejections_total` | what the engine refuses, by `reason`. If there are many at once, a trader's program is wrong, or a limit is |
| `sequitur_trades_total`, `sequitur_traded_lots_total` | what is traded |
| `sequitur_order_seconds` | how long a sender waits for the answer. This is what a trader feels |
| `sequitur_fsync_seconds` | how long the disk needs. If orders become slow, look here first: every order waits for it once. If it is long and many orders come, see `--durability group` |
| `sequitur_http_requests_total` | by `route` and `code`. 5xx: something is wrong here. 429: somebody sends too much |
| `sequitur_limits_total` | who was turned away because of which `limit` ([security.md](security.md)) |
| `sequitur_events_total`, `sequitur_log_bytes` | how long the log is. It only grows, so watch the disk |
| `sequitur_snapshot_events` | the difference to `sequitur_events_total` is what the next start has to replay |
| `sequitur_recovery_seconds`, `sequitur_recovery_replayed_events` | how long the last start took, and for how many events |
| `sequitur_orders_resting`, `sequitur_orders_total` | the size of the book, and how many orders there have been |
| `sequitur_refs`, `sequitur_refs_bytes` | the refs that are remembered. They are never forgotten (D80), so this is memory that only grows ([how much](#what-only-grows)) |
| `sequitur_phase`, `sequitur_halted` | 1 for the market's current phase, and 1 if it is halted |
| `sequitur_passwords_total` | passwords that somebody has sent for a name, with `is` "right" or "wrong". Many wrong ones: somebody is guessing ([security.md](security.md#passwords)) |
| `sequitur_disconnect_timers`, `sequitur_disconnect_cancels_total` | how many traders use [cancel on disconnect](halt.md#if-your-connection-is-lost), and how often it has fired. Many at once: the line to them was lost, or this server was too slow |
| `sequitur_traders_online`, `sequitur_traders_disabled`, `sequitur_names_taken` | how many there are. There is room for 1000 names |
| `sequitur_clients_waiting`, `sequitur_connections` | open windows. The limit is 1000 for each |
| `sequitur_cluster_role`, `sequitur_cluster_leader_known`, `sequitur_cluster_term` | what this machine is, and whether there is a leader. The term grows with every election |
| `sequitur_cluster_entries_total`, `sequitur_cluster_confirmed_total` | how much is written down here, and how much of it is confirmed |
| `sequitur_cluster_behind` | only on the leader, for each other `machine`: how many entries it does not have yet |
| `sequitur_cluster_unconfirmed` | only on the leader: commands whose senders are still waiting |
| `sequitur_loop_delay_seconds` | how late the program is with its work, measured since the last request. So only one program should ask |
| `process_start_time_seconds`, `process_cpu_seconds_total`, `process_resident_memory_bytes`, `nodejs_heap_size_used_bytes` | the program itself, under the usual names |

## What only grows

A market forgets nothing that can still matter. So some things grow for as long as it lives, and at some point a computer is too small for it.

| What | How much | Why it is kept |
|---|---|---|
| the refs, in memory (`sequitur_refs_bytes`) | 16 to 32 bytes for each command with a ref, outside the heap: 12 bytes for a place in a table that is between three eighths and three quarters full (D80) | the same command must count once, however late a copy of it arrives (D59). Nobody knows how late that can be, so no ref is ever forgotten |
| the numbers of the orders, in memory and in every snapshot | a few bytes for each order | no number is ever used twice (D8), and the log names orders by it |
| the log, on the disk (`sequitur_log_bytes`) | all of it | it is the market |
| the time of a start | one pass through the whole log | that is how damage and changes in old events are found (D63, D97) |

**How long is that enough?** Multiply the commands of a busy day by 32 bytes: that is the additional memory the refs need after each such day. Commands that the
engine refuses are in the log too, so their refs count as well. Compare the result with the memory that the computer has left, and set an alert long
before it runs out.

**If there is not enough memory**, the process ends. No confirmed command is lost, because all of them are on the disk. But the next start needs just as much, so
it ends in the same way. Then there are two options:

- a computer with more memory, and the same folder;
- a new market: stop the server, keep the old folder, and start with another `--dir`. The new market begins with nothing: no orders, no positions, and no names or
  passwords. There is no program that carries positions over.

There is deliberately no limit that throws old refs away by itself. From then on an old copy of an order would be a second order, and nobody would see it.

## Example alerts

How much is too much depends on the disk and on how the market is used, so look at your own numbers for a while first.

```yaml
- alert: NotReady                # nobody can trade on this machine
  expr: sequitur_ready == 0 or up{job="sequitur"} == 0
  for: 1m
- alert: TwoLeadersOrNone        # sum over the three machines. A former leader that is cut off can still call itself one for a while: it confirms nothing
  expr: sum(sequitur_cluster_role{role="leader"}) != 1
  for: 1m
- alert: OnlyOneOtherMachine     # if one more is lost, nothing is confirmed any more
  expr: sequitur_cluster_behind > 10000
  for: 5m
- alert: SlowDisk
  expr: histogram_quantile(0.99, rate(sequitur_fsync_seconds_bucket[5m])) > 0.05
  for: 10m
- alert: LongNextStart           # no snapshot for a long time
  expr: sequitur_events_total - sequitur_snapshot_events > 1e6
- alert: RefsNeedMuchMemory      # half of a computer with 4 GB; see "What only grows"
  expr: sequitur_refs_bytes > 2e9
- alert: NamesAreRunningOut
  expr: sequitur_names_taken > 900
```

The metrics are kept in memory only. After a restart the counters begin at 0, which Prometheus knows how to handle. The log is the record of what has happened, and
these metrics are not.
