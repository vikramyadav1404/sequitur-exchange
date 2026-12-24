// WHOSE ORDER IS IT, for every id that was ever accepted (D8, D19, D68). This is the one part of the state that only grows, so
// it decides how much memory a market needs in the end, and how long it can live.
//
// The usual ids are 1, 2, 3, ... or at least close to each other. So they are kept in blocks of BLOCK neighbours: an array with
// the number of the owner at the place of each id, 4 bytes for an order. A block that has only a few ids is a short list of
// pairs. A Map would do the same, but it needs about ten times the memory, stops for a long time whenever it grows, and has
// room for 2^24 entries and no more.

import type { OrderId, ParticipantId } from "../domain/types.js";

export const BLOCK = 1024;
/** With more ids than this a block becomes an array. */
const MOST_PAIRS = 32;

/** An array (owner + 1 at the place of each id, 0 = not used), or a list: place, owner + 1, place, owner + 1, ... */
type Block = Uint32Array | number[];

export class Owners {
  private readonly blocks = new Map<number, Block>();
  private readonly names: ParticipantId[] = []; // owner -> name
  private readonly numbers = new Map<ParticipantId, number>(); // name -> owner + 1
  private count = 0;
  private last = 0;

  get size(): number {
    return this.count;
  }

  has(id: OrderId): boolean {
    return this.find(id) !== 0;
  }

  get(id: OrderId): ParticipantId | undefined {
    return this.names[this.find(id) - 1];
  }

  /** Every id gets its owner once. */
  add(id: OrderId, who: ParticipantId): void {
    if (this.has(id)) throw new Error(`order id ${id} is used twice`);
    const owner = this.numberOf(who);
    const key = Math.floor(id / BLOCK);
    const place = id - key * BLOCK;
    let block = this.blocks.get(key);
    if (block === undefined) this.blocks.set(key, (block = []));
    if (Array.isArray(block) && block.length === 2 * MOST_PAIRS) this.blocks.set(key, (block = asArray(block)));
    if (Array.isArray(block)) block.push(place, owner);
    else block[place] = owner;
    this.count++;
    this.last = Math.max(this.last, id);
  }

  /** The same for `count` ids, one after the other from `from` on. */
  addRange(from: OrderId, count: number, who: ParticipantId): void {
    const owner = this.numberOf(who);
    for (let id = from as number; id < from + count; ) {
      const key = Math.floor(id / BLOCK);
      const place = id - key * BLOCK;
      const end = Math.min(BLOCK, place + from + count - id);
      if (end - place <= MOST_PAIRS / 4) {
        for (let i = place; i < end; i++) this.add((key * BLOCK + i) as OrderId, who);
      } else {
        let block = this.blocks.get(key) ?? [];
        if (Array.isArray(block)) this.blocks.set(key, (block = asArray(block)));
        const used = block.subarray(place, end).findIndex((o) => o !== 0);
        if (used !== -1) throw new Error(`order id ${key * BLOCK + place + used} is used twice`);
        block.fill(owner, place, end);
        this.count += end - place;
        this.last = Math.max(this.last, key * BLOCK + end - 1);
      }
      id += end - place;
    }
  }

  /** Visit all ids as ranges of neighbours, in ascending order. */
  eachRange(visit: (from: OrderId, count: number) => void): void {
    let from = 0;
    let count = 0;
    this.each((id) => {
      if (id === from + count) return void count++;
      if (count > 0) visit(from as OrderId, count);
      from = id;
      count = 1;
    });
    if (count > 0) visit(from as OrderId, count);
  }

  /** The largest id; 0 if there is none. */
  largest(): number {
    return this.last;
  }

  /** Visit all ids in ascending order. */
  each(visit: (id: OrderId, who: ParticipantId) => void): void {
    for (const key of [...this.blocks.keys()].sort((a, b) => a - b)) {
      const block = this.blocks.get(key) as Block;
      const see = (place: number, owner: number): void => visit((key * BLOCK + place) as OrderId, this.names[owner - 1] as ParticipantId);
      if (Array.isArray(block)) for (const [place, owner] of inOrder(block)) see(place, owner);
      else for (let place = 0; place < BLOCK; place++) if (block[place] !== 0) see(place, block[place] as number);
    }
  }

  /** Everybody who has an id here. */
  everybody(): ReadonlySet<ParticipantId> {
    return new Set(this.names);
  }

  clone(): Owners {
    const copy = new Owners();
    for (const who of this.names) copy.numberOf(who);
    for (const [key, block] of this.blocks) copy.blocks.set(key, block.slice());
    copy.count = this.count;
    copy.last = this.last;
    return copy;
  }

  /** The owner + 1, or 0 if nobody has used this id. */
  private find(id: OrderId): number {
    if (!Number.isSafeInteger(id)) return 0; // the server asks for ids before it knows if they are any
    const key = Math.floor(id / BLOCK);
    const block = this.blocks.get(key);
    if (block === undefined) return 0;
    const place = id - key * BLOCK;
    if (!Array.isArray(block)) return block[place] as number;
    for (let i = 0; i < block.length; i += 2) if (block[i] === place) return block[i + 1] as number;
    return 0;
  }

  private numberOf(who: ParticipantId): number {
    let owner = this.numbers.get(who);
    if (owner === undefined) {
      owner = this.names.push(who);
      this.numbers.set(who, owner);
    }
    return owner;
  }
}

function inOrder(pairs: readonly number[]): [number, number][] {
  const list: [number, number][] = [];
  for (let i = 0; i < pairs.length; i += 2) list.push([pairs[i] as number, pairs[i + 1] as number]);
  return list.sort(([a], [b]) => a - b);
}

function asArray(pairs: readonly number[]): Uint32Array {
  const all = new Uint32Array(BLOCK);
  for (let i = 0; i < pairs.length; i += 2) all[pairs[i] as number] = pairs[i + 1] as number;
  return all;
}
