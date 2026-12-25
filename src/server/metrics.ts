// NUMBERS FOR A PROGRAM THAT WATCHES THE SERVER (D93), in the text format that Prometheus reads (version 0.0.4):
//   # HELP sequitur_trades_total Trades since the program started.
//   # TYPE sequitur_trades_total counter
//   sequitur_trades_total 17
// This file knows the format, and src/server/watch.ts what is counted. A label is only ever one of a few values that are known before: a name or a
// number that comes from outside would make a new line each time, and whoever sends requests could fill the memory with them.

export type Labels = Readonly<Record<string, string>>;
export type Sample = { readonly labels: Labels; readonly value: number };

export interface Counter {
  add(labels?: Labels, by?: number): void;
}
export interface Histogram {
  observe(value: number): void;
}
type Metric = { readonly name: string; readonly help: string; readonly type: "counter" | "gauge" | "histogram"; lines(): string[] };

export class Metrics {
  private readonly all: Metric[] = [];

  /** Something that only grows. Without labels it is there from the start, as 0. */
  counter(name: string, help: string, start: readonly Labels[] = [{}]): Counter {
    const values = new Map(start.map((labels) => [text(labels), 0]));
    this.add({ name, help, type: "counter", lines: () => [...values].map(([labels, n]) => `${name}${labels} ${show(n)}`) });
    return { add: (labels = {}, by = 1) => void values.set(text(labels), (values.get(text(labels)) ?? 0) + by) };
  }

  /** Something that is looked up when somebody asks: one number, or one for each of some labels. */
  gauge(name: string, help: string, read: () => number | readonly Sample[], type: "gauge" | "counter" = "gauge"): void {
    const samples = (): readonly Sample[] => {
      const r = read();
      return typeof r === "number" ? [{ labels: {}, value: r }] : r;
    };
    this.add({ name, help, type, lines: () => samples().map(({ labels, value }) => `${name}${text(labels)} ${show(value)}`) });
  }

  /** How often a value was at most as large as each of `bounds`, which go up. */
  histogram(name: string, help: string, bounds: readonly number[]): Histogram {
    const counts = bounds.map(() => 0); // how many are in this place and in none before it
    let [count, sum] = [0, 0];
    const lines = (): string[] => {
      let upTo = 0;
      const buckets = bounds.map((le, i) => `${name}_bucket${text({ le: show(le) })} ${(upTo += counts[i] as number)}`);
      return [...buckets, `${name}_bucket${text({ le: "+Inf" })} ${count}`, `${name}_sum ${show(sum)}`, `${name}_count ${count}`];
    };
    this.add({ name, help, type: "histogram", lines });
    return {
      observe: (value) => {
        const i = bounds.findIndex((le) => value <= le);
        if (i >= 0) counts[i] = (counts[i] as number) + 1;
        count++;
        sum += value;
      },
    };
  }

  text(): string {
    return this.all.map((m) => [`# HELP ${m.name} ${m.help.replaceAll("\\", "\\\\").replaceAll("\n", "\\n")}`, `# TYPE ${m.name} ${m.type}`, ...m.lines()].join("\n") + "\n").join("");
  }

  private add(m: Metric): void {
    if (!/^[a-z][a-z0-9_]*$/.test(m.name) || this.all.some((other) => other.name === m.name)) throw new Error(`a second metric with the name ${m.name}, or no good name`);
    this.all.push(m);
  }
}

/** `{a="1",b="2"}`, or nothing. */
function text(labels: Labels): string {
  const all = Object.entries(labels).map(([name, value]) => `${name}="${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`);
  return all.length === 0 ? "" : `{${all.join(",")}}`;
}
const show = (n: number): string => (n === Infinity ? "+Inf" : n === -Infinity ? "-Inf" : String(n)); // NaN is "NaN" there, too
