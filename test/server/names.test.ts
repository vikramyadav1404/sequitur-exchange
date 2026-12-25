// Who somebody is (D75): how long a token is good, what makes it worthless, and what a restart or a power cut does to it.

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { HOUSE, UNUSED_NAME_MS, type Market } from "../../src/server/market.js";
import { KEY_NAME, Names, OLD_TOKENS_MS, RETURN_MS, TOKEN_MS } from "../../src/server/names.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import type { ParticipantId } from "../../src/domain/types.js";
import { buy, DIR, inLog, join, ManualClock, nameBy, openMarket } from "../support/server.js";

const ASHA = "Asha" as ParticipantId;
const why = (a: { ok: boolean }) => ("why" in a ? a.why : "ok");
const keyFile = (fs: MemoryFileSystem) => fs.read(`${DIR}/${KEY_NAME}`) as string;
/** A token as the versions before D75 made them. */
const oldToken = (name: string, key = "key") => `${Buffer.from(name).toString("base64url")}.${createHmac("sha256", key).update(name).digest("base64url")}`;

describe("a token", () => {
  it("lives as long as the documents say", () => {
    expect([TOKEN_MS / 60_000, RETURN_MS / 86_400_000, OLD_TOKENS_MS / 86_400_000, UNUSED_NAME_MS / 60_000]).toEqual([60, 30, 30, 60]);
  });

  it("is good for requests for an hour, and then for 30 days for one thing: to get a new one", () => {
    const clock = new ManualClock();
    const m = openMarket(undefined, clock);
    const { token } = join(m, "Asha");
    clock.ms += TOKEN_MS - 1;
    expect(nameBy(m, token)).toBe("Asha");
    clock.ms += 1;
    expect(nameBy(m, token)).toBeUndefined();
    const again = m.join("Asha", token);
    expect(again.ok && nameBy(m, again.value.token)).toBe("Asha");
    clock.ms += RETURN_MS - TOKEN_MS;
    expect([why(m.join("Asha", token)), m.isBack("Asha", token)]).toEqual(["ok", false]); // nobody has used the name since: it is taken anew
    expect(nameBy(m, token)).toBeUndefined();
  });

  it("can't come from the future, except for a clock that was set back a little", () => {
    const clock = new ManualClock(10 ** 12);
    const m = openMarket(undefined, clock);
    const { token } = join(m, "Asha");
    clock.ms -= 60_000;
    expect(nameBy(m, token)).toBe("Asha");
    clock.ms -= 3_600_000;
    expect(nameBy(m, token)).toBeUndefined();
  });

  it("no part of it can be changed, and nothing else that this server signs can be used as one", () => {
    const names = new Names("key", { now: () => 5_000 });
    const token = names.token(ASHA);
    const [name, id, claim, made, proof] = token.split(".") as [string, string, string, string, string];
    const ravi = Buffer.from("Ravi").toString("base64url");
    const later = (9_999_999_999).toString(36);
    for (const bad of [`${ravi}.${id}.${claim}.${made}.${proof}`, `${name}.T-00000000.${claim}.${made}.${proof}`, `${name}.${id}.1.${made}.${proof}`, `${name}.${id}.${claim}.${later}.${proof}`, `${name}.${claim}.${made}.${proof}`, `${name}.${id}.${claim}.${proof}`, `${name}.${proof}`, `${token}.`, `${token}=`, `.${token}`, ` ${token}`, token.toLowerCase(), "", "....", "a".repeat(5_000)]) {
      expect(names.owner(bad), bad).toBeUndefined();
    }
    expect(names.owner(token)).toBe(id);
    // The proof of an old token is an HMAC of any name that somebody chose. It must not be the proof of a new token.
    const text = token.slice(0, token.lastIndexOf("."));
    expect(names.owner(`${text}.${createHmac("sha256", "key").update(text).digest("base64url")}`)).toBeUndefined();
  });

  it("is never good for the traders of the house or of old logs, even with the right key", () => {
    const fs = new MemoryFileSystem();
    openMarket(fs);
    const names = new Names("key", { now: () => 1_000_000 });
    const m = openMarket(fs);
    for (const name of [HOUSE.maker, HOUSE.taker, "legacy" as ParticipantId]) {
      for (const token of [names.token(name), oldToken(name)]) expect([nameBy(m, token), m.isBack(name, token), why(m.join(name, token))], name).toEqual([undefined, false, "taken"]);
      expect(why(m.revoke(name))).toBe("bad request");
    }
  });
});

