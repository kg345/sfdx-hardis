// Compares two real orgs both ways, and checks the rules that hold for any pair of orgs against what the orgs answer.
// Usage: node --import tsx/esm check-rules.ts <source alias> <target alias>
// It only reads the orgs. It stops with an error when a rule is broken.
import { runOrgCompare } from '../../../../../../src/common/orgCompare/runOrgCompare.js';
import { STANDARD_REGISTRY } from '../../../../../../src/common/orgCompare/metadataRegistry.js';
import { parsePick } from '../../../../../../src/common/orgCompare/picks.js';
import type { CompareResult } from '../../../../../../src/common/orgCompare/types.js';
import type { Recording } from '../../../../../../test/common/orgCompare/recorded/recording.js';
import { replayDependencies, ReplayedOrg } from '../../../../../../test/common/orgCompare/recorded/replayedOrg.js';
import { checkIdenticalSides, checkRawDifferences, checkScreenFields, checkSwappedSides, KNOWN_EXCEPTIONS } from '../../../../../../test/common/orgCompare/recorded/rules.js';
import { recordOrgs, SCENARIO_PICKS } from './recordOrgs.js';

const [source, target] = process.argv.slice(2);
if (!source || !target) {
  throw new Error('Give the aliases of the two orgs');
}
const [sourceAnswers, targetAnswers] = await recordOrgs(source, target);
const live = await compare(source, target);
const swapped = await compare(target, source);
const replayed = await compare(source, target, { [source]: sourceAnswers, [target]: targetAnswers });
report('Every difference between the answers of the orgs has a row, and the reverse', checkRawDifferences(sourceAnswers, targetAnswers, live, KNOWN_EXCEPTIONS));
report('The sides can be swapped', checkSwappedSides(live, swapped));
// The command refuses to compare an org with itself, so its recorded answers are used twice
for (const [label, answers] of [[source, sourceAnswers], [target, targetAnswers]] as const) {
  report(`${label} has no difference with a copy of itself`, checkIdenticalSides(await compare('one', 'copy', { one: answers, copy: answers }), KNOWN_EXCEPTIONS));
}
report('Every row has its words, its group and its files', checkScreenFields(live));
report('The recorded answers give the same result as the orgs', compareResults(live, replayed));
console.log(JSON.stringify(live.summary));
live.items.filter((item) => item.status !== 'same').forEach((item) => console.log(`${item.status} | ${item.type}:${item.name} | ${item.description}`));
live.warnings.forEach((warning) => console.log(`warning | ${warning}`));

async function compare(from: string, to: string, recordings?: Record<string, Recording>): Promise<CompareResult> {
  const picks = SCENARIO_PICKS.map((pick) => parsePick(pick, STANDARD_REGISTRY));
  const orgs = Object.fromEntries(Object.entries(recordings ?? {}).map(([label, recording]) => [label, new ReplayedOrg(recording, label)]));
  const commandThis = { ux: { log: () => {}, table: () => {} } };
  const result = await runOrgCompare({ sourceOrg: from, targetOrg: to, picks, includeManaged: false, includeSame: true, commandThis, dependencies: recordings ? replayDependencies(orgs) : undefined });
  const missing = Object.values(orgs).flatMap((org) => org.missingAnswers);
  if (missing.length > 0) {
    throw new Error(`The recordings do not have these answers: ${missing.join(', ')}`);
  }
  return result;
}

function compareResults(first: CompareResult, second: CompareResult): string[] {
  const toRows = (result: CompareResult) => new Map(result.items.map((item) => [`${item.type}:${item.name}`, `${item.status}: ${item.description}`]));
  const [firstRows, secondRows] = [toRows(first), toRows(second)];
  return [...new Set([...firstRows.keys(), ...secondRows.keys()])].filter((name) => firstRows.get(name) !== secondRows.get(name)).map((name) => `${name}: ${firstRows.get(name)} from the orgs, ${secondRows.get(name)} from the recordings`);
}

function report(rule: string, problems: string[]): void {
  console.log(`[${problems.length === 0 ? 'OK' : 'FAIL'}] ${rule}`);
  problems.forEach((problem) => console.log(`  ${problem}`));
  if (problems.length > 0) {
    process.exitCode = 1;
  }
}
