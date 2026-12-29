// Rules that hold for any pair of orgs. Each one gives the list of what breaks it, in plain words:
// the unit tests run them on the recordings, and check-rules.ts of the org-compare scenario on two real orgs.
import AdmZip from 'adm-zip';
import { COMPARE_GROUPS } from '../../../../src/common/orgCompare/picks.js';
import type { CompareDetail, CompareItem, CompareResult, CompareStatus } from '../../../../src/common/orgCompare/types.js';
import { listRecordedItems, toBuffer, type Recording } from './recording.js';

export interface KnownExceptions {
  // Items that the orgs list and never return, or types that they can not list, such as "ListView:Account.Mine"
  notCompared?: string[];
  // Items whose content only has another order, which means nothing for them
  otherOrder?: string[];
}

/** What no org can do better: items that Salesforce lists and never returns, and clean rules that each org gives in its own order */
export const KNOWN_EXCEPTIONS: Required<KnownExceptions> = {
  notCompared: ['ListView:Customer.All_Customers', 'ListView:DelegatedAccount.All_External_Managed_Accounts', 'ListView:DelegatedAccount.My_External_Managed_Accounts', 'MatchingRule:Account.Standard_Account_Match_Rule_v1_0'],
  otherOrder: ['CleanDataService:DataCloudGeoLocation'],
};

type Entry = Record<string, unknown>;

interface EntryDifference {
  tag: string;
  // Null for a setting of the profile itself, or for entries without a name
  item: string | null;
  source: string;
  target: string;
  // The rights that each side gives, in the words of a detail. Undefined when the detail must give the text itself
  rights?: [string[], string[]];
}

const PERMISSION_TYPES = ['Profile', 'PermissionSet'];
const MIRRORED: Partial<Record<string, string>> = { added: 'removed', removed: 'added' };
const ZIP_SIGNATURE = 'PK\u0003\u0004';

// The tag that names an entry of a profile or a permission set
const ENTRY_NAMES: Record<string, string> = {
  applicationVisibilities: 'application',
  classAccesses: 'apexClass',
  customMetadataTypeAccesses: 'name',
  customPermissions: 'name',
  customSettingAccesses: 'name',
  fieldPermissions: 'field',
  flowAccesses: 'flow',
  objectPermissions: 'object',
  pageAccesses: 'apexPage',
  recordTypeVisibilities: 'recordType',
  tabSettings: 'tab',
  tabVisibilities: 'tab',
  userPermissions: 'name',
};

// How a detail names the rights of an entry
const RIGHT_WORDS: Record<string, string> = {
  allowCreate: 'create',
  allowDelete: 'delete',
  allowEdit: 'edit',
  allowRead: 'read',
  editable: 'edit',
  enabled: 'on',
  modifyAllRecords: 'modify all',
  personAccountDefault: 'person account default',
  readable: 'read',
  viewAllFields: 'view all fields',
  viewAllRecords: 'view all',
  visible: 'on',
};

/** An org compared with a copy of itself: no difference, and nothing left out beyond what is known */
export function checkIdenticalSides(result: CompareResult, known: KnownExceptions = {}): string[] {
  const differences = result.items.filter((item) => ['added', 'changed', 'removed'].includes(item.status)).map((item) => `${nameOf(item)} is ${item.status} between two copies of the same org: ${item.description}`);
  const leftOut = result.items.filter((item) => item.status === 'notCompared' && !known.notCompared?.includes(nameOf(item))).map((item) => `${nameOf(item)} was not compared between two copies of the same org: ${item.reason}`);
  return [...differences, ...leftOut, ...(result.summary.same === 0 ? ['Nothing was compared'] : [])];
}

/** The same comparison the other way round: the same items, with the two sides exchanged and nothing else changed */
export function checkSwappedSides(result: CompareResult, swapped: CompareResult): string[] {
  const expected = new Map(result.items.map((item) => describeForMirror(item, true)));
  const actual = new Map(swapped.items.map((item) => describeForMirror(item, false)));
  return [...new Set([...expected.keys(), ...actual.keys()])]
    .filter((key) => expected.get(key) !== actual.get(key))
    .map((key) => `${key} is not the mirror of itself when the sides are swapped. Expected: ${expected.get(key) ?? 'no row'}. Found: ${actual.get(key) ?? 'no row'}`);
}

