// WHAT IS MEASURED (D93), for `GET /metrics`. docs/monitoring.md says what each number is good for. Nothing here changes anything, and nothing says who a
// trader is, what he has or what he sends: whoever watches a server needs to know if it works, and not what somebody does with it.

import { monitorEventLoopDelay } from "node:perf_hooks";
import { PHASE_NAMES, RejectReason, type Output, type SequencedEvent } from "../domain/types.js";
import type { FileSystem } from "../storage/fs.js";
import type { ClusterFigures } from "./protocol.js";
import type { Market } from "./market.js";
import { Metrics, type Labels, type Sample } from "./metrics.js";

/** In seconds. An fsync takes a tenth of a millisecond on a good disk, and tens of them on a bad one. */
const FSYNC_BOUNDS = [0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5];
/** In a cluster an order waits for the disk of another machine as well, and up to ten seconds if that does not answer. */
const ORDER_BOUNDS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const COMMANDS = ["NewLimit", "NewMarket", "NewIOC", "NewFOK", "Cancel", "Amend", "CancelAll", "ConfigSet", "PhaseChange", "Halt", "Resume", "OperatorCancel", "Disable", "Enable"] as const satisfies readonly SequencedEvent["command"]["type"][];
const ROLES: readonly ClusterFigures["role"][] = ["leader", "follower", "unsure", "joining", "quarantined"];
const RESOLUTION_MS = 20;

/** One sample for each of `values`: 1 for the one that is true now, and 0 for the others. */
const oneOf = (label: string, values: readonly string[], now: string): Sample[] => values.map((value) => ({ labels: { [label]: value }, value: value === now ? 1 : 0 }));

export type Opened = {
  readonly market: Market;
  /** How long it took to open the market, in seconds. */
  readonly recoverySeconds: number;
  /** One machine of three (D83). */
  readonly cluster?: () => ClusterFigures;
  /** Can this server take orders now? */
  readonly isReady: () => boolean;
};

export class Watch {
  private readonly metrics = new Metrics();
  private readonly commands = this.metrics.counter("sequitur_commands_total", "Commands that this program has written to the log since it started, by type.", COMMANDS.map((type) => ({ type })));
  private readonly rejections = this.metrics.counter("sequitur_rejections_total", "Orders, amends and cancels that the engine has refused since the program started, by reason.", Object.values(RejectReason).map((reason) => ({ reason })));
  private readonly trades = this.metrics.counter("sequitur_trades_total", "Trades since the program started.");
  private readonly lots = this.metrics.counter("sequitur_traded_lots_total", "Lots traded since the program started.");
  private readonly requests = this.metrics.counter("sequitur_http_requests_total", "Requests that were answered, by address and status.", []);
  private readonly orders = this.metrics.histogram("sequitur_order_seconds", "Time from a command's request to its answer, when it is confirmed or refused.", ORDER_BOUNDS);
  private readonly limits = this.metrics.counter("sequitur_limits_total", "Requests and connections that were turned away because of a limit.", []);
  private readonly fsyncs = this.metrics.histogram("sequitur_fsync_seconds", "Time that the disk needs to make something durable.", FSYNC_BOUNDS);
  private readonly gone = this.metrics.counter("sequitur_disconnect_cancels_total", "How often all orders of a trader were cancelled because nothing was heard from him, since the program started.");
  private readonly passwords = this.metrics.counter("sequitur_passwords_total", "Passwords that somebody has sent for a name, right or wrong.", [{ is: "right" }, { is: "wrong" }]);
  private readonly delay = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  private connections = 0;

  constructor(private readonly startedAt = Date.now()) {
    this.delay.enable();
  }

  /** The same file system, but every fsync is measured. */
  measured(fs: FileSystem): FileSystem {
    const timed = <T>(work: () => T): T => {
      const begun = performance.now();
      try {
        return work();
      } finally {
        this.fsyncs.observe((performance.now() - begun) / 1_000);
      }
    };
    return { ...fs, fsync: (path) => timed(() => fs.fsync(path)), fsyncDir: (dir) => timed(() => fs.fsyncDir(dir)) };
  }

  /** An event of this market is in the log and applied. Not for the ones that recovery goes through. */
  event({ command }: SequencedEvent, outputs: readonly Output[]): void {
    this.commands.add({ type: command.type });
    for (const o of outputs) {
      if (o.type === "Fill") {
        this.trades.add();
        this.lots.add({}, o.qty);
      } else if (o.type === "Rejected" || o.type === "CancelAllRejected") this.rejections.add({ reason: o.reason });
    }
  }

