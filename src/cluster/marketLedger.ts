// THE MARKET OF ONE MACHINE, FOR THE PROTOCOL (D83): what is committed goes into the log, the engine, the refs and the names of a `Market`.

import { parseEventLine } from "../log/eventLog.js";
import type { Clock } from "../sequencer/sequencer.js";
import { Market, type MarketOptions } from "../server/market.js";
import { KEY_NAME, replaceNames } from "../server/names.js";
import { joinPath, type FileSystem } from "../storage/fs.js";
import type { Check, Ledger } from "./member.js";

export type MarketLedgerOptions = {
  readonly fs: FileSystem;
  readonly dir: string;
  readonly clock: Clock;
  readonly makeKey: () => string;
  readonly snapshotEvery?: number;
  readonly random?: (below: number) => number;
  readonly onEvent?: MarketOptions["onEvent"];
};

export class MarketLedger implements Ledger {
  private constructor(
    private readonly o: MarketLedgerOptions,
    readonly market: Market,
  ) {}

  /** Every event is on the disk before the engine sees it, on every machine (D39). */
  static open(o: MarketLedgerOptions): MarketLedger {
    return new MarketLedger(o, Market.open({ ...o, durability: { kind: "per-event" }, inCluster: true }));
  }

  last(): number {
    return this.market.last();
  }
  line(seq: number): string {
    return this.market.lineOf(seq);
  }
  lines(first: number, n: number): string[] {
    return n === 0 ? [] : this.market.linesOf(first, n);
  }
  apply(line: string): void {
    const event = parseEventLine(line);
    if (!event.ok) throw new Error(`a committed event can't be read: ${event.error}`);
    this.market.apply(event.value);
  }
  applyAll(lines: readonly string[]): void {
    this.market.applyAll(lines.map((line) => {
      const event = parseEventLine(line);
      if (!event.ok) throw new Error(`a committed event can't be read: ${event.error}`);
      return event.value;
    }));
  }
  note(line: string): void {
    this.market.acceptName(line);
  }
  notes(): string {
    return this.o.fs.read(joinPath(this.o.dir, KEY_NAME)) ?? "";
  }
  takeNotes(text: string): void {
    replaceNames(this.o.fs, this.o.dir, text);
    this.market.readNames();
  }
  check(): Check | undefined {
    return this.market.newestCheck();
  }
  checkAt(seq: number): Check | undefined {
    return this.market.checkAt(seq);
  }
}