/** Every row has its words and its group, counts at least the details that it lists, and opens the files that it names first */
export function checkScreenFields(result: CompareResult): string[] {
  const groups = COMPARE_GROUPS.map(({ id }) => id);
  return result.items.flatMap((item) => {
    const { typeLabel, group = '', statusLabel, detailCount = -1, files, details } = item;
    const problems = {
      'has no name for its type': !typeLabel,
      'has no known group': !groups.includes(group),
      'has no words for its status': !statusLabel,
      'counts fewer differences than it lists': detailCount < details.length,
      'has no list of files': !files,
      'does not open its first files': !!files?.length && (files[0].source !== item.sourceFile || files[0].target !== item.targetFile),
      'lists the same pair of files twice': new Set(files?.map((pair) => JSON.stringify(pair))).size !== (files?.length ?? 0),
    };
    return Object.entries(problems).filter(([, isBroken]) => isBroken).map(([problem]) => `${nameOf(item)} ${problem}`);
  });
}

/** Every difference between the raw answers of the two orgs has a row, and every row has a difference. The result must include the identical items */
export function checkRawDifferences(source: Recording, target: Recording, result: CompareResult, known: KnownExceptions = {}): string[] {
  return [...checkFiles(source, target, result, known), ...checkPermissions(source, target, result)];
}

function checkFiles(source: Recording, target: Recording, result: CompareResult, known: KnownExceptions): string[] {
  const [sourceItems, targetItems] = [readRawItems(source), readRawItems(target)];
  const rows = new Map(result.items.filter((item) => !PERMISSION_TYPES.includes(item.type)).map((item) => [nameOf(item), item]));
  const rowsByTargetName = new Map([...rows.values()].filter((item) => item.targetName).map((item) => [`${item.type}:${item.targetName}`, item]));
  const problems: string[] = [];
  const explained = new Set<CompareItem>();
  const listed = new Set([source, target].flatMap(listNames));
  // A parent that was only returned with one of its parts was not compared
  const hasOwnRow = (name: string) => listed.has(name) || (name.startsWith('CustomField:') && rows.has(name.replace('CustomField:', 'CustomObject:').split('.')[0]));
  for (const name of new Set([...sourceItems.keys(), ...targetItems.keys()])) {
    const row = rows.get(name) ?? rowsByTargetName.get(name);
    if (!row) {
      const isSame = sourceItems.get(name)?.text === targetItems.get(name)?.text;
      if (!isSame || hasOwnRow(name)) {
        problems.push(isSame ? `${name} is the same in both orgs, and has no row` : `The files of ${name} differ, and no row says it`);
      }
      continue;
    }
    explained.add(row);
    const [inSource, inTarget] = [sourceItems.get(nameOf(row)), targetItems.get(`${row.type}:${row.targetName ?? row.name}`)];
    const expected = expectedStatus(inSource?.text, inTarget?.text, row, known);
    if (row.status !== expected && !(row.status === 'notCompared' && known.notCompared?.includes(nameOf(row)))) {
      problems.push(`${nameOf(row)} should be ${expected} according to its files, and its row says ${row.status}: ${row.description}`);
    }
    if (inSource && inTarget && row.status === 'changed') {
      problems.push(...checkSettings(row, inSource.tags, inTarget.tags));
    }
  }
  for (const row of [...rows.values()].filter((item) => !explained.has(item) && item.status !== 'notCompared')) {
    problems.push(`${nameOf(row)} is ${row.status}, and no org returned a file for it`);
  }
  return problems;
}

/** The details of an item against the settings of its two files: the right setting, with the value of the right side */
function checkSettings(row: CompareItem, source: Entry, target: Entry): string[] {
  const problems: string[] = [];
  if (row.details.length === 0 && !row.contentDiffers) {
    problems.push(`${nameOf(row)} is changed, and nothing says what differs`);
  }
  for (const detail of row.details) {
    const isName = detail.kind === 'name';
    const [inSource, inTarget] = isName ? [row.name, row.targetName] : [source, target].map((tags) => readSetting(tags, detail.key));
    const status = inSource === undefined ? 'removed' : inTarget === undefined ? 'added' : 'changed';
    const isSimple = [inSource, inTarget].every((value) => value === undefined || typeof value === 'string');
    const isRight = isSimple ? givesText(detail.source, inSource, inTarget) && givesText(detail.target, inTarget, inSource) : detail.source === null && detail.target === null;
    if (JSON.stringify(inSource) === JSON.stringify(inTarget)) {
      problems.push(`${nameOf(row)} says that ${detail.key} differs, and both files have the same`);
    } else if (detail.status !== status || !isRight) {
      problems.push(`${nameOf(row)} says that ${detail.key} is ${detail.status}, ${detail.source} / ${detail.target}. The files say ${status}, ${JSON.stringify(inSource)} / ${JSON.stringify(inTarget)}`);
    }
  }
  return problems;
}