  /** `route` is one of the addresses that the server knows, or "other". */
  answered(route: string, status: number, ms: number): void {
    this.requests.add({ route, code: String(status) });
    if (route === "POST /api/orders") this.orders.observe(ms / 1_000);
  }
  limited(limit: string): void {
    this.limits.add({ limit });
  }
  password(isRight: boolean): void {
    this.passwords.add({ is: isRight ? "right" : "wrong" });
  }
  cancelledForAbsence(): void {
    this.gone.add();
  }
  connected(by: 1 | -1): void {
    this.connections += by;
  }

  /** From here on everything about the market can be looked up. */
  opened({ market, recoverySeconds, cluster, isReady }: Opened): void {
    const g = (name: string, help: string, read: () => number | readonly Sample[], type?: "counter") => this.metrics.gauge(`sequitur_${name}`, help, read, type);
    const recovered = market.recovered().replayed;
    g("ready", "1 if this server can take orders now, as /readyz says.", () => (isReady() ? 1 : 0));
    g("events_total", "Events in the log.", () => market.last(), "counter");
    g("log_bytes", "Size of the log.", () => market.figures().logBytes);
    g("snapshot_events", "So many events are in the newest snapshot. The next start replays the others.", () => market.figures().inSnapshot);
    g("recovery_seconds", "Time that it took to open the market at the start.", () => recoverySeconds);
    g("recovery_replayed_events", "Events that were replayed at the start.", () => recovered);
    g("orders_resting", "Orders in the book.", () => market.figures().resting);
    g("orders_total", "Orders that were ever accepted.", () => market.figures().orders, "counter");
    g("refs", "Refs of commands that are remembered.", () => market.refs().refs);
    g("refs_bytes", "Memory for them.", () => market.refs().bytes);
    g("phase", "1 for the phase of the market, 0 for the others.", () => oneOf("phase", PHASE_NAMES, market.phase()));
    g("halted", "1 if the market is halted.", () => (market.haltedAt() > 0 ? 1 : 0));
    g("traders_online", "Traders who are connected.", () => market.online());
    g("traders_disabled", "Traders whom the operator has disabled.", () => market.figures().disabled);
    g("disconnect_timers", "Traders who want their orders cancelled when nothing is heard from them.", () => market.timers().size);
    g("names_taken", "Names that are taken. There is room for a limited number of them.", () => market.figures().names);
    g("clients_waiting", "Requests that wait for the next event.", () => market.waiting());
    g("connections", "Open connections.", () => this.connections);
    if (cluster !== undefined) {
      g("cluster_role", "1 for what this machine is in the cluster, 0 for the others.", () => oneOf("role", ROLES, cluster().role));
      g("cluster_leader_known", "1 if this machine leads or knows who does.", () => (cluster().leader === undefined ? 0 : 1));
      g("cluster_term", "The term. It grows with every election.", () => cluster().term);
      g("cluster_entries_total", "Entries that this machine has written down.", () => cluster().entries, "counter");
      g("cluster_confirmed_total", "Entries that it knows to be confirmed.", () => cluster().confirmed, "counter");
      g("cluster_behind", "Only on the leader: so many entries does this other machine not have yet.", () => cluster().behind.map(({ machine, entries }) => ({ labels: { machine: String(machine) }, value: entries })));
      g("cluster_unconfirmed", "Only on the leader: commands that wait for their confirmation.", () => cluster().waiting);
    }
    const p = (name: string, help: string, read: () => number | readonly Sample[], type?: "counter") => this.metrics.gauge(name, help, read, type);
    p("process_start_time_seconds", "When the program was started, in seconds since 1970.", () => this.startedAt / 1_000);
    p("process_cpu_seconds_total", "Time of the processor that it has used.", () => ((c) => (c.user + c.system) / 1e6)(process.cpuUsage()), "counter");
    p("process_resident_memory_bytes", "Memory that it has.", () => process.memoryUsage.rss());
    p("nodejs_heap_size_used_bytes", "Memory for objects.", () => process.memoryUsage().heapUsed);
    p("sequitur_loop_delay_seconds", "How late the program was with what it had to do, since somebody asked for this the last time.", () => this.lateness());
  }

  text(): string {
    return this.metrics.text();
  }

  /** The clock of Node measures how long a pause of RESOLUTION_MS takes. */
  private lateness(): Sample[] {
    const late = (ns: number): number => (this.delay.count === 0 ? 0 : Math.max(0, ns / 1e9 - RESOLUTION_MS / 1e3));
    const at = (quantile: string, ns: number): { labels: Labels; value: number } => ({ labels: { quantile }, value: late(ns) });
    const samples = [at("0.5", this.delay.percentile(50)), at("0.99", this.delay.percentile(99)), at("1", this.delay.max)];
    this.delay.reset();
    return samples;
  }
}
