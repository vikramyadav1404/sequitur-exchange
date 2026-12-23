import { afterEach, describe, expect, it, vi } from "vitest";
import { intFlag, parseArgs } from "../../src/cli/args.js";

describe("parseArgs", () => {
  afterEach(() => vi.restoreAllMocks());

  /** Run something that ends the process; returns what it printed. */
  function failure(work: () => unknown): string {
    let printed = "";
    vi.spyOn(process.stderr, "write").mockImplementation((s) => ((printed += String(s)), true));
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    expect(work).toThrow("exit 2");
    return printed;
  }

  it("reads positional arguments, flags with a value, and switches without one", () => {
    const a = parseArgs(["log", "--trace", "--n", "5"], ["n"], ["trace", "quiet"]);
    expect([a.positional, [...a.flags], [...a.switches]]).toEqual([["log"], [["n", "5"]], ["trace"]]);
    expect(intFlag(a, "n")).toBe(5);
    expect(intFlag(a, "other")).toBeUndefined();
    expect(parseArgs(["--n", "5", "--trace"], ["n"], ["trace"]).switches.has("trace")).toBe(true);
  });

  it("reports unknown flags, missing values and numbers that are not positive integers", () => {
    expect(failure(() => parseArgs(["--trace"], ["n"]))).toBe("error: unknown flag --trace\n");
    expect(failure(() => parseArgs(["--n", "--trace"], ["n"], ["trace"]))).toBe("error: --n needs a value\n");
    expect(failure(() => intFlag(parseArgs(["--n", "0"], ["n"]), "n"))).toBe("error: --n must be a positive integer, got 0\n");
  });
});
