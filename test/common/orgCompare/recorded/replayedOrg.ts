import { ComponentSetBuilder } from '@salesforce/source-deploy-retrieve';
import path from 'path';
import { createOrgReader } from '../../../../src/common/orgCompare/compareItems.js';
import type { ConnectedOrg, OrgCompareDependencies } from '../../../../src/common/orgCompare/runOrgCompare.js';
import { normalizeKey } from '../../../../src/common/utils/orgCompareUtils.js';
import { listRecordedItems, STANDARD_REGISTRY, toBuffer, zipFiles, type RecordedAnswer, type RecordedItem, type Recording } from './recording.js';

interface AskedType {
  name: string;
  members: string | string[];
}

/** Answers the calls of the Metadata API from a recording. Nothing of the plugin is replaced above that level */
export class ReplayedOrg {
  // Calls that the recording has no answer for: a test that makes some proves nothing
  public readonly missingAnswers: string[] = [];
  private readonly answersById = new Map<string, { zipFile: string; messages: Recording['messages'] }>();
  private items: Map<string, RecordedItem> | undefined;

  public constructor(private readonly recording: Recording, private readonly orgId: string) {}

  public connect(): ConnectedOrg {
    const { namespace, apiVersion } = this.recording;
    return { username: this.orgId, orgId: this.orgId, namespace, maxApiVersion: apiVersion, connection: this.connection() as any };
  }

  /** Does what "sf project retrieve start --json" does in the temporary project of the plugin, with the library of the CLI */
  public async retrieve(projectDir: string): Promise<any> {
    const output = path.join(projectDir, 'force-app');
    const components = await ComponentSetBuilder.build({ manifest: { manifestPath: path.join(projectDir, '..', 'retrieve-package.xml'), directoryPaths: [output] }, projectDir });
    const retrieve = await components.retrieve({ usernameOrConnection: this.connection() as any, output, merge: true, suppressEvents: true });
    const result = (await retrieve.pollStatus({ frequency: 1, timeout: 60 } as any)) as any;
    const { zipFile: _zipFile, ...response } = result.response;
    return { status: 0, result: { ...response, files: result.getFileResponses() } };
  }

  private connection() {
    const { apiVersion } = this.recording;
    return {
      version: apiVersion,
      getApiVersion: () => apiVersion,
      setApiVersion: (version: string) => version !== apiVersion && this.missingAnswers.push(`API version ${version}`),
      retrieveMaxApiVersion: async () => apiVersion,
      getAuthInfoFields: () => ({ orgId: this.orgId }),
      getUsername: () => this.orgId,
      metadata: {
        describe: async () => ({ metadataObjects: this.recording.describedTypes.map((xmlName) => ({ xmlName })) }),
        list: async ([{ type, folder }]: { type: string; folder?: string }[]) => this.replay(folder ? `${type}:${folder}` : type),
        read: async (type: string, names: string[]) => names.map((name) => this.replayRead(`${type}:${name}`)),
        retrieve: async (request: any) => ({ id: this.startRetrieve(request) }),
        checkRetrieveStatus: async (id: string) => ({ id, done: true, success: true, status: 'Succeeded', fileProperties: [], ...this.answersById.get(id) }),
      },
    };
  }

  private replay(call: string): unknown {
    const answer: RecordedAnswer | undefined = this.recording.lists[call];
    if (!answer) {
      this.missingAnswers.push(`list ${call}`);
      return [];
    }
    if ('error' in answer) {
      throw Object.assign(new Error(answer.error.message), answer.error);
    }
    return structuredClone(answer.result);
  }

  private replayRead(call: string): unknown {
    if (!(call in this.recording.reads)) {
      this.missingAnswers.push(`read ${call}`);
    }
    return structuredClone(this.recording.reads[call] ?? {});
  }

