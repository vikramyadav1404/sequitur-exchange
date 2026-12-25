// THE SHORT WAY THROUGH A LOG (D78). Every start reads the whole log, and nearly every record in it is an order, a cancel or a change
// exactly as `encodeEvent` writes it. Such a record is read here from its bytes, without a text and without an object. Everything
// else (a config, a phase, an older format, a damaged record, a field in another place) is not refused but left to `parseEventLine`.
// So this decides nothing on its own: what it reads, `parseEventLine` reads as well, and with the same result (test/log/quickRecord.test.ts).

import type { OrderId, ParticipantId, Price, Qty, Ref, SeqNo, SequencedEvent, Side } from "../domain/types.js";
import { crcOfBytes, hexDigit } from "./crc32.js";

const codes = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
const START = codes('{"v":3,"seq":');
const TS = codes(',"ts":');
const REF = codes(',"ref":"');
const COMMAND = codes('"command":{"type":"');
const ORDER_ID = codes('","orderId":');
const PARTICIPANT = codes(',"participant":"');
const BUY = codes('","side":"Buy"');
const SELL = codes('","side":"Sell"');
const PRICE = codes(',"price":');
const QTY = codes(',"qty":');
const NEW_PRICE = codes(',"newPrice":');
const NEW_TOTAL_QTY = codes(',"newTotalQty":');
const NEW_QTY = codes(',"newQty":');
const CRC = codes('},"crc":"');
const TYPES = ["NewLimit", "NewMarket", "NewIOC", "NewFOK", "Cancel", "Amend"] as const;
const TYPE_CODES = TYPES.map(codes);
const [MARKET, CANCEL, AMEND] = [1, 4, 5];

const [QUOTE, COMMA, CLOSE, NEWLINE, ZERO, SPACE] = [0x22, 0x2c, 0x7d, 0x0a, 0x30, 0x20];
/** For each character: 1 may be in a ref, 2 may be in a name. */
const ALLOWED = new Uint8Array(256);
for (const c of codes("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")) ALLOWED[c] = 3;
for (const c of codes(" .")) ALLOWED[c] = 2;
/** Numbers with more digits may not be exact, and those with a zero in front are no JSON. */
const MOST_DIGITS = 15;
const MOST_CHARACTERS = 32;

/** One of these is used for all records, one after the other. Its fields are the ones of the last record that `read` has read. */
export class QuickRecord {
  seq = 0;
  ts = 0;
  orderId = 0;
  /** `qty`, or `newTotalQty` or `newQty` of a change; 0 if there is none. */
  qty = 0;
  /** `price` or `newPrice`; 0 if there is none. */
  price = 0;
  crc = 0;
  /** Where the ref and the name of the trader are in the bytes; both 0 if there is none. */
  refFrom = 0;
  refTo = 0;
  whoFrom = 0;
  whoTo = 0;
  /** Where the record is in the bytes, without its newline. */
  from = 0;
  to = 0;
  private type = 0;
  private isBuy = false;
  private isWhole = false; // `qty` is `newTotalQty`

  private at = 0; // the next byte
  private number = 0; // the last number
  /** Names that were there before, so that a name is one text and not a million. By a hash of the name. */
  private readonly names: (string | undefined)[] = new Array<string | undefined>(1024).fill(undefined);

  /**
   * Read the record at byte `from` of `bytes`, in which `end` bytes count. Returns where the next one begins, or 0 if this has to be
   * left to `parseEventLine`.
   */
  read(bytes: Uint8Array, from: number, end: number): number {
    this.at = from;
    // The shortest record is longer than this, and nothing below reads more than so many bytes without looking at one that has to be there.
    if (!this.is(bytes, START) || !this.digits(bytes)) return 0;
    this.seq = this.number;
    if (!this.is(bytes, TS) || !(this.digits(bytes) || this.number === 0)) return 0;
    this.ts = this.number;
    this.refFrom = this.refTo = 0;
    if (this.is(bytes, REF)) {
      this.refFrom = this.at;
      if (!this.word(bytes, 1)) return 0;
      this.refTo = this.at++;
    }
    if (bytes[this.at++] !== COMMA || !this.is(bytes, COMMAND)) return 0;
    const type = this.typeAt(bytes);
    if (type < 0 || !this.is(bytes, ORDER_ID) || !this.digits(bytes)) return 0;
    this.type = type;
    this.orderId = this.number;
    this.whoFrom = this.whoTo = this.price = this.qty = 0;
    if (type === AMEND) {
      if (this.is(bytes, NEW_PRICE)) {
        if (!this.digits(bytes)) return 0;
        this.price = this.number;
      }
      this.isWhole = this.is(bytes, NEW_TOTAL_QTY);
      if (this.isWhole || this.is(bytes, NEW_QTY)) {
        if (!this.digits(bytes)) return 0;
        this.qty = this.number;
      }
      if (this.price === 0 && this.qty === 0) return 0;
    } else if (type !== CANCEL) {
      if (!this.is(bytes, PARTICIPANT)) return 0;
      this.whoFrom = this.at;
      if (!this.word(bytes, 2) || bytes[this.whoFrom] === SPACE || bytes[this.at - 1] === SPACE) return 0;
      this.whoTo = this.at;
      this.isBuy = this.is(bytes, BUY);
      if (!this.isBuy && !this.is(bytes, SELL)) return 0;
      if (type !== MARKET) {
        if (!this.is(bytes, PRICE) || !this.digits(bytes)) return 0;
        this.price = this.number;
      }
      if (!this.is(bytes, QTY) || !this.digits(bytes)) return 0;
      this.qty = this.number;
    }
    const body = this.at + 1; // the text that the checksum is of goes on with one more bracket
    if (!this.is(bytes, CRC)) return 0;
    const crc = crcOfBytes(CLOSING, crcOfBytes(bytes, 0, from, body));
    for (let shift = 28; shift >= 0; shift -= 4) if (bytes[this.at++] !== hexDigit((crc >>> shift) & 15)) return 0;
    if (bytes[this.at++] !== QUOTE || bytes[this.at++] !== CLOSE || bytes[this.at++] !== NEWLINE || this.at > end) return 0;
    this.crc = crc;
    this.from = from;
    this.to = this.at - 1;
    return this.at;
  }

