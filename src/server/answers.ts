// WHAT THE ENGINE HAS ANSWERED (D88, D92) to a mass cancel, a halt or a resume, and when somebody was disabled or enabled. The page works that out itself, because it has a copy of the
// market (D58). But these commands are also for somebody who only has a script and is in a hurry, so the server tells it. If the answer got
// lost, he asks again with the same ref (D59), and then it has to be the same one. So the last ones are kept, and recovery brings back the
// ones of all events that it goes through again. Older ones are gone: that the command counts is known for ever, the list of the orders is not.

import type { EngineCommand, Output, SequencedEvent } from "../domain/types.js";

/** With more outputs than this only the last one is told, which says how many orders it were. */
export const MOST_TOLD = 10_000;
/** So many outputs are kept, of all answers together. */
export const MOST_KEPT = 50_000;

const TOLD: readonly EngineCommand["type"][] = ["CancelAll", "OperatorCancel", "Halt", "Resume", "Disable", "Enable"];

export class Answers {
  private readonly answers = new Map<number, readonly Output[]>(); // the oldest one first
  private kept = 0;

  constructor(
    private readonly told = MOST_TOLD,
    private readonly most = MOST_KEPT,
  ) {}

  keep({ seq, command }: SequencedEvent, outputs: readonly Output[]): void {
    if (!TOLD.includes(command.type) || this.answers.has(seq)) return;
    const answer = outputs.length > this.told ? outputs.slice(-1) : outputs;
    this.answers.set(seq, answer);
    this.kept += answer.length;
    for (const [old, { length }] of this.answers) {
      if (this.kept <= this.most) return;
      this.answers.delete(old);
      this.kept -= length;
    }
  }

  to(seq: number): readonly Output[] | undefined {
    return this.answers.get(seq);
  }
}
