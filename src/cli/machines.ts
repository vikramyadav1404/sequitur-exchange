// Usage: npm run machines                     try everything with all rules, then without each single rule
//    or: npm run machines -- --skip <rule>    what goes wrong without this rule, step by step (exit code 1)
// The model of three machines (D61): one main, two helpers, and an operator who changes the main. It tries every order in
// which orders, copies, restarts, burnt machines and changes of the main can happen, within bounds.

import { inWords, LARGE, WITHOUT } from "../machines/cases.js";
import { allBut, PROMISES, RULES, type Rule } from "../machines/model.js";
import { search } from "../machines/search.js";
import { fail, parseArgs } from "./args.js";

const rules = Object.keys(RULES) as Rule[];
const args = parseArgs(process.argv.slice(2), ["skip"]);
if (args.positional.length > 0) fail(`unexpected argument ${args.positional[0]}`);

const wanted = args.flags.get("skip");
if (wanted !== undefined) {
  const rule = rules.find((r) => r === wanted);
  if (rule === undefined) fail(`--skip needs one of these rules: ${rules.join(", ")}`);
  const { max } = WITHOUT[rule];
  const { found } = search(allBut(rule), max);
  if (found === undefined) fail(`nothing goes wrong without "${rule}"`);
  console.log(`without "${rule}" (${RULES[rule]}):\n`);
  found.story.forEach((step, k) => console.log(`${String(k + 1).padStart(4)}  ${step}`));
  console.log(`\n${found.broken.text}`);
  console.log(`broken: ${PROMISES[found.broken.promise]}`);
  console.log(`no shorter story exists within ${inWords(max)}`);
  process.exit(1);
}

let problems = 0;
console.log(`with all ${rules.length} rules`);
for (const max of LARGE) {
  const { found, situations } = search(allBut(), max);
  if (found !== undefined) problems++;
  console.log(`  ${inWords(max)}: ${found === undefined ? `nothing goes wrong in any of ${situations} situations` : `BROKEN after ${found.story.length} steps: ${found.broken.text}\n    ${found.story.join("\n    ")}`}`);
}
console.log("without one rule");
for (const rule of rules) {
  const { breaks, max } = WITHOUT[rule];
  const { found } = search(allBut(rule), max);
  const isRight = found?.broken.promise === breaks;
  if (!isRight) problems++;
  console.log(`  ${rule}: ${found === undefined ? "NOTHING goes wrong" : `goes wrong after ${found.story.length} steps: ${found.broken.text}${isRight ? "" : ` (expected: ${breaks})`}`}`);
}
console.log(problems === 0 ? "\nall as expected; read a story with: npm run machines -- --skip <rule>" : `\n${problems} problem(s)`);
process.exit(problems === 0 ? 0 : 1);