describe("a name", () => {
  const restart = (fs: MemoryFileSystem, clock?: ManualClock) => (fs.crash(() => 0), openMarket(fs, clock));

  it("that somebody has used is his, also after a restart: a stranger can't take it, and his old tokens are still good (B31)", () => {
    const fs = new MemoryFileSystem();
    const { token } = join(openMarket(fs), "Asha");
    const m = restart(fs);
    expect(nameBy(m, token)).toBe("Asha"); // she is back before anybody has asked for the name
    expect(why(m.join("Asha", undefined))).toBe("taken");
    expect(m.submit(inLog(m, "Asha"), buy(90, 1)).ok).toBe(true);
    const later = restart(fs);
    expect([why(later.join("asha", undefined)), nameBy(later, token)]).toEqual(["taken", "Asha"]);
  });

  it("without a command in the log it is free after a restart; whoever takes it then has it alone (B31)", () => {
    const fs = new MemoryFileSystem();
    const first = join(openMarket(fs), "Asha").token;
    const m = restart(fs);
    const second = join(m, "Asha").token;
    expect(second).not.toBe(first);
    expect([nameBy(m, first), m.isBack("Asha", first), nameBy(m, second)]).toEqual([undefined, false, "Asha"]);
    m.submit(inLog(m, "Asha"), buy(90, 1));
    const later = restart(fs);
    expect([nameBy(later, first), nameBy(later, second)]).toEqual([undefined, "Asha"]);
  });

  it("that is not used for an hour, and never was in a command, can be taken by somebody else", () => {
    const clock = new ManualClock();
    const m = openMarket(undefined, clock);
    const asha = join(m, "Asha").token;
    const ravi = join(m, "Ravi").token;
    m.submit(inLog(m, "Ravi"), buy(90, 1));
    clock.ms += UNUSED_NAME_MS - 1;
    expect(why(m.join("ASHA", undefined))).toBe("taken");
    clock.ms += 1;
    const other = m.join("Asha", undefined); // somebody else is faster than Asha
    expect([other.ok, m.isBack("Asha", asha), why(m.join("Asha", asha))]).toEqual([true, false, "taken"]);
    expect([why(m.join("Ravi", undefined)), m.isBack("Ravi", ravi)]).toEqual(["taken", true]);
  });

  it("names that nobody uses can't keep others out for ever (B32)", () => {
    const clock = new ManualClock();
    const m = openMarket(undefined, clock);
    let n = 0;
    while (m.join(`T${n}`, undefined).ok) n++;
    expect(why(m.join("Asha", undefined))).toBe("full");
    clock.ms += UNUSED_NAME_MS;
    const { who, token } = join(m, "Asha");
    m.submit(who, buy(90, 1));
    expect([nameBy(m, token), why(m.join("T0", undefined))]).toEqual(["Asha", "ok"]);
  });

  it("can be cleared of all tokens that are around, by its owner or by the operator, and that lasts", () => {
    const fs = new MemoryFileSystem();
    const m = openMarket(fs);
    const stolen = join(m, "Asha").token;
    m.submit(inLog(m, "Asha"), buy(90, 1));
    const r = m.revoke(ASHA);
    const token = r.ok ? r.value.token : "";
    expect([nameBy(m, stolen), m.isBack("Asha", stolen), nameBy(m, token)]).toEqual([undefined, false, "Asha"]);
    const later = restart(fs);
    expect([nameBy(later, stolen), nameBy(later, token), why(later.join("Asha", stolen))]).toEqual([undefined, "Asha", "taken"]);
    expect(why(later.revoke("Nobody" as ParticipantId))).toBe("bad request");
    // The operator writes it in another way: it is still the trader whose orders are in the book.
    const given = later.revoke("ASHA" as ParticipantId);
    expect(given.ok && [given.value.name, nameBy(later, given.value.token)]).toEqual(["Asha", "Asha"]);
    for (const name of [HOUSE.maker.toUpperCase(), "LEGACY"]) expect(why(later.revoke(name as ParticipantId))).toBe("bad request");
  });
});

