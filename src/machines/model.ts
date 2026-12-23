// THREE MACHINES, AS A MODEL (D61). Today the market is on one machine. If that burns together with its disk, everything is
// gone. This is the smallest program that shows what one main machine and two helpers have to do so that no confirmed order
// is lost. It is not a server: next() lists everything that can happen in a situation, and search.ts tries all of it.
//
// The words:
// - The MAIN takes the orders and writes each one as a line into its REGISTER. A HELPER copies the register of the main.
// - A PERIOD is a number that grows with every change of the main. Every line carries the period in which it was written.
//   A main begins its period with a line of its own, which is not an order.
// - A line is CONFIRMED when it is on the disks of two machines. Then the trader gets his answer, and others may see it.
// - The OPERATOR is a person. Only he changes the main. For that he LOCKS two machines for a new period.
//
// A register is a text with two digits for every line: the period, and the number of the order or 0 for the first line of a
// main. So "101120" is: period 1 begins, order 1, period 2 begins.

/** What has to be true in every situation. */
export const PROMISES = {
  stays: "a confirmed line stays: every later main has it, at the same place",
  once: "no order is confirmed twice",
  seen: "what others have seen never changes",
} as const;
export type Promised = keyof typeof PROMISES;

/** What the machines and the operator have to do for that. Each rule can be left out, to see what it is good for. */
export const RULES = {
  // When is a line confirmed?
  disk: "a machine writes to its disk before it answers",
  own: "a main confirms nothing before a line of its own period is on two disks",
  shown: "nobody else sees an order before it is confirmed",
  // Changing the main
  higher: "a machine can be locked only for a newer period than every one that it has seen",
  lock: "a locked machine refuses everything from older periods",
  first: "the operator locks two machines first, and compares their registers after that",
  again: "after the second lock the operator asks the first machine again; if it has been replaced, he starts over",
  newest: "the new main is the one of the two whose last line is from the newer period; more lines count only if that is equal",
  one: "only one machine is ever told to begin a period; if it does not answer, it is told again, and never another one",
  // Copying, and a new machine
  late: "a late answer is used only if the helper's register still ends where it did when it asked",
  empty: "an empty new machine does not count before it has a whole register",
  both: "a new machine asks both others for their period, and takes the register of the main of the newest one",
  // An order that comes twice
  number: "the number of an order is looked up in the whole register, also in lines that are not confirmed yet",
} as const;

export type Rule = keyof typeof RULES;
/** Which rules are kept. */
export type Kept = Readonly<Record<Rule, boolean>>;
export const allBut = (left?: Rule): Kept => Object.fromEntries(Object.keys(RULES).map((r) => [r, r !== left])) as Kept;

/** How much can happen. Without such bounds there would be no end. */
export type Bounds = {
  readonly orders: number;
  readonly periods: number; // the first one, and one more for every change of the main
  readonly burnt: number; // one machine after the other: the next one burns only when the new machine has everything
  readonly restarts: number;
  readonly late: 0 | 1; // answers that can be on their way at the same time
  readonly changes: 1 | 2; // changes of the main that can be under way at the same time
};

type Saved = { readonly period: number; readonly register: string };
type Machine = Saved & {
  readonly is: "main" | "helper" | "empty" | "burnt"; // empty: it has just taken the place of a burnt one
  readonly disk: Saved; // the same as in its memory, unless the rule `disk` is left out
  readonly has: readonly number[]; // only a main knows this: how many of its lines each machine has said it has
  readonly life: number; // a machine that takes the place of another one is somebody else
};
/** What a machine has told the operator: who it is, the period of its last line, and how many lines it has. */
type Told = { readonly machine: number; readonly life: number; readonly last: number; readonly lines: number };
/** A change of the main: what the operator knows. */
type Change = {
  readonly period: number;
  readonly told: readonly Told[];
  readonly locked: number;
  readonly sure: boolean; // the first machine was still the same one after the second lock
  readonly begins: readonly number[]; // after he has decided: the machine that he tells to begin
};
/** An answer of a main to a helper that is still on its way. */
type Late = Saved & { readonly from: number; readonly to: number; readonly askedAt: string };

