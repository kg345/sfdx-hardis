// Asks two orgs what a comparison asks them, and keeps the answers as they are, for the items of the scenario only
import { Org, type Connection } from '@salesforce/core';
import { RegistryAccess, registry as standardRegistry } from '@salesforce/source-deploy-retrieve';
import { cleanRecording, refuseIdentifiers } from '../../../../../../test/common/orgCompare/recorded/cleanRecording.js';
import { listItemsWithoutAnswer } from '../../../../../../test/common/orgCompare/recorded/replayedOrg.js';
import { toRecordedFile, unzipFiles, type RecordedAnswer, type Recording } from '../../../../../../test/common/orgCompare/recorded/recording.js';

interface RecordedOrg {
  connection: Connection;
  apiVersion: string;
  recording: Recording;
  // Names to replace, with what replaces them
  replacements: Map<string, string>;
  // Names of the org and of its users, which no recording may hold
  ownNames: string[];
}

const REGISTRY = new RegistryAccess(standardRegistry);
const NEUTRAL_NAMESPACE = 'acme';
const childTypesOf = (type: string) => Object.values(REGISTRY.getTypeByName(type).children?.types ?? {}).filter((child) => child.isAddressable !== false).map((child) => child.name);
const OBJECT_PARTS = childTypesOf('CustomObject');
const OWN_ITEMS = /(^|\/)lc/i;

/** What a comparison of the recorded items picks */
export const SCENARIO_PICKS = [
  ...['Account', 'Lc_Thing__c', 'Lc_Priv__c', 'Lc_Conf__mdt'].map((name) => `CustomObject:${name}`),
  ...['Workflow', 'SharingRules', 'ApexClass', 'ApexTrigger', 'AuraDefinitionBundle', 'CustomApplication', 'CustomLabel', 'CustomMetadata', 'CustomPermission', 'CustomTab', 'Flow', 'GlobalValueSet', 'Group', 'Layout', 'PermissionSetGroup', 'StaticResource'].map((type) => `${type}:Lc*`),
  ...['LightningComponentBundle:lc*', 'Report:LcFolder/*', 'Document:LcDocs/*', 'EmailTemplate:LcMail/*', 'CleanDataService:DataCloudGeoLocation', 'MatchingRules:Account', 'ListView:Customer.*', 'ListView:DelegatedAccount.*', 'PermissionSet:Lc*', 'Profile:Lc *', 'Profile:Minimum Access - Salesforce'],
];

/** The types that are recorded, and the items of each one: a listing without them would be thousands of lines */
const RECORDED_TYPES: Record<string, RegExp> = {
  ...Object.fromEntries(['CustomObject', ...OBJECT_PARTS].map((type) => [type, /^(Account|Lc_[^.]*)(\.|$)/])),
  ...Object.fromEntries(['Workflow', ...childTypesOf('Workflow'), 'SharingRules', ...childTypesOf('SharingRules')].map((type) => [type, OWN_ITEMS])),
  ...Object.fromEntries(
    ['ApexClass', 'ApexTrigger', 'AuraDefinitionBundle', 'CustomApplication', 'CustomLabel', 'CustomLabels', 'CustomMetadata', 'CustomPermission', 'CustomTab', 'Flow', 'GlobalValueSet', 'Group', 'Layout', 'LightningComponentBundle', 'PermissionSet', 'PermissionSetGroup', 'StaticResource'].map((type) => [type, OWN_ITEMS])
  ),
  // Some of the list views that Salesforce lists and never returns
  ListView: /^(Account|Customer|DelegatedAccount|Lc_[^.]*)\./,
  CleanDataService: /^DataCloudGeoLocation$/,
  CustomLabels: /^CustomLabels$/,
  MatchingRule: /^Account\./,
  MatchingRules: /^Account$/,
  // Every org has it, and gives it access to other apps
  Profile: /^(Lc .*|Minimum Access - Salesforce)$/,
};
const FOLDERS: Record<string, string[]> = { Report: ['ReportFolder'], EmailTemplate: ['EmailFolder', 'EmailTemplateFolder'], Document: ['DocumentFolder'] };
const UNFILED_FOLDER = 'unfiled$public';
const READ_TYPES = ['Profile', 'PermissionSet'];

const ENTRY_NAMES = ['application', 'apexClass', 'field', 'flow', 'object', 'apexPage', 'recordType', 'tab', 'name', 'layout'];
const SCENARIO_ENTRY = /(^|[^a-z])lc|^Account$/i;
// Of the entries that say the same in both orgs and are about no item of the scenario
const ENTRIES_KEPT_AS_SAMPLE = 5;