/** The value of a setting such as "label" or "valueSet.restricted", undefined for an empty tag */
function readSetting(tags: Entry, key: string): unknown {
  const value = key.split('.').reduce<unknown>((parent, tag) => (typeof parent === 'object' && parent !== null ? (parent as Entry)[tag] : undefined), tags);
  return value === '' ? undefined : value;
}

/** A long text is cut around its first difference: the part that is shown must be of this side, and not of the other one */
function givesText(shown: string | null, value: unknown, otherValue: unknown): boolean {
  if (shown === null || value === undefined) {
    return shown === null && value === undefined;
  }
  const text = String(value).trim();
  const part = shown.replace(/^\.\.\.|\.\.\.$/g, '');
  return shown === text || (part !== shown && text.includes(part) && !String(otherValue).includes(part));
}

function expectedStatus(source: string | undefined, target: string | undefined, row: CompareItem, known: KnownExceptions): CompareStatus {
  if (source === undefined || target === undefined) {
    return target === undefined ? 'added' : 'removed';
  }
  if (source === target && !row.targetName) {
    return 'same';
  }
  return known.otherOrder?.includes(nameOf(row)) && sortedText(source) === sortedText(target) ? 'same' : 'changed';
}

function checkPermissions(source: Recording, target: Recording, result: CompareResult): string[] {
  const rows = new Map(result.items.map((item) => [nameOf(item), item]));
  const onOneSide = result.items.filter((item) => item.status === 'added' || item.status === 'removed');
  const [sourceReads, targetReads] = [readPermissions(source), readPermissions(target)];
  const problems: string[] = [];
  for (const name of new Set([...sourceReads.keys(), ...targetReads.keys()])) {
    const [sourceTags, targetTags, row] = [sourceReads.get(name), targetReads.get(name), rows.get(name)];
    if (!row || !sourceTags || !targetTags) {
      const expected = sourceTags ? 'added' : 'removed';
      if (row?.status !== expected && (sourceTags || targetTags)) {
        problems.push(`${name} should be ${expected}, and its row says ${row?.status ?? 'nothing'}`);
      }
      continue;
    }
    const differences = compareEntries(sourceTags, targetTags);
    const isDetail = (difference: EntryDifference, detail: CompareDetail) => detail.kind === difference.tag ? detail.key === difference.item : detail.key === difference.tag || detail.key === `${difference.tag}.${difference.item}`;
    const isToldByItem = ({ item, source: sourceText, target: targetText }: EntryDifference) =>
      onOneSide.some((other) => (other.accessChangedIn ?? []).some((holder) => nameOf(holder) === name) && [item, sourceText, targetText].some((text) => text?.toLowerCase() === other.name.toLowerCase()));
    const untold = differences.filter((candidate) => !row.details.some((detail) => isDetail(candidate, detail)) && !isToldByItem(candidate));
    for (const difference of differences) {
      const wrong = row.details.find((detail) => isDetail(difference, detail) && !isRightWay(difference, detail));
      if (wrong) {
        problems.push(`${name} says ${wrong.source} / ${wrong.target} (${wrong.status}) for ${wrong.key}, and the orgs answered ${difference.source || 'nothing'} / ${difference.target || 'nothing'}`);
      }
    }
    // The access to items that were not picked is only counted
    if (untold.length !== (row.unlistedEntries ?? 0)) {
      const texts = untold.map(({ tag, item, source: sourceText, target: targetText }) => `${tag} ${item ?? ''} (${sourceText} / ${targetText})`);
      problems.push(`${name} counts ${row.unlistedEntries ?? 0} differences that it does not show, and there are ${untold.length}: ${texts.join(', ')}`);
    }
    for (const detail of row.details.filter((candidate) => !differences.some((difference) => isDetail(difference, candidate)))) {
      problems.push(`${name} says that ${detail.key} differs, and both orgs answered the same`);
    }
  }
  return problems;
}