export type World = {
  readonly machines: readonly Machine[];
  readonly changes: readonly (Change | undefined)[];
  readonly late: Late | undefined;
  readonly confirmed: string; // the longest register that was ever confirmed
  readonly confirmedIn: string; // a digit for each of its lines: the period in which it was confirmed first
  readonly shown: string; // the longest register that others have seen
  readonly sent: number; // orders that traders have sent so far
  readonly burnt: number;
  readonly restarts: number;
};

export type Kind = "order" | "copy" | "slow" | "arrive" | "lose" | "confirm" | "restart" | "save" | "burn" | "replace" | "join" | "operator" | "main";
export type Broken = { readonly promise: Promised; readonly text: string };
/** One thing that happens. */
export type Step = { readonly kind: Kind; readonly text: string; readonly world: World; readonly broken?: Broken | undefined };

// ---------- registers ----------

const lines = (register: string): number => register.length / 2;
const line = (register: string, k: number): string => register.slice(2 * k, 2 * k + 2); // k counts from 0
const lastPeriod = (register: string): number => Number(register.at(-2) ?? 0);
/** Where a register ends. */
const end = (register: string): string => `${lines(register)} ${lastPeriod(register)}`;
const orders = (register: string): string[] => [...register].filter((digit, k) => k % 2 === 1 && digit !== "0");
/** How many lines two registers have in common, from the start. */
function common(a: string, b: string): number {
  let k = 0;
  while (k < Math.min(lines(a), lines(b)) && line(a, k) === line(b, k)) k++;
  return k;
}
const speak = (l: string): string => (l[1] === "0" ? `the first line of period ${l[0]}` : `order ${l[1]}`);
/** What happens when a register takes the place of an older one, in words. */
function taking(register: string, instead: string): string {
  const same = common(register, instead);
  return `up to line ${lines(register)}${same < lines(instead) ? `, drops what it had from line ${same + 1} on,` : ""} and says so`;
}

// ---------- the start ----------

const NONE = [0, 0, 0];
const NOTHING: Saved = { period: 0, register: "" };

/** The market is open: machine 1 is the main of period 1, and its first line is everywhere. */
export function start(max: Bounds): World {
  if (max.orders + max.periods + max.restarts > 9) throw new Error("every number has to fit into one digit");
  const saved: Saved = { period: 1, register: "10" };
  const helper: Machine = { ...saved, is: "helper", disk: saved, has: NONE, life: 0 };
  return {
    machines: [{ ...helper, is: "main", has: [0, 1, 1] }, helper, helper],
    changes: Array.from({ length: max.changes }, () => undefined),
    late: undefined,
    confirmed: "10",
    confirmedIn: "1",
    shown: "10",
    sent: 0,
    burnt: 0,
    restarts: 0,
  };
}

// ---------- what can happen ----------

type Now = { readonly w: World; readonly kept: Kept; readonly max: Bounds };
const PLACES = [0, 1, 2];
const others = (i: number): number[] => PLACES.filter((o) => o !== i);
const at = (w: World, i: number): Machine => w.machines[i] as Machine;
const name = (i: number): string => `machine ${i + 1}`;
const put = <T>(list: readonly T[], place: number, item: T): readonly T[] => list.map((x, i) => (i === place ? item : x));
const notMain = (m: Machine): Machine["is"] => (m.is === "main" ? "helper" : m.is);

/** Does this machine take part? */
const counts = (m: Machine, kept: Kept): boolean => m.is === "main" || m.is === "helper" || (m.is === "empty" && !kept.empty);

/** A machine has something new. It goes to its disk at once, unless the rule `disk` is left out. */
function set(w: World, kept: Kept, i: number, news: Partial<Machine>): World {
  const m = { ...at(w, i), ...news };
  return { ...w, machines: put(w.machines, i, kept.disk ? { ...m, disk: { period: m.period, register: m.register } } : m) };
}

