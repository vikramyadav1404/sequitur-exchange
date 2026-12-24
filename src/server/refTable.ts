// WHICH COMMANDS HAVE COME BEFORE (D59, D80). A command with a ref counts once, however often and however late it comes again, also after
// a restart. So the market has to know every ref for ever, and this is what grows fastest in its memory.
//
// The refs themselves are in the log already. So this has only a number for each: where in the log the command is. It is found by a hash
// of sender and ref, and then the record says if it is really the same (src/server/market.ts). So two refs with the same hash cost a
// look into the log, and never a wrong answer.
//
// The numbers are in arrays outside the heap, about 20 bytes for a ref, in PARTS hash tables. Each of them grows on its own, so no
// command has to wait until all of it is copied.

export const PARTS = 256;
const SMALLEST = 16; // places in a new part; always a power of 2
/** More than so much of a part is never full, so that a search ends soon. */
const FULL = 0.75;

type Part = { seqs: Float64Array; tags: Uint32Array; count: number }; // seq 0: nothing is here

/** Two hashes of a text that comes in pieces. Nobody outside knows the seeds, so nobody can choose refs that all have the same one. */
export class RefHash {
  private a = 0;
  private b = 0;
  constructor(
    private readonly seedA: number,
    private readonly seedB: number,
  ) {}

  /** Begin with the sender. */
  sender(name: string): this {
    this.a = this.seedA;
    this.b = this.seedB;
    for (let i = 0; i < name.length; i++) this.add(name.charCodeAt(i));
    return this.next();
  }
  senderBytes(bytes: Uint8Array, from: number, to: number): this {
    this.a = this.seedA;
    this.b = this.seedB;
    for (let i = from; i < to; i++) this.add(bytes[i] as number);
    return this.next();
  }
  ref(ref: string): this {
    for (let i = 0; i < ref.length; i++) this.add(ref.charCodeAt(i));
    return this;
  }
  refBytes(bytes: Uint8Array, from: number, to: number): this {
    for (let i = from; i < to; i++) this.add(bytes[i] as number);
    return this;
  }

  part(): number {
    return mixed(this.a) % PARTS;
  }
  tag(): number {
    return mixed(this.b);
  }

  /** No name and no ref has this character. */
  private next(): this {
    this.add(0x2f);
    return this;
  }
  private add(code: number): void {
    this.a = Math.imul(this.a ^ code, 0x9e3779b1);
    this.a ^= this.a >>> 15;
    this.b = Math.imul(this.b ^ code, 0x85ebca77);
    this.b ^= this.b >>> 13;
  }
}

/** The last step of MurmurHash3: every bit of the result depends on every bit of `h`. */
function mixed(h: number): number {
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

export class RefTable {
  private readonly parts: Part[] = [];
  private count = 0;

  /** How many there are. */
  size(): number {
    return this.count;
  }

  /** How many bytes the arrays have. */
  bytes(): number {
    return this.parts.reduce((n, p) => n + p.seqs.byteLength + p.tags.byteLength, 0);
  }

  add(part: number, tag: number, seq: number): void {
    let p = this.parts[part];
    if (p === undefined) {
      for (let i = this.parts.length; i <= part; i++) this.parts.push(empty(SMALLEST));
      p = this.parts[part] as Part;
    }
    if (p.count + 1 > FULL * p.seqs.length) this.parts[part] = p = grown(p);
    put(p, tag, seq);
    this.count++;
  }

  /** The newest command with this hash that `is` the one that is looked for. */
  find(part: number, tag: number, is: (seq: number) => boolean): number | undefined {
    const p = this.parts[part];
    if (p === undefined) return undefined;
    let found: number | undefined;
    const mask = p.seqs.length - 1;
    for (let i = tag & mask; p.seqs[i] !== 0; i = (i + 1) & mask) {
      const seq = p.seqs[i] as number;
      if (p.tags[i] === tag && (found === undefined || seq > found) && is(seq)) found = seq;
    }
    return found;
  }
}

const empty = (places: number): Part => ({ seqs: new Float64Array(places), tags: new Uint32Array(places), count: 0 });

function put(p: Part, tag: number, seq: number): void {
  const mask = p.seqs.length - 1;
  let i = tag & mask;
  while (p.seqs[i] !== 0) i = (i + 1) & mask;
  p.seqs[i] = seq;
  p.tags[i] = tag;
  p.count++;
}

function grown(p: Part): Part {
  const next = empty(2 * p.seqs.length);
  for (let i = 0; i < p.seqs.length; i++) if (p.seqs[i] !== 0) put(next, p.tags[i] as number, p.seqs[i] as number);
  return next;
}


