// What the programs that open a market directory have in common: take its lock first (D64), and say what recovery has done (D63).

import { lock } from "../server/lock.js";
import { MEMBER_NAME } from "../cluster/member.js";
import { CHAIN_NAME, type ChainNews } from "../storage/chain.js";
import { joinPath } from "../storage/fs.js";
import { nodeFs } from "../storage/nodeFs.js";
import type { Recovered } from "../storage/recovery.js";
import { fail } from "./args.js";

/** Take the market in `dir` for this program until it ends. If that is not possible, say why, with `hint` if another one has it, and stop. */
export async function takeMarket(dir: string, hint: string, inCluster = false): Promise<void> {
  // Whatever this program wrote there would be in one of three markets, and nobody would have agreed to it.
  if (!inCluster && nodeFs.list(dir).includes(MEMBER_NAME)) fail(`${joinPath(dir, MEMBER_NAME)} exists: this market belongs to a cluster of three machines, and only\n  npm run serve -- --cluster <file>\nmay open it. To look at it, or to use it alone, copy ${dir} without member.json and journal.ndjson.`);
  const locked = await lock(nodeFs, dir).catch((e: Error) => fail(e.message));
  if (!locked.ok) fail(`${locked.error}. ${hint}`);
}

/** About `log.chain` (D97), one line each. Nothing if all is as it was left. */
export function chainNotes(news: ChainNews | undefined): string[] {
  if (news === undefined) return [];
  return [
    ...(news.newAfter === undefined ? [] : [`${CHAIN_NAME} had no head, so nobody can say if the ${news.newAfter} events in the log are as they were written. This is so at the first start of this version, and after an accepted loss. At any other time somebody has taken the file away`]),
    ...(news.unreadable === 0 ? [] : [`${news.unreadable} line(s) of ${CHAIN_NAME} can't be read, and the others are right`]),
  ];
}

/** What recovery had to do that somebody should know about, one line each. Nothing after a normal stop. */
export function recoveryNotes(r: Recovered): string[] {
  const cut = `the last write was not finished: ${r.truncatedChars} character(s) after event ${r.state.lastSeq} were cut off and kept in ${r.keptIn}`;
  const { count, first } = r.decidedAnew;
  const anew = `${count} order(s) get another answer now than from an older version (D70, D74), the first one in event ${first[0]}: if it ran this market then, their senders were told otherwise`;
  return [...(count === 0 ? [] : [anew]), ...(r.keptIn === undefined ? [] : [cut]), ...r.skippedSnapshots.map((s) => `not used: ${s}`)];
}