/** Everything that can happen next. */
export function* next(w: World, kept: Kept, max: Bounds): Generator<Step> {
  const now = { w, kept, max };
  for (const [i, m] of w.machines.entries()) {
    if (m.is === "main") {
      yield* takeOrders(now, i, m);
      yield* copyFrom(now, i, m);
      yield* confirm(now, i, m);
    }
    yield* trouble(now, i, m);
    yield* takePlace(now, i, m);
  }
  yield* slowAnswer(now);
  for (const n of w.changes.keys()) yield* changeMain(now, n);
}

/** An order comes to a main, for the first time or again. The main may be an old one that does not know it. */
function* takeOrders({ w, kept, max }: Now, i: number, m: Machine): Generator<Step> {
  for (let order = 1; order <= Math.min(max.orders, w.sent + 1); order++) {
    const times = orders(m.register).filter((o) => o === String(order)).length;
    if (kept.number ? times > 0 : times > 1 || orders(w.confirmed).includes(String(order))) continue; // it is there: nothing changes
    const register = `${m.register}${m.period}${order}`;
    const world = { ...set(w, kept, i, { register }), sent: Math.max(w.sent, order) };
    const text = `order ${order} comes${order <= w.sent ? " again" : ""} to ${name(i)}, the main of period ${m.period}, which writes it down as line ${lines(register)}`;
    yield { kind: "order", text, ...(kept.shown ? { world } : show(world, register)) };
  }
}

/** A helper copies the register of a main up to some line, and says so. What it has and the main does not have, is dropped. */
function* copyFrom({ w, kept, max }: Now, i: number, m: Machine): Generator<Step> {
  for (const h of others(i)) {
    const helper = at(w, h);
    if (!counts(helper, kept) || (kept.lock && helper.period > m.period)) continue;
    for (let k = common(helper.register, m.register); k <= lines(m.register); k++) {
      const register = m.register.slice(0, 2 * k);
      if (register === helper.register && helper.period === m.period && m.has[h] === k) continue; // nothing new
      const world = set(set(w, kept, h, { is: "helper", period: m.period, register, has: NONE }), kept, i, { has: put(m.has, h, k) });
      yield { kind: "copy", text: `${name(h)} copies the register of ${name(i)}, the main of period ${m.period}, ${taking(register, helper.register)}`, world };
    }
    if (w.late === undefined && max.late > 0) {
      const late = { from: i, to: h, period: m.period, register: m.register, askedAt: end(helper.register) };
      yield { kind: "slow", text: `${name(i)}, the main of period ${m.period}, sends its register to ${name(h)}, up to line ${lines(m.register)}, but the message is slow`, world: { ...w, late } };
    }
  }
}

/** The message that was slow arrives, or it gets lost. */
function* slowAnswer({ w, kept }: Now): Generator<Step> {
  if (w.late === undefined) return;
  const { from, to, period, register, askedAt } = w.late;
  const without = { ...w, late: undefined };
  yield { kind: "lose", text: `the slow message from ${name(from)} gets lost`, world: without };
  const [main, helper] = [at(w, from), at(w, to)];
  if (!counts(helper, kept) || (kept.lock && helper.period > period) || (kept.late && end(helper.register) !== askedAt)) return;
  const world = set(without, kept, to, { is: "helper", period, register, has: NONE });
  const isHeard = main.is === "main" && main.period === period;
  const text = `the slow message from ${name(from)} arrives: ${name(to)} takes the register in it, ${taking(register, helper.register)}`;
  yield { kind: "arrive", text, world: isHeard ? set(world, kept, from, { has: put(main.has, to, lines(register)) }) : world };
}

