// How the server may be reached (D77): what is missing or makes no sense stops the start.

import { describe, expect, it } from "vitest";
import { serveConfig, warnings, type Given } from "../../src/server/config.js";

const nothing: Given = { port: undefined, host: undefined, name: undefined, lan: false, behindProxy: false, publicLog: false, publicData: false, accounts: undefined, operatorKey: undefined, metricsKey: undefined, ownNames: ["192.168.1.5", "Laptop", "Laptop.local"], openFiles: 4096 };
const config = (more: Partial<Given>) => {
  const r = serveConfig({ ...nothing, ...more });
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
const error = (more: Partial<Given>) => {
  const r = serveConfig({ ...nothing, ...more });
  return r.ok ? "none" : (r.error.split("\n")[0] as string);
};

describe("the settings of a server", () => {
  it("without arguments only this computer can reach it, under its three names", () => {
    const c = config({});
    expect(c).toEqual({ port: 8080, host: "127.0.0.1", reachable: false, names: new Set(["localhost", "127.0.0.1", "[::1]"]), behindProxy: false, openLog: false, publicData: false, newNames: "open", needsRef: false, operatorKey: undefined, metricsKey: undefined, connections: 1000 });
    expect(warnings(c)).toEqual([]);
    for (const host of ["localhost", "127.0.0.1", "127.9.9.9", "127.10.20.30", "::1"]) expect(config({ host }).reachable, host).toBe(false);
  });

  it("for others it needs a name, or the switch for the own network", () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.5", "127.0.0.1.example.com", "1270.0.0.1", "10.127.0.0.1"]) expect(error({ host }), host).toContain("others can reach this server, so it has to know under which name");
    const lan = config({ lan: true });
    expect([lan.host, lan.reachable, lan.needsRef, [...lan.names].slice(3)]).toEqual(["0.0.0.0", true, true, ["192.168.1.5", "laptop", "laptop.local"]]);
    const named = config({ host: "0.0.0.0", name: "Market.Example.com, b.example" });
    expect([named.reachable, [...named.names].slice(3), named.names.has("laptop")]).toEqual([true, ["market.example.com", "b.example"], false]);
    expect(config({ name: "[2001:db8::1]" }).names.has("[2001:db8::1]")).toBe(true);
    expect(config({ name: "x.trycloudflare.com" }).reachable).toBe(true); // a tunnel reaches a server that listens on this computer only
  });

  it("names are host names and nothing else", () => {
    for (const name of ["https://a.example", "a.example:80", "a.example/", "*.example.com", "*", "a b", "-a", "a..b", "x[::1]", "[::1]:80", "[a", "[]", "[xyz]"]) expect(error({ name }), name).toContain("--name takes host names");
    expect(error({ behindProxy: true })).toContain("--proxy needs --name");
    expect(error({ host: "0.0.0.0", name: " , " })).toContain("others can reach");
  });

  it("who gets a new name is one of three words; passwords for everybody need TLS as soon as others can reach the server (D95)", () => {
    for (const accounts of ["open", "password", "operator"]) expect([config({ accounts }).newNames, config({ accounts, name: "a.example", behindProxy: true }).newNames]).toEqual([accounts, accounts]);
    for (const accounts of ["", "Password", "yes", "open,password", "constructor"]) expect(error({ accounts }), accounts).toContain("--accounts takes one of open, password, operator");
    for (const more of [{ lan: true }, { name: "a.example" }]) {
      expect(error({ accounts: "password", ...more })).toContain("--accounts password needs TLS");
      expect([config({ accounts: "open", ...more }).newNames, config({ accounts: "operator", ...more }).newNames]).toEqual(["open", "operator"]);
    }
  });

  it("a port is a number from 1 to 65535, wherever it comes from", () => {
    expect([config({ port: "1" }).port, config({ port: "65535" }).port]).toEqual([1, 65535]);
    for (const port of ["", " ", "0", "65536", "80a", "-1", "8080.5", "NaN", "\\\\.\\pipe\\x"]) expect(error({ port }), port).toContain("the port must be a number");
  });

  it("an operator's key that could be guessed is refused, and never repeated in the message", () => {
    for (const operatorKey of ["", "secret", "a".repeat(31), `${"a".repeat(40)} b`, "a".repeat(201)]) {
      expect(error({ operatorKey })).toContain("SEQUITUR_OPERATOR_KEY must have");
      if (operatorKey !== "") expect(error({ operatorKey })).not.toContain(operatorKey);
    }
    expect(config({ operatorKey: "k".repeat(32) }).operatorKey).toBe("k".repeat(32));
  });

  it("the key for the metrics has to be as good, and another one than the operator's: whoever only watches must not be able to stop the market (D93)", () => {
    for (const metricsKey of ["", "secret", "a".repeat(31)]) expect(error({ metricsKey })).toContain("SEQUITUR_METRICS_KEY must have");
    expect(error({ metricsKey: "k".repeat(32), operatorKey: "k".repeat(32) })).toContain("two different keys");
    expect(config({ metricsKey: "m".repeat(32), operatorKey: "k".repeat(32) })).toMatchObject({ metricsKey: "m".repeat(32), operatorKey: "k".repeat(32) });
    expect(config({ metricsKey: "m".repeat(32) }).metricsKey).toBe("m".repeat(32));
  });

  it("connections leave files for the market itself, whatever the system allows", () => {
    expect([undefined, 1_000_000, 1064, 1024, 256, 80].map((openFiles) => config({ openFiles }).connections)).toEqual([1000, 1000, 1000, 960, 192, 16]);
    expect(error({ openFiles: 79 })).toContain("may only open 79 files");
  });

  it("says what is dangerous about a server that others can reach", () => {
    expect(warnings(config({ lan: true }))).toEqual([expect.stringContaining("plain HTTP")]);
    expect(warnings(config({ name: "a.example", behindProxy: true }))).toEqual([]);
    expect(warnings(config({ name: "a.example", behindProxy: true, publicLog: true }))).toEqual([expect.stringContaining("everybody can read the log")]);
  });
});
