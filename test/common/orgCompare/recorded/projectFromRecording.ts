import { MetadataConverter, MetadataResolver, RegistryAccess } from '@salesforce/source-deploy-retrieve';
import fs from 'fs';
import path from 'path';
import { buildMetadataXml } from '../../../../src/common/metadata-utils/crudMetadataApi.js';
import { toBuffer, type Recording } from './recording.js';

export interface ProjectOptions {
  // What sfdx-project.json says besides the package folder
  settings?: Record<string, unknown>;
  // Changes on the files in the format of the Metadata API, before the project splits them. Null removes a file
  edit?: (files: Record<string, string>) => Record<string, string | null>;
  forceIgnore?: string;
}

/** Writes the project of an admin who retrieved everything from the recorded org, then changed some files */
export async function writeProjectFromRecording(recording: Recording, folder: string, options: ProjectOptions = {}): Promise<void> {
  fs.mkdirSync(path.join(folder, 'force-app'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], ...options.settings }));
  if (options.forceIgnore) {
    fs.writeFileSync(path.join(folder, '.forceignore'), options.forceIgnore);
  }
  const retrieved = path.join(folder, '..', `${path.basename(folder)}-retrieved`);
  const write = (file: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(retrieved, file)), { recursive: true });
    fs.writeFileSync(path.join(retrieved, file), content);
  };
  const accessFiles = listAccessFiles(recording);
  Object.entries(recording.files).forEach(([file, content]) => write(file, toBuffer(content)));
  Object.entries(accessFiles).forEach(([file, content]) => write(file, content));
  const texts = { ...Object.fromEntries(Object.entries(recording.files).filter((entry): entry is [string, string] => typeof entry[1] === 'string')), ...accessFiles };
  Object.entries(options.edit?.(texts) ?? {}).forEach(([file, content]) => (content === null ? fs.rmSync(path.join(retrieved, file)) : write(file, content)));

  const registry = new RegistryAccess(undefined, folder);
  const components = new MetadataResolver(registry).getComponentsFromPath(retrieved);
  await new MetadataConverter(registry).convert(components, 'source', { type: 'merge', mergeWith: [], defaultDirectory: path.join(folder, 'force-app') });
}

/** Whole profiles and permission sets as files. A project holds the names without the namespace of its own org */
function listAccessFiles({ reads, namespace }: Recording): Record<string, string> {
  const folders: Record<string, string> = { Profile: 'profiles', PermissionSet: 'permissionsets' };
  const found = Object.entries(reads).filter((entry): entry is [string, Record<string, unknown>] => entry[1] !== null);
  return Object.fromEntries(
    found.map(([key, { fullName: _fullName, ...tags }]) => {
      const [type, name] = key.replace(`${namespace}__`, '').split(':');
      const xml = buildMetadataXml(type, tags).replaceAll(`${namespace}__`, '');
      return [`${folders[type]}/${name}.${type.toLowerCase()}`, xml];
    })
  );
}