/** A main confirms the lines that a helper has, too. It can be long after the helper said so, like after a slow message. */
function* confirm({ w, kept }: Now, i: number, m: Machine): Generator<Step> {
  const register = m.register.slice(0, 2 * Math.max(...m.has));
  if (register === "" || (kept.own && lastPeriod(register) !== m.period) || w.confirmed.startsWith(register)) return;
  const same = common(w.confirmed, register);
  const confirmed = register.length > w.confirmed.length ? register : w.confirmed;
  const world = { ...w, confirmed, confirmedIn: w.confirmedIn.padEnd(lines(confirmed), String(m.period)) };
  const seen = show(world, register);
  const text = `${name(i)}, the main of period ${m.period}, confirms up to line ${lines(register)}, because a second machine has said that it has that`;
  yield { kind: "confirm", text, world: seen.world, broken: replaced() ?? twice() ?? missing(world) ?? seen.broken };

  function replaced(): Broken | undefined {
    if (same === Math.min(lines(w.confirmed), lines(register))) return undefined;
    return { promise: "stays", text: `line ${same + 1} was confirmed as ${speak(line(w.confirmed, same))}, and now as ${speak(line(register, same))}` };
  }
  function twice(): Broken | undefined {
    const order = orders(confirmed).find((o, k, all) => all.indexOf(o) !== k);
    return order === undefined ? undefined : { promise: "once", text: `order ${order} is confirmed twice` };
  }
}

/** Is there a main that does not have a line which was confirmed in an older period? */
function missing(w: World): Broken | undefined {
  for (const [i, m] of w.machines.entries()) {
    if (m.is !== "main") continue;
    for (let k = 0; k < lines(w.confirmed); k++) {
      const wanted = line(w.confirmed, k);
      if (Number(w.confirmedIn[k]) >= m.period || line(m.register, k) === wanted) continue;
      return { promise: "stays", text: `${speak(wanted)} was confirmed as line ${k + 1}, but ${name(i)}, the main of period ${m.period}, does not have it there` };
    }
  }
  return undefined;
}

/** Others see a register. */
function show(w: World, register: string): { readonly world: World; readonly broken: Broken | undefined } {
  const same = common(w.shown, register);
  if (same === lines(register)) return { world: w, broken: undefined };
  if (same === lines(w.shown)) return { world: { ...w, shown: register }, broken: undefined };
  return { world: w, broken: { promise: "seen", text: `others have seen ${speak(line(w.shown, same))} in line ${same + 1}, and now ${speak(line(register, same))} is there` } };
}

/** A machine loses its power and starts again as a helper, or it burns together with its disk. */
function* trouble({ w, kept, max }: Now, i: number, m: Machine): Generator<Step> {
  const isSaved = m.disk.register === m.register && m.disk.period === m.period;
  if (!isSaved) yield { kind: "save", text: `${name(i)} writes to its disk what it has`, world: set(w, { ...kept, disk: true }, i, {}) };
  if (counts(m, kept) && w.restarts < max.restarts) {
    const world = { ...set(w, kept, i, { ...m.disk, is: notMain(m), has: NONE }), restarts: w.restarts + 1 };
    yield { kind: "restart", text: `${name(i)} loses its power and starts again${isSaved ? "" : "; what was not on its disk is gone"}`, world };
  }
  if (w.burnt < max.burnt && w.machines.every((x) => x.is === "main" || x.is === "helper")) {
    const world = { ...set(w, kept, i, { ...NOTHING, disk: NOTHING, is: "burnt", has: NONE }), burnt: w.burnt + 1 };
    yield { kind: "burn", text: `${name(i)} burns, together with its disk`, world };
  }
}

/** An empty machine takes the place of a burnt one, and gets a whole register before it takes part. */
function* takePlace({ w, kept }: Now, i: number, m: Machine): Generator<Step> {
  if (m.is === "burnt") yield { kind: "replace", text: `an empty machine takes the place of ${name(i)}`, world: set(w, kept, i, { is: "empty", life: m.life + 1 }) };
  if (m.is !== "empty" || !kept.empty) return; // without the rule it copies like every other helper
  const newest = Math.max(...others(i).map((o) => at(w, o).period));
  for (const o of others(i)) {
    const { is, period, register, has } = at(w, o);
    if (is !== "main" || (kept.both && period !== newest)) continue;
    const world = set(set(w, kept, i, { is: "helper", period, register }), kept, o, { has: put(has, i, lines(register)) });
    const text = `the new ${name(i)} ${kept.both ? "asks both others for their period, and " : ""}copies the whole register of ${name(o)}, the main of period ${period}, ${taking(register, m.register)}`;
    yield { kind: "join", text, world };
  }
}