/** source and target are aliases. The recordings hold nothing that identifies the orgs */
export async function recordOrgs(source: string, target: string): Promise<[Recording, Recording]> {
  const orgs = await Promise.all([source, target].map(connect));
  const apiVersion = orgs.map((org) => org.apiVersion).sort((a, b) => Number(a) - Number(b))[0];
  orgs.forEach(({ connection, recording }) => {
    connection.setApiVersion(apiVersion);
    recording.apiVersion = apiVersion;
  });
  await Promise.all(orgs.map(recordListings));
  // As the plugin does, each org is asked for the items of both
  const names = mergeNames(orgs.map(({ recording }) => listedNames(recording)));
  await Promise.all(orgs.map((org) => recordFiles(org, names)));
  await Promise.all(orgs.map((org) => recordReads(org, names)));
  trimReads(orgs.map((org) => org.recording));
  const [first, second] = orgs.map(({ recording, replacements }) => cleanRecording(recording, replacements));
  refuseIdentifiers([first, second], orgs.flatMap((org) => org.ownNames));
  return [first, second];
}

async function connect(alias: string): Promise<RecordedOrg> {
  const connection = (await Org.create({ aliasOrUsername: alias })).getConnection();
  const apiVersion = await connection.retrieveMaxApiVersion();
  const { NamespacePrefix: namespace, Name: name, PrimaryContact: contact } = await connection.singleRecordQuery<Record<string, string>>('SELECT NamespacePrefix, Name, PrimaryContact FROM Organization');
  const myDomain = new URL(connection.instanceUrl).hostname.split('.')[0];
  const replacements = new Map([[connection.getUsername() as string, 'removed'], [name, 'removed'], ...(namespace ? [[namespace, NEUTRAL_NAMESPACE] as [string, string]] : [])] as [string, string][]);
  const ownNames = [namespace, name, contact, myDomain, connection.getUsername(), ...(await readUserNames(connection))].filter((text): text is string => !!text);
  return { connection, apiVersion, replacements, ownNames, recording: { namespace, apiVersion, describedTypes: [], lists: {}, reads: {}, files: {}, messages: [], silent: [] } };
}

async function readUserNames(connection: Connection): Promise<string[]> {
  const { records } = await connection.query<Record<string, string | null>>('SELECT Username, Email, Name, FirstName, LastName, CommunityNickname FROM User');
  return records.flatMap(({ attributes: _attributes, ...names }) => Object.values(names)).filter((name): name is string => !!name);
}

async function recordListings({ connection, recording }: RecordedOrg): Promise<void> {
  const { metadataObjects } = await connection.metadata.describe(recording.apiVersion);
  recording.describedTypes = [metadataObjects].flat().map((described) => described.xmlName);
  const list = async (type: string, isKept: (name: string) => boolean, folder?: string) => {
    recording.lists[folder ? `${type}:${folder}` : type] = await recordAnswer(async () => {
      const answer: any = await connection.metadata.list([{ type, ...(folder ? { folder } : {}) }], recording.apiVersion);
      const keep = (record: any) => ({ fullName: record.fullName, fileName: record.fileName, type: record.type, ...(record.namespacePrefix === undefined ? {} : { namespacePrefix: record.namespacePrefix }) });
      return Array.isArray(answer) ? answer.filter((record) => isKept(record.fullName)).map(keep) : answer;
    });
  };
  for (const [type, pattern] of Object.entries(RECORDED_TYPES)) {
    await list(type, (name) => pattern.test(decode(name)));
  }
  for (const [type, folderTypes] of Object.entries(FOLDERS)) {
    for (const folderType of folderTypes) {
      await list(folderType, (name) => OWN_ITEMS.test(name) || name === UNFILED_FOLDER);
    }
    const folders = folderTypes.flatMap((folderType) => resultOf(recording.lists[folderType])).map((folder) => folder.fullName);
    for (const folder of new Set([UNFILED_FOLDER, ...folders])) {
      await list(type, (name) => OWN_ITEMS.test(name), folder);
    }
  }
}

async function recordAnswer(call: () => Promise<unknown>): Promise<RecordedAnswer> {
  try {
    return { result: (await call()) ?? null };
  } catch (error: any) {
    return { error: { name: error.name, errorCode: error.errorCode, message: error.message } };
  }
}

