// Records what two seeded orgs answer, for the unit tests of the comparison.
// Usage: node --import tsx/esm record.ts <source alias> <target alias> [folder]
import fs from 'node:fs';
import path from 'node:path';
import { RECORDINGS_DIR } from '../../../../../../test/common/orgCompare/recorded/recording.js';
import { recordOrgs } from './recordOrgs.js';

const [source, target, folder = RECORDINGS_DIR] = process.argv.slice(2);
if (!source || !target) {
  throw new Error('Give the aliases of the two orgs');
}
const recordings = await recordOrgs(source, target);
fs.mkdirSync(folder, { recursive: true });
for (const [index, name] of ['source', 'target'].entries()) {
  const file = path.join(folder, `${name}.json`);
  fs.writeFileSync(file, `${JSON.stringify(recordings[index], null, 1)}\n`);
  console.log(`${file}: ${Math.round(fs.statSync(file).size / 1024)} KB, ${Object.keys(recordings[index].files).length} files`);
}