  isCancelOrAmend(): boolean {
    return this.type === CANCEL || this.type === AMEND;
  }

  ref(bytes: Uint8Array): Ref {
    return text(bytes, this.refFrom, this.refTo) as Ref;
  }

  /** The event, as `parseEventLine` gives it. */
  event(bytes: Uint8Array): SequencedEvent {
    const { seq, ts } = this;
    const command = this.command(bytes);
    if (this.refTo === 0) return { seq: seq as SeqNo, ts, command };
    return { seq: seq as SeqNo, ts, ref: this.ref(bytes), command };
  }

  private command(bytes: Uint8Array): SequencedEvent["command"] {
    const orderId = this.orderId as OrderId;
    const [price, qty] = [this.price as Price, this.qty as Qty];
    if (this.type === CANCEL) return { type: "Cancel", orderId };
    if (this.type === AMEND) return { type: "Amend", orderId, ...(price === 0 ? {} : { newPrice: price }), ...(qty === 0 ? {} : this.isWhole ? { newTotalQty: qty } : { newQty: qty }) };
    const participant = this.name(bytes);
    const side: Side = this.isBuy ? "Buy" : "Sell";
    if (this.type === MARKET) return { type: "NewMarket", orderId, participant, side, qty };
    return { type: TYPES[this.type] as "NewLimit" | "NewIOC" | "NewFOK", orderId, participant, side, price, qty };
  }

  private name(bytes: Uint8Array): ParticipantId {
    let h = 0;
    for (let i = this.whoFrom; i < this.whoTo; i++) h = (Math.imul(h, 31) + (bytes[i] as number)) | 0;
    const place = (h ^ (h >>> 10)) & 1023;
    const known = this.names[place];
    if (known !== undefined && known.length === this.whoTo - this.whoFrom) {
      let i = 0;
      while (i < known.length && known.charCodeAt(i) === bytes[this.whoFrom + i]) i++;
      if (i === known.length) return known as ParticipantId;
    }
    return (this.names[place] = text(bytes, this.whoFrom, this.whoTo)) as ParticipantId;
  }

  /** Are these the next bytes? Then go behind them. (Beyond the end there is `undefined`, which is equal to none.) */
  private is(bytes: Uint8Array, what: Uint8Array): boolean {
    const { at } = this;
    for (let i = 0; i < what.length; i++) if (bytes[at + i] !== what[i]) return false;
    this.at = at + what.length;
    return true;
  }

  /** A number from 1 on. (Of the others only a single zero leaves 0 in `number`.) */
  private digits(bytes: Uint8Array): boolean {
    let n = 0;
    let { at } = this;
    const from = at;
    for (let d = (bytes[at] as number) - ZERO; d >= 0 && d <= 9; d = (bytes[++at] as number) - ZERO) n = 10 * n + d;
    this.at = at;
    const isNumber = at > from && at - from <= MOST_DIGITS && (bytes[from] !== ZERO || at === from + 1);
    this.number = isNumber ? n : -1;
    return isNumber && n > 0;
  }

  /** A text of allowed characters, up to its closing quote. */
  private word(bytes: Uint8Array, allowed: 1 | 2): boolean {
    let { at } = this;
    while (((ALLOWED[bytes[at] as number] as number) & allowed) !== 0) at++;
    const length = at - this.at;
    this.at = at;
    return length > 0 && length <= MOST_CHARACTERS && bytes[at] === QUOTE;
  }

  private typeAt(bytes: Uint8Array): number {
    for (let i = 0; i < TYPE_CODES.length; i++) if (this.is(bytes, TYPE_CODES[i] as Uint8Array)) return i;
    return -1;
  }
}

const CLOSING = codes("}");

function text(bytes: Uint8Array, from: number, to: number): string {
  let s = "";
  for (let i = from; i < to; i++) s += String.fromCharCode(bytes[i] as number);
  return s;
}