  private startRetrieve(request: any): string {
    const types: AskedType[] = [request.unpackaged?.types ?? []].flat();
    const asked = Object.fromEntries(types.map(({ name, members }) => [name, [members].flat()]));
    this.items = this.items ?? readRecordedItems(this.recording);
    const { items } = this;
    const files = new Set<string>();
    const partialFiles = new Map<string, Set<string>>();
    const messages: Recording['messages'] = [];
    for (const [type, name] of Object.entries(asked).flatMap(([typeName, names]) => names.map((name) => [typeName, name]))) {
      const item = findItem(items, type, name);
      const problems = this.recording.messages.filter(({ problem }) => isAbout(problem, type, name));
      messages.push(...problems);
      if (item?.tag) {
        const [file] = item.files;
        partialFiles.set(file, (partialFiles.get(file) ?? new Set()).add(`${item.tag}:${item.nameInFile}`));
      } else if (item) {
        item.files.forEach((file) => files.add(file));
      } else if (problems.length === 0 && !this.recording.silent.includes(`${type}:${name}`)) {
        this.missingAnswers.push(`retrieve ${type}:${name}`);
      }
    }
    const contents = Object.fromEntries([...files].map((file) => [file, toBuffer(this.recording.files[file])]));
    for (const [file, children] of partialFiles) {
      contents[file] = contents[file] ?? Buffer.from(keepChildren(String(this.recording.files[file]), children));
    }
    const id = `retrieve-${this.answersById.size}`;
    this.answersById.set(id, { zipFile: zipFiles({ ...contents, 'package.xml': Buffer.from('<Package/>') }).toString('base64'), messages });
    return id;
  }
}

/** The calls of the plugin to its orgs, by the names given to these orgs */
export function replayDependencies(orgs: Record<string, ReplayedOrg>): Partial<OrgCompareDependencies> {
  return {
    connect: async (label) => orgs[label].connect(),
    createReader: (options) => createOrgReader({ ...options, runners: { retrieve: (_command, projectDir) => orgs[options.label].retrieve(projectDir) } }),
  };
}

/** The items that a retrieve would ask for, and about which the recording has neither a file nor a message */
export function listItemsWithoutAnswer(recording: Recording, asked: Map<string, Iterable<string>>): string[] {
  const items = readRecordedItems(recording);
  const names = [...asked].flatMap(([type, members]) => [...members].map((name) => [type, name]));
  return names
    .filter(([type, name]) => !findItem(items, type, name) && !recording.messages.some(({ problem }) => isAbout(problem, type, name)))
    .map(([type, name]) => `${type}:${name}`);
}

function findItem(items: Map<string, RecordedItem>, type: string, name: string): RecordedItem | undefined {
  // Salesforce ignores the extension of a document
  if (type === 'Document' && /\.[^/]*$/.test(name)) {
    return findItem(items, type, name.replace(/\.[^/]*$/, ''));
  }
  return items.get(normalizeKey(type, name)) ?? items.get(normalizeKey(folderTypeOf(type), name));
}

function isAbout(problem: string, type: string, name: string): boolean {
  return [name, encodeURIComponent(name)].some((spelling) => problem.includes(`'${type}'`) && (problem.includes(`'${spelling}'`) || problem.includes(`'${spelling}/'`)));
}

// A folder is retrieved as a member of the type that it holds
function folderTypeOf(type: string): string {
  return STANDARD_REGISTRY.getTypeByName(type).folderType ? STANDARD_REGISTRY.getTypeByName(STANDARD_REGISTRY.getTypeByName(type).folderType as string).name : type;
}

function readRecordedItems(recording: Recording): Map<string, RecordedItem> {
  return new Map(listRecordedItems(recording).map((item) => [normalizeKey(item.type, item.name), item]));
}

/** Salesforce gives the file of a parent with only the children that were asked for */
function keepChildren(xml: string, children: Set<string>): string {
  const lines = xml.split('\n');
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const tag = /^ {4}<([^/>\s]+)>$/.exec(lines[index])?.[1];
    const end = tag ? lines.indexOf(`    </${tag}>`, index) : -1;
    if (end === -1) {
      kept.push(lines[index]);
      continue;
    }
    const block = lines.slice(index, end + 1);
    const name = /^ {8}<fullName>(.*)<\/fullName>$/m.exec(block.join('\n'))?.[1];
    if (children.has(`${tag}:${name}`)) {
      kept.push(...block);
    }
    index = end;
  }
  return kept.join('\n');
}
