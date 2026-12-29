import { ComponentSet, RegistryAccess, registry as standardRegistry, VirtualTreeContainer, type SourceComponent, type VirtualDirectory } from '@salesforce/source-deploy-retrieve';
import AdmZip from 'adm-zip';
import { XMLParser } from 'fast-xml-parser';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { decodeName } from '../../../../src/common/utils/orgCompareUtils.js';

/** A file of a retrieve. Text is kept as text so that a change can be reviewed */
export type RecordedFile = string | { base64: string };

/** What Salesforce answered to a call: a result or an error */
export type RecordedAnswer = { result: unknown } | { error: { name?: string; errorCode?: string; message: string } };

/** What one org answered to the calls of a comparison, at the level of the Metadata API */
export interface Recording {
  namespace: string | null;
  apiVersion: string;
  // Names of the types that describeMetadata gives
  describedTypes: string[];
  // Answers of listMetadata, by type, or by type and folder such as "Report:LcFolder"
  lists: Record<string, RecordedAnswer>;
  // Answers of readMetadata for whole profiles and permission sets, by type and name. Null when the org has none
  reads: Record<string, Record<string, unknown> | null>;
  // The files of a retrieve, in the format of the Metadata API and without the "unpackaged" folder
  files: Record<string, RecordedFile>;
  // The problems Salesforce attached to that retrieve
  messages: { fileName: string; problem: string }[];
  // Items that were asked for, and about which Salesforce said nothing at all
  silent: string[];
}

// The files are only read from memory
const ROOT = path.resolve(path.sep, 'recording');
const XML_PARSER = new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: false, ignoreDeclaration: true, processEntities: { maxTotalExpansions: Infinity } as any });
export const STANDARD_REGISTRY = new RegistryAccess(standardRegistry);
export const RECORDINGS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../fixtures/org-compare');

export function readRecording(name: string): Recording {
  return JSON.parse(fs.readFileSync(path.join(RECORDINGS_DIR, `${name}.json`), 'utf8'));
}

export function toBuffer(file: RecordedFile): Buffer {
  return typeof file === 'string' ? Buffer.from(file, 'utf8') : Buffer.from(file.base64, 'base64');
}

export function toRecordedFile(content: Buffer): RecordedFile {
  const text = content.toString('utf8');
  return Buffer.from(text, 'utf8').equals(content) && !text.includes('\0') ? text : { base64: content.toString('base64') };
}

/** The archive that Salesforce sends for a retrieve */
export function zipFiles(files: Record<string, Buffer>): Buffer {
  const zip = new AdmZip();
  Object.entries(files).forEach(([file, content]) => zip.addFile(`unpackaged/${file}`, content));
  return zip.toBuffer();
}

export function unzipFiles(archive: Buffer): Record<string, Buffer> {
  const entries = new AdmZip(archive).getEntries().filter((entry) => !entry.isDirectory);
  return Object.fromEntries(entries.map((entry) => [entry.entryName.replace(/^unpackaged\//, ''), entry.getData()]));
}

/** An item in the files of a recording, on its own or inside the file of its parent */
export interface RecordedItem {
  type: string;
  name: string;
  // The files of the item, its XML file first. For a child, the file of its parent
  files: string[];
  // For a child: its tag and its name in the file of the parent
  tag?: string;
  nameInFile?: string;
  // The tags of the item, without those of its children
  tags: Record<string, unknown>;
}

export function listRecordedItems(recording: Pick<Recording, 'files'>): RecordedItem[] {
  return listComponents(recording).flatMap((component) => {
    const files = [...new Set([...(component.xml ? [component.xml] : []), ...component.walkContent().sort()])].map((file) => path.relative(ROOT, file).replace(/\\/g, '/'));
    const tags = component.xml ? readRootTags(toBuffer(recording.files[files[0]]).toString('utf8')) : {};
    const name = decodeName(component.fullName);
    const children: RecordedItem[] = [];
    for (const type of Object.values(component.type.children?.types ?? {}).filter((childType) => childType.isAddressable !== false)) {
      const tag = type.xmlElementName ?? type.directoryName;
      for (const child of [tags[tag] ?? []].flat() as Record<string, unknown>[]) {
        const nameInFile = String(child[type.uniqueIdElement ?? 'fullName']);
        children.push({ type: type.name, name: type.ignoreParentName ? nameInFile : `${name}.${nameInFile}`, files: [files[0]], tag, nameInFile, tags: child });
      }
      delete tags[tag];
    }
    return [{ type: component.type.name, name, files, tags }, ...children];
  });
}

function readRootTags(xml: string): Record<string, unknown> {
  const [root] = Object.entries<any>(XML_PARSER.parse(xml)).filter(([tag]) => tag !== '#text');
  return typeof root?.[1] === 'object' ? { ...root[1] } : {};
}

/** The items in the files of a recording, read by the library of the Salesforce CLI */
function listComponents({ files }: Pick<Recording, 'files'>): SourceComponent[] {
  const folders = new Map<string, VirtualDirectory>();
  const childrenOf = (folder: string) => {
    if (!folders.has(folder)) {
      folders.set(folder, { dirPath: folder, children: [] });
      if (path.dirname(folder) !== folder) {
        childrenOf(path.dirname(folder)).push(path.basename(folder));
      }
    }
    return folders.get(folder)!.children;
  };
  Object.entries(files).forEach(([file, content]) => childrenOf(path.dirname(path.join(ROOT, file))).push({ name: path.basename(file), data: toBuffer(content) }));
  return ComponentSet.fromSource({ fsPaths: [ROOT], registry: STANDARD_REGISTRY, tree: new VirtualTreeContainer([...folders.values()]) }).getSourceComponents().toArray();
}