async function recordFiles({ connection, recording }: RecordedOrg, names: Map<string, Set<string>>): Promise<void> {
  const readByFiles = new Map([...names].filter(([type]) => !READ_TYPES.includes(type)));
  // The plugin asks for the object with each of its parts
  const objects = [...readByFiles].filter(([type]) => OBJECT_PARTS.includes(type)).flatMap(([, members]) => [...members].map((name) => name.split('.')[0]));
  readByFiles.set('CustomObject', new Set([...(readByFiles.get('CustomObject') ?? []), ...objects]));
  const asked = [...readByFiles].map(([type, members]) => ({ name: type, members: [...members] }));
  const { id } = await connection.metadata.retrieve({ apiVersion: recording.apiVersion, unpackaged: { types: asked, version: recording.apiVersion } } as any);
  let status: any;
  do {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    status = await connection.metadata.checkRetrieveStatus(id as string);
  } while (String(status.done) !== 'true');
  if (status.status !== 'Succeeded') {
    throw new Error(`The retrieve failed: ${status.errorMessage}`);
  }
  const { 'package.xml': _packageXml, ...files } = unzipFiles(Buffer.from(status.zipFile, 'base64'));
  recording.files = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([file, content]) => [file, toRecordedFile(content)]));
  recording.messages = [status.messages ?? []].flat().map(({ fileName, problem }: any) => ({ fileName, problem }));
  recording.silent = listItemsWithoutAnswer(recording, readByFiles);
}

async function recordReads({ connection, recording }: RecordedOrg, names: Map<string, Set<string>>): Promise<void> {
  for (const type of READ_TYPES) {
    for (const name of names.get(type) ?? []) {
      // The names that the plugin gives: with the namespace of the org for a permission set, and encoded
      const inOrg = type === 'PermissionSet' && recording.namespace ? `${recording.namespace}__${name}` : name;
      const asked = inOrg.replace(/[%<>:"/\\|?*.]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
      const [answer] = (await connection.metadata.read(type as any, [asked])) as any[];
      recording.reads[`${type}:${asked}`] = answer?.fullName ? { ...answer } : null;
    }
  }
}

/** A whole profile has thousands of entries. Both sides keep the same ones, so what differs does not change */
function trimReads(recordings: Recording[]): void {
  for (const name of new Set(recordings.flatMap(({ reads }) => Object.keys(reads)))) {
    const holders = recordings.map(({ reads }) => reads[name]).filter((tags) => tags !== null && tags !== undefined);
    for (const tag of new Set(holders.flatMap((tags) => Object.keys(tags)))) {
      const lists = holders.map((tags) => (Array.isArray(tags[tag]) ? (tags[tag] as Record<string, unknown>[]) : []));
      const texts = lists.map((entries) => new Set(entries.map((entry) => JSON.stringify(entry))));
      const common = lists[0]?.filter((entry) => texts.every((entries) => entries.has(JSON.stringify(entry))) && !SCENARIO_ENTRY.test(ENTRY_NAMES.map((key) => entry[key] ?? '').join(' '))) ?? [];
      const dropped = new Set(common.slice(ENTRIES_KEPT_AS_SAMPLE).map((entry) => JSON.stringify(entry)));
      holders.forEach((tags, index) => {
        if (lists[index].length > 0) {
          tags[tag] = lists[index].filter((entry) => !dropped.has(JSON.stringify(entry)));
        }
      });
    }
  }
}

function listedNames({ lists }: Recording): Map<string, Set<string>> {
  const names = new Map<string, Set<string>>();
  for (const [call, answer] of Object.entries(lists)) {
    const [type] = call.split(':');
    // A folder is retrieved as a member of the type that it holds
    const askedType = Object.entries(FOLDERS).find(([, folderTypes]) => folderTypes.includes(type))?.[0] ?? type;
    names.set(askedType, new Set([...(names.get(askedType) ?? []), ...resultOf(answer).map((record) => decode(record.fullName))]));
  }
  return names;
}

function mergeNames(sides: Map<string, Set<string>>[]): Map<string, Set<string>> {
  const merged = new Map<string, Set<string>>();
  sides.flatMap((side) => [...side]).forEach(([type, names]) => merged.set(type, new Set([...(merged.get(type) ?? []), ...names])));
  return new Map([...merged].filter(([, names]) => names.size > 0));
}

function resultOf(answer: RecordedAnswer): any[] {
  return 'result' in answer && Array.isArray(answer.result) ? answer.result : [];
}

function decode(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}