describe("the key file", () => {
  /** A market of an older version: its key file has only the key. */
  function older(clock: ManualClock): MemoryFileSystem {
    const fs = new MemoryFileSystem();
    openMarket(fs, clock).submit(ASHA, buy(90, 1));
    fs.create(`${DIR}/${KEY_NAME}`);
    fs.append(`${DIR}/${KEY_NAME}`, "key");
    return fs;
  }

  it("tokens of older versions are good for 30 days after the first start of this one, however often it starts", () => {
    const clock = new ManualClock();
    const fs = older(clock);
    const token = oldToken("Asha");
    expect(nameBy(openMarket(fs, clock), token)).toBe("Asha");
    clock.ms += OLD_TOKENS_MS - 1;
    const m = openMarket(fs, clock);
    const r = m.join("Asha", token);
    expect([nameBy(m, token), r.ok && nameBy(m, r.value.token)]).toEqual(["Asha", "Asha"]);
    clock.ms += 1;
    expect([nameBy(m, token), nameBy(openMarket(fs, clock), token), r.ok && m.isBack("Asha", r.value.token)]).toEqual([undefined, undefined, true]);
    expect(why(m.join("Asha", token))).toBe("taken");
  });

  it("a claim that is in the file is replaced there when the name changes hands", () => {
    const clock = new ManualClock();
    const fs = new MemoryFileSystem();
    const m = openMarket(fs, clock);
    join(m, "Asha");
    const r = m.revoke(ASHA); // now her claim is in the file, although she has never sent a command
    const first = r.ok ? r.value.token : "";
    const again = openMarket(fs, clock);
    expect(nameBy(again, first)).toBe("Asha");
    for (const market of [again, openMarket(fs, clock)]) {
      clock.ms += UNUSED_NAME_MS;
      const token = join(market, "Asha").token; // nobody has used the name for an hour
      const later = openMarket(fs, clock);
      expect([later.isBack("Asha", first), later.isBack("Asha", token)]).toEqual([false, true]);
    }
  });

  it("lines that are no claims are passed over", () => {
    const fs = new MemoryFileSystem();
    const m = openMarket(fs);
    const { token } = join(m, "Asha");
    m.submit(inLog(m, "Asha"), buy(90, 1));
    fs.append(`${DIR}/${KEY_NAME}`, '\n{"name":"Asha"}\n{"claim":5}\nnull\n{"name":7,"claim":5}\n{"name":"Asha","claim":"5"}\n{"name":"As');
    expect(nameBy(openMarket(fs), token)).toBe("Asha");
  });

  it("a new market takes no tokens of the old kind at all", () => {
    const fs = new MemoryFileSystem();
    const m = openMarket(fs);
    join(m, "Asha");
    m.submit(inLog(m, "Asha"), buy(90, 1));
    m.submit(HOUSE.maker, buy(80, 1)); // its orders have no claim, but they are not from an older version either
    for (const market of [m, openMarket(fs)] as Market[]) for (const name of ["Asha", "Ravi"]) expect(nameBy(market, oldToken(name))).toBeUndefined();
    expect(keyFile(fs)).not.toContain("oldTokensUntil");
  });

  it("a power cut at any moment of a first command leaves a name with one owner", () => {
    class Cut extends MemoryFileSystem {
      left = Infinity;
      override append(path: string, data: string, at?: number): void {
        if (this.left-- <= 0) throw new Error("power cut");
        super.append(path, data, at);
      }
      override fsync(path: string): void {
        if (this.left-- <= 0) throw new Error("power cut");
        super.fsync(path);
      }
    }
    for (let steps = 0; steps <= 4; steps++) {
      for (const torn of [0, 7, Infinity]) {
        const fs = new Cut();
        const m = openMarket(fs);
        const first = join(m, "Asha").token;
        fs.left = steps;
        if (steps < 4) expect(() => m.submit(inLog(m, "Asha"), buy(90, 1))).toThrow("power cut");
        else m.submit(inLog(m, "Asha"), buy(90, 1));
        fs.left = Infinity;
        fs.crash((_, unsynced) => Math.min(torn, unsynced));
        const after = openMarket(fs);
        const second = after.join("Asha", undefined);
        const isInLog = after.last() === 2;
        // Either her command got there, and the name is hers; or it did not, and then only the new owner has it.
        expect([second.ok, nameBy(after, first), second.ok && nameBy(after, second.value.token)], `${steps} steps, ${torn} characters`).toEqual(isInLog ? [false, "Asha", false] : [true, undefined, "Asha"]);
      }
    }
  });

  it("without a key in it the market does not open, and an empty one is not taken for a key", () => {
    const fs = new MemoryFileSystem();
    openMarket(fs);
    fs.create(`${DIR}/${KEY_NAME}`);
    expect(() => openMarket(fs)).toThrow("has no key in its first line");
  });

  it("grows by one line for every trader, not for every token or command", () => {
    const fs = new MemoryFileSystem();
    const m = openMarket(fs);
    for (let i = 0; i < 5; i++) {
      const r = m.join("Asha", i === 0 ? undefined : m.join("Asha", undefined).ok);
      if (r.ok) m.submit(inLog(m, "Asha"), buy(90 + i, 1));
      m.submit(inLog(m, "Asha"), buy(80 + i, 1));
    }
    expect(keyFile(fs).split("\n")).toHaveLength(2);
    expect(JSON.parse(keyFile(fs).split("\n")[1] as string)).toEqual({ name: "Asha", claim: expect.any(Number), pseudonym: inLog(m, "Asha") });
  });
});
