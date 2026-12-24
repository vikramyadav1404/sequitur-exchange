// A MAP THAT CAN GROW AS LONG AS THE MARKET LIVES (D68). A Map of JavaScript has room for 2^24 entries in V8, and whenever it
// grows it is copied as a whole, which takes longer every time. So this is a list of Maps that stay small. The market itself has a table
// that needs less memory now (src/server/refTable.ts, D80).

const FULL = 1 << 20;

export class BigMap<K, V> {
  private parts: Map<K, V>[] = [new Map()];

  constructor(private readonly full = FULL) {}

  get(key: K): V | undefined {
    for (let i = this.parts.length - 1; i >= 0; i--) {
      const value = (this.parts[i] as Map<K, V>).get(key);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  /** For a key that is not there yet, or again with the same value. */
  add(key: K, value: V): void {
    let last = this.parts[this.parts.length - 1] as Map<K, V>;
    if (last.size >= this.full) this.parts.push((last = new Map()));
    last.set(key, value);
  }
}