/** Each side of a detail gives what this side answered */
function isRightWay({ source, target, rights }: EntryDifference, detail: CompareDetail): boolean {
  const status = !target ? 'added' : !source ? 'removed' : 'changed';
  if (detail.status !== status) {
    return false;
  }
  if (rights) {
    const readRights = (text: string | null) => (text === null || ['none', 'off'].includes(text) ? [] : text.split(', ').sort());
    return JSON.stringify([readRights(detail.source), readRights(detail.target)]) === JSON.stringify(rights);
  }
  // A layout has a word for none, a setting has no value at all
  const shown = [detail.source, detail.target].map((text) => (detail.kind === 'layoutAssignments' && text === 'none' ? null : text));
  return givesText(shown[0], source || undefined, target) && givesText(shown[1], target || undefined, source);
}

function compareEntries(source: Entry, target: Entry): EntryDifference[] {
  return [...new Set([...Object.keys(source), ...Object.keys(target)])]
    .filter((tag) => tag !== 'fullName')
    .flatMap((tag) => {
      const [sourceEntries, targetEntries] = [readEntries(tag, source[tag]), readEntries(tag, target[tag])];
      return [...new Set([...sourceEntries.keys(), ...targetEntries.keys()])]
        .filter((key) => (sourceEntries.get(key)?.text ?? '') !== (targetEntries.get(key)?.text ?? ''))
        .map((key) => ({ tag, item: (sourceEntries.get(key) ?? targetEntries.get(key))?.item ?? null, source: sourceEntries.get(key)?.text ?? '', target: targetEntries.get(key)?.text ?? '', ...(tag in ENTRY_NAMES ? { rights: [sourceEntries.get(key)?.rights ?? [], targetEntries.get(key)?.rights ?? []] as [string[], string[]] } : {}) }));
    });
}

/** What each entry gives, by the name of its item in lower case. An entry that gives nothing is the same as none */
function readEntries(tag: string, value: unknown): Map<string, { item: string | null; text: string; rights?: string[] }> {
  const entries = (value === undefined || value === null ? [] : [value].flat()) as Entry[];
  if (tag === 'layoutAssignments') {
    return new Map(entries.map((entry) => {
      const layout = decodeURIComponentOrKeep(String(entry.layout));
      const object = layout.split('-')[0];
      return [`${object}:${entry.recordType ?? ''}`.toLowerCase(), { item: String(entry.recordType ?? object), text: layout }];
    }));
  }
  if (!(tag in ENTRY_NAMES)) {
    return new Map(entries.length === 0 || value === '' ? [] : [['', { item: null, text: entries.some((entry) => typeof entry === 'object') ? sortedText(JSON.stringify(entries)) : String(value) }]]);
  }
  return new Map(
    entries.map((entry) => {
      const item = String(entry[ENTRY_NAMES[tag]]);
      const given = Object.entries(entry).filter(([name, text]) => name !== ENTRY_NAMES[tag] && !['false', 'Hidden', 'None'].includes(String(text)));
      return [item.toLowerCase(), { item, text: given.map(([name, text]) => `${name}=${text}`).sort().join(', '), rights: given.map(([name, text]) => (String(text) === 'true' ? RIGHT_WORDS[name] ?? name : String(text))).sort() }];
    })
  );
}

/** The items that a listing gave, without those that only hold other items */
function listNames({ lists }: Recording): string[] {
  return Object.entries(lists).flatMap(([call, answer]) => {
    const [type] = call.split(':');
    const isHolder = type.endsWith('Folder') || ['CustomLabels', 'MatchingRules'].includes(type);
    const records = 'result' in answer && !isHolder ? ([answer.result ?? []].flat() as { fullName: string }[]) : [];
    return records.map(({ fullName }) => `${type}:${withoutExtension(type, decodeURIComponentOrKeep(fullName))}`);
  });
}

// A listing gives a document with its extension, a file does not
function withoutExtension(type: string, name: string): string {
  return type === 'Document' ? name.replace(/\.[^/]*$/, '') : name;
}