/**
 * The operator changes the main: he locks one machine, locks a second one, asks the first one again, compares what they have
 * told him, and tells one of them to begin. The answer to that can get lost, so he may tell it again, also after it has lost
 * its power. At any time he can give up and begin another change. `n`: which change, if there are two.
 */
function* changeMain({ w, kept, max }: Now, n: number): Generator<Step> {
  const change = w.changes[n];
  const step = (kind: Kind, text: string, world: World, to: Change | undefined): Step => ({ kind, text, world: { ...world, changes: put(w.changes, n, to) } });
  const ask = (i: number): Told => ({ machine: i, life: at(w, i).life, last: lastPeriod(at(w, i).register), lines: lines(at(w, i).register) });
  const canLock = (i: number, period: number): boolean => counts(at(w, i), kept) && (at(w, i).period < period || !kept.higher);
  const lock = (i: number, period: number): World => set(w, kept, i, { is: notMain(at(w, i)), period: Math.max(period, at(w, i).period), has: NONE });

  // One operator never takes the same number twice. Two of them, who do not know of each other, can.
  const used = Math.max(...w.machines.map((m) => m.period), ...w.changes.map((c) => c?.period ?? 0));
  for (let period = max.changes === 1 ? used + 1 : 2; period <= max.periods; period++) {
    for (const i of PLACES.filter((p) => canLock(p, period))) {
      const to = { period, told: [ask(i)], locked: kept.first ? 1 : 0, sure: false, begins: [] };
      if (kept.first) yield step("operator", `the operator begins a change to period ${period} and locks ${name(i)}`, lock(i, period), to);
      else yield step("operator", `the operator begins a change to period ${period} and looks at the register of ${name(i)}`, w, to);
    }
  }
  if (change === undefined) return;
  const { period, told, locked, sure, begins } = change;
  const [one, two] = told as [Told, Told | undefined];

  if (begins.length > 0) {
    for (const i of begins) yield* begin(i, change);
  } else if (two === undefined) {
    for (const i of others(one.machine)) {
      if (kept.first && canLock(i, period)) yield step("operator", `the operator locks ${name(i)} for period ${period}, too`, lock(i, period), { ...change, told: [one, ask(i)], locked: 2 });
      if (!kept.first && counts(at(w, i), kept)) yield step("operator", `the operator looks at the register of ${name(i)}, too`, w, { ...change, told: [one, ask(i)] });
    }
  } else if (locked < 2) {
    const { machine } = locked === 0 ? one : two;
    if (canLock(machine, period)) yield step("operator", `the operator locks ${name(machine)} for period ${period}`, lock(machine, period), { ...change, locked: locked + 1 });
  } else if (kept.again && !sure) {
    const m = at(w, one.machine);
    if (counts(m, kept) && m.life === one.life) yield step("operator", `the operator asks ${name(one.machine)} again: it is still the same machine`, w, { ...change, sure: true });
  } else {
    const better = (kept.newest ? one.last - two.last : 0) || one.lines - two.lines;
    const best = (better > 0 ? [one] : better < 0 ? [two] : [one, two]).map((x) => x.machine);
    for (const i of best) yield* begin(i, { period, told: [], locked: 0, sure: false, begins: kept.one ? [i] : best });
  }

  function* begin(i: number, to: Change): Generator<Step> {
    const m = at(w, i);
    if (m.is !== "helper" || m.period !== to.period) return; // it is the main already, or it has moved on
    const register = `${m.register}${m.period}0`;
    const world = set(w, kept, i, { is: "main", register, has: NONE });
    const seen = kept.shown ? { world, broken: undefined } : show(world, register);
    const text = `the operator tells ${name(i)} to begin: it is the main of period ${m.period} now, and writes its first line as line ${lines(register)}`;
    yield { ...step("main", text, seen.world, to), broken: missing(world) ?? seen.broken };
  }
}
