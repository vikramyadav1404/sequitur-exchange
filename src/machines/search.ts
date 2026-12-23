// TRY EVERYTHING THAT CAN HAPPEN (D61): from the start, step by step, every situation once. All situations that need n steps
// come before the ones that need n + 1, so the first broken promise that is found has a shortest story.

import { next, start, type Bounds, type Broken, type Kept, type Kind, type Step, type World } from "./model.js";

export type Found = { readonly broken: Broken; readonly story: readonly string[] };
export type Result = {
  readonly found: Found | undefined; // undefined: no promise is broken in any situation within the bounds
  readonly situations: number;
  readonly kinds: ReadonlySet<Kind>; // what has happened at least once
};

/** A story as text: the steps, and what is broken in the end. */
export function print({ story, broken }: Found): string {
  return [...story.map((step, k) => `${String(k + 1).padStart(2)}. ${step}`), `=> ${broken.text}`].join("\n");
}

/** `look` sees every new situation. */
export function search(kept: Kept, max: Bounds, look: (w: World) => void = () => {}): Result {
  const first = start(max);
  const seen = new Set([key(first)]);
  const kinds = new Set<Kind>();
  // Situations have numbers, 0 is the start. For the story: which one came before, and which of its next steps it was.
  const before = [0];
  const which = [0];
  let level: { readonly world: World; readonly nr: number }[] = [{ world: first, nr: 0 }];
  while (level.length > 0) {
    const deeper: typeof level = [];
    for (const { world, nr } of level) {
      let n = 0;
      for (const step of next(world, kept, max)) {
        kinds.add(step.kind);
        if (step.broken !== undefined) return { found: { broken: step.broken, story: tell([...path(nr), n]) }, situations: seen.size, kinds };
        const k = key(step.world);
        if (!seen.has(k)) {
          seen.add(k);
          look(step.world);
          which.push(n);
          deeper.push({ world: step.world, nr: before.push(nr) - 1 });
        }
        n++;
      }
    }
    level = deeper;
  }
  return { found: undefined, situations: seen.size, kinds };

  /** The steps from the start to a situation. */
  function path(nr: number): number[] {
    const steps: number[] = [];
    for (let k = nr; k !== 0; k = before[k] as number) steps.unshift(which[k] as number);
    return steps;
  }
  function tell(steps: readonly number[]): string[] {
    let world = first;
    return steps.map((n) => {
      const step = [...next(world, kept, max)][n] as Step;
      world = step.world;
      return step.text;
    });
  }
}

const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] as const;

/**
 * The whole situation as a text. Situations that differ only in the names of the machines, or in which of two changes is the
 * first one, get the same text: the machines are put in the order of what they have, and if some of them are equal in that,
 * the first text in the alphabet counts. It is the text that is compared, not a hash of it: two situations with the same hash
 * would count as one, and one of them would be left out without a word.
 */
export function key(w: World): string {
  // What a machine has, without the names of others.
  const plain = w.machines.map((m) => {
    const disk = m.disk.log === m.log && m.disk.period === m.period ? "" : `/${m.disk.period}${m.disk.log}`;
    return `${m.is[0]}${m.life}${m.period}${m.log}${disk}`;
  }) as [string, string, string];
  let best = "";
  for (const order of ORDERS) {
    const [a, b, c] = order;
    if (plain[a] > plain[b] || plain[b] > plain[c]) continue;
    const name = (i: number): number => order.indexOf(i as 0);
    const machines = order.map((i) => `${plain[i]}:${order.map((h) => w.machines[i]?.has[h]).join("")}`);
    const changes = w.changes.map((x) => {
      if (x === undefined) return "";
      if ("begins" in x) return `${x.period}>${x.begins.map(name).join("")}`;
      return `${x.period}${x.locked}${x.sure ? "!" : ""}${x.told.map((t) => `,${name(t.machine)}${t.life}${t.last}${t.lines}`).join("")}`;
    });
    const late = w.late === undefined ? "" : `${name(w.late.from)}${name(w.late.to)}${w.late.period}${w.late.log}@${w.late.askedAt}`;
    const text = `${machines.join(" ")}|${changes.sort().join(";")}|${late}`;
    if (best === "" || text < best) best = text;
  }
  return `${best}|${w.confirmed}|${w.confirmedIn}|${w.shown}|${w.sent}${w.burnt}${w.restarts}`;
}
