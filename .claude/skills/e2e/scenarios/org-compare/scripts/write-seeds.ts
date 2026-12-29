// Writes the three Salesforce projects of the two-org check: shared, source and target.
// Usage: node --import tsx/esm write-seeds.ts <folder> [namespace of the source org] [namespace of the target org]
import fs from 'node:fs';
import path from 'node:path';
import { API_VERSION, sharedProject, sourceChanges, targetChanges, type SeedFiles } from './seeds.js';

const [folder, sourceNamespace, targetNamespace] = process.argv.slice(2);
if (!folder) {
  throw new Error('Give the folder to write the projects in');
}
writeProject('shared', sharedProject());
writeProject('source', sourceChanges(sourceNamespace || null));
writeProject('target', targetChanges(targetNamespace || null));

function writeProject(name: string, files: SeedFiles): void {
  const root = path.resolve(folder, name);
  fs.rmSync(root, { recursive: true, force: true });
  const all = { 'sfdx-project.json': JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: API_VERSION }) };
  const inPackage = Object.fromEntries(Object.entries(files).map(([file, content]) => [`force-app/main/default/${file}`, content]));
  for (const [file, content] of Object.entries({ ...all, ...inPackage })) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  console.log(`${root}: ${Object.keys(files).length} files`);
}
