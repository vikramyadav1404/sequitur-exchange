// WHAT ALL BENCHMARKS SHARE: how times are collected and shown, and what they were measured on.

import os from "node:os";
import v8 from "node:v8";
import * as hdr from "hdr-histogram-js";

export const ms = (n: number): string => (n >= 10_000 ? `${(n / 1000).toFixed(1)} s` : n >= 10 ? `${n.toFixed(0)} ms` : n >= 0.1 ? `${n.toFixed(2)} ms` : `${(1000 * n).toFixed(2)} us`);
export const mb = (n: number): string => `${(n / 2 ** 20).toFixed(0)} MB`;

export function timed<T>(work: () => T): { result: T; took: number } {
  const t0 = performance.now();
  const result = work();
  return { result, took: performance.now() - t0 };
}

/** Times in milliseconds, kept in nanoseconds. */
export class Latencies {
  private readonly h = hdr.build({ numberOfSignificantValueDigits: 3 });

  measure<T>(work: () => T): T {
    const t0 = process.hrtime.bigint();
    const result = work();
    this.h.recordValue(Math.max(1, Number(process.hrtime.bigint() - t0)));
    return result;
  }
  add(time: number): void {
    this.h.recordValue(Math.max(1, Math.round(time * 1e6)));
  }
  count(): number {
    return this.h.totalCount;
  }
  /** In milliseconds. */
  at(percentile: number): number {
    return this.h.getValueAtPercentile(percentile) / 1e6;
  }
  longest(): number {
    return this.h.maxValue / 1e6;
  }
  toString(): string {
    return `p50 ${ms(this.at(50))}, p95 ${ms(this.at(95))}, p99 ${ms(this.at(99))}, longest ${ms(this.longest())} (${this.count()} times)`;
  }
}

/** The lines that every benchmark prints first. */
export function machine(): string {
  const cpus = os.cpus();
  return [
    `machine:  ${cpus[0]?.model.trim() ?? "unknown processor"} (${cpus.length} logical cores), ${mb(os.totalmem())}`,
    `system:   ${os.type()} ${os.release()} ${os.arch()}`,
    `node:     ${process.version}, heap limit ${mb(v8.getHeapStatistics().heap_size_limit)}`,
  ].join("\n");
}