function readPermissions({ reads, namespace }: Recording): Map<string, Entry> {
  const withoutNamespace = (text: string) => (namespace ? text.replace(new RegExp(`\\b${namespace}__`, 'g'), '') : text);
  return new Map(
    Object.entries(reads)
      .filter(([, tags]) => tags !== null)
      .map(([name, tags]) => [withoutNamespace(decodeURIComponentOrKeep(name)), JSON.parse(withoutNamespace(JSON.stringify(tags)))])
  );
}

/** The content of each item that a retrieve returned, as a text that can be compared, children apart from their parent */
function readRawItems(recording: Recording): Map<string, { text: string; tags: Entry }> {
  return new Map(
    listRecordedItems(recording).map((item) => {
      const contents = item.tag ? [] : item.files.filter((file) => !/-meta\.xml$/.test(file) && item.files.length > 1);
      // Two spellings of the same name must not look like two files
      const nameInPath = item.name.split('/').pop()!.toLowerCase();
      const texts = contents.map((file) => [file.split('/').pop()!.toLowerCase().replace(nameInPath, ''), readContent(toBuffer(recording.files[file]))]);
      const tags = toComparableTags(item.tags);
      return [nameOf(item), { text: JSON.stringify([tags, texts]), tags }];
    })
  );
}

/** Without the indentation of the file, the attributes that give the format, and the empty tags of the item itself */
function toComparableTags(tags: Entry): Entry {
  const withoutIndentation = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(withoutIndentation);
    }
    if (typeof value === 'object' && value !== null) {
      const names = Object.keys(value);
      const hasTags = names.some((name) => name !== '#text' && !name.startsWith('@_'));
      return Object.fromEntries(Object.entries(value).filter(([name, entry]) => !name.startsWith('@_xmlns') && !(name === '#text' && (hasTags || String(entry).trim() === ''))).map(([name, entry]) => [name, withoutIndentation(entry)]));
    }
    return typeof value === 'string' ? value.replace(/\r\n/g, '\n') : value;
  };
  const kept = Object.entries(withoutIndentation(tags) as Entry).filter(([, value]) => value !== '' && !isNil(value));
  return Object.fromEntries(kept);
}

function isNil(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as Entry)['@_xsi:nil'] === 'true';
}

function readContent(content: Buffer): string {
  if (content.toString('latin1', 0, 4) !== ZIP_SIGNATURE) {
    return content.toString('utf8').replace(/\r\n/g, '\n').trimEnd();
  }
  const entries = new AdmZip(content).getEntries().filter((entry) => !entry.isDirectory);
  return JSON.stringify(entries.map((entry) => [entry.entryName, entry.getData().toString('base64')]).sort());
}

function sortedText(text: string): string {
  const sortDeep = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(sortDeep).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    }
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, entry]) => [name, sortDeep(entry)]));
    }
    return String(value);
  };
  return JSON.stringify(sortDeep(JSON.parse(text)));
}

function describeForMirror(item: CompareItem, mirror: boolean): [string, string] {
  const statusOf = (status: string) => (mirror ? MIRRORED[status] ?? status : status);
  const sides = <T>(source: T, target: T): T[] => (mirror ? [target, source] : [source, target]);
  const [name, targetName] = sides(item.name, item.targetName ?? item.name);
  const details = item.details.map((detail) => {
    const { kind, status, source, target, otherOrderOnly, otherOrderInside } = detail;
    // An entry about an item with two spellings has the one of the source
    return JSON.stringify({ kind, key: detail.key.toLowerCase(), status: statusOf(status), sides: sides(source, target), otherOrderOnly, otherOrderInside });
  });
  const { apiVersionOnly, contentDiffers, nameCaseOnly, accessChanges, unlistedEntries, detailCount, group, typeLabel } = item;
  const holders = (item.accessChangedIn ?? []).map(nameOf).sort();
  const reason = item.reason?.split('\n').sort();
  return [`${item.type}:${name}`, JSON.stringify({ targetName, status: statusOf(item.status), details: details.sort(), apiVersionOnly, contentDiffers, nameCaseOnly, accessChanges, holders, unlistedEntries, detailCount, group, typeLabel, children: item.childrenNotCompared?.slice().sort(), reason })];
}

function nameOf({ type, name }: { type: string; name: string }): string {
  return `${type}:${name}`;
}

function decodeURIComponentOrKeep(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
