import { isInactiveEntry } from '../metadata-utils/crudMetadataApi.js';
import { decodeName, normalizeKey } from '../utils/orgCompareUtils.js';
import { describeChangedProperty, LIST_KEYS, sortDeep } from './compareContent.js';
import { pairKeysInOtherCase } from './nameCase.js';
import type { CompareDetail } from './types.js';

export type Existence = 'source' | 'target' | 'both' | 'unknown';

export interface PermissionContext {
  type: 'Profile' | 'PermissionSet';
  sourceIsLocal: boolean;
  picked: boolean;
  onlyAccessPicked: boolean;
  isPickedItem(type: string, name: string): boolean;
  existence(type: string, name: string): Existence;
  // True for the two names of an item whose name has another case in the target
  isSameItem(type: string, sourceName: string, targetName: string): boolean;
}

export interface PermissionComparison {
  status: 'changed' | 'same';
  details: CompareDetail[];
  notInSource: number;
  // Differences that are not in the details
  unlistedEntries: number;
  // Entries that give access to an item of one side only, by normalizeKey
  accessByItem: Map<string, number>;
}

type Entry = Record<string, unknown>;

const LAYOUTS_TAG = 'layoutAssignments';

// Metadata type of the item that the entries of a list are about
const ITEM_TYPES: Record<string, string> = {
  applicationVisibilities: 'CustomApplication',
  classAccesses: 'ApexClass',
  fieldPermissions: 'CustomField',
  flowAccesses: 'Flow',
  objectPermissions: 'CustomObject',
  pageAccesses: 'ApexPage',
  recordTypeVisibilities: 'RecordType',
  tabSettings: 'CustomTab',
  tabVisibilities: 'CustomTab',
};

/** The types of the items that the entries of a profile or a permission set give access to */
export const TYPES_WITH_ACCESS = [...Object.values(ITEM_TYPES), 'Layout'];

// In the order of the texts
const RIGHT_TEXTS: Record<string, string> = {
  enabled: 'on',
  visible: 'on',
  default: 'default',
  personAccountDefault: 'person account default',
  readable: 'read',
  allowRead: 'read',
  allowCreate: 'create',
  editable: 'edit',
  allowEdit: 'edit',
  allowDelete: 'delete',
  viewAllRecords: 'view all',
  modifyAllRecords: 'modify all',
  viewAllFields: 'view all fields',
};

// Hidden in a Profile, None in a Permission Set
const TAB_VISIBILITIES_WITHOUT_ACCESS = ['Hidden', 'None'];

// The rights on data come first in the differences, what only opens a screen last
const FIRST_KINDS = ['fieldPermissions', 'objectPermissions'];
const LAST_KINDS = ['applicationVisibilities', 'pageAccesses', 'tabSettings', 'tabVisibilities'];

const NAME_OR_XML_ATTRIBUTE = /^(fullName$|[@#$])/;

/** source and target hold the tags of the component, without its root tag */
export function comparePermissions(source: any, target: any, context: PermissionContext): PermissionComparison {
  const comparison: PermissionComparison = { status: 'same', details: [], notInSource: 0, unlistedEntries: 0, accessByItem: new Map() };
  for (const tag of new Set([...Object.keys(source), ...Object.keys(target)])) {
    if (NAME_OR_XML_ATTRIBUTE.test(tag)) {
      continue;
    }
    const sourceEntries = indexEntries(tag, source[tag]);
    const targetEntries = indexEntries(tag, target[tag]);
    if (sourceEntries && targetEntries) {
      const compare = tag === LAYOUTS_TAG ? compareLayoutAssignments : compareEntries;
      compare(tag, sourceEntries, withKeysOf(sourceEntries, targetEntries), context, comparison);
    } else {
      compareProperty(tag, source[tag], target[tag], context, comparison);
    }
  }
  comparison.details.sort((a, b) => rankOf(a) - rankOf(b));
  comparison.status = comparison.details.length + comparison.unlistedEntries > 0 ? 'changed' : 'same';
  return comparison;
}

function rankOf({ kind }: CompareDetail): number {
  return FIRST_KINDS.includes(kind) ? 0 : LAST_KINDS.includes(kind) ? 2 : 1;
}

function compareEntries(tag: string, sourceEntries: Map<string, Entry>, targetEntries: Map<string, Entry>, context: PermissionContext, comparison: PermissionComparison): void {
  const itemType = ITEM_TYPES[tag];
  for (const key of new Set([...sourceEntries.keys(), ...targetEntries.keys()])) {
    const sourceEntry = sourceEntries.get(key);
    const targetEntry = targetEntries.get(key);
    const entry = (sourceEntry ?? targetEntry) as Entry;
    const itemName = nameOf(tag, entry);
    const sourceGrants = grantsAccess(sourceEntry);
    const targetGrants = grantsAccess(targetEntry);
    // Deploying an explicit false revokes access. Between two orgs it equals an absent entry
    const [inSource, inTarget] = context.sourceIsLocal ? [sourceEntry, targetEntry] : [sourceGrants, targetGrants];
    if (itemType && isOnOneSide(context.existence(itemType, itemName), inSource, inTarget)) {
      if (sourceGrants || targetGrants) {
        countAccess(itemType, itemName, comparison);
      }
      continue;
    }
    const [sourceText, targetText] = [describeAccess(tag, sourceEntry), describeAccess(tag, targetEntry)];
    if ((!sourceGrants && !targetGrants) || sourceText === targetText) {
      continue;
    }
    if (!sourceEntry && isKeptByDeployment(context)) {
      comparison.notInSource++;
      continue;
    }
    const isAccessKind = itemType !== undefined || tag === 'userPermissions';
    const detail: CompareDetail = {
      kind: isAccessKind ? tag : 'property',
      key: isAccessKind ? itemName : `${tag}.${itemName}`,
      status: !targetGrants ? 'added' : !sourceGrants ? 'removed' : 'changed',
      source: sourceText,
      target: targetText,
    };
    addDifference(detail, itemType ? context.isPickedItem(itemType, itemName) : context.picked, context, comparison);
  }
}

/** An object and a record type have one layout, that a deployment replaces: the layout is the value */
function compareLayoutAssignments(tag: string, sourceEntries: Map<string, Entry>, targetEntries: Map<string, Entry>, context: PermissionContext, comparison: PermissionComparison): void {
  for (const key of new Set([...sourceEntries.keys(), ...targetEntries.keys()])) {
    const sourceEntry = sourceEntries.get(key);
    const targetEntry = targetEntries.get(key);
    const entries = [sourceEntry, targetEntry].filter((entry) => entry !== undefined);
    const recordType = entries[0].recordType ? String(entries[0].recordType) : null;
    const layouts = entries.map((entry) => String(entry.layout));
    if (entries.length === 2 && (decodeName(layouts[0]) === decodeName(layouts[1]) || context.isSameItem('Layout', layouts[0], layouts[1]))) {
      continue;
    }
    const layoutsOnOneSide = entries
      .filter((entry) => isOnOneSide(context.existence('Layout', String(entry.layout)), entry === sourceEntry, entry === targetEntry))
      .map((entry) => String(entry.layout));
    const isRecordTypeOnOneSide = recordType !== null && isOnOneSide(context.existence('RecordType', recordType), sourceEntry, targetEntry);
    const isEveryLayoutPlaced = layouts.every((layout) => layoutsOnOneSide.includes(layout) || context.existence('Layout', layout) === 'both');
    if (isRecordTypeOnOneSide || (layoutsOnOneSide.length > 0 && isEveryLayoutPlaced)) {
      layoutsOnOneSide.forEach((layout) => countAccess('Layout', layout, comparison));
      if (isRecordTypeOnOneSide) {
        countAccess('RecordType', recordType, comparison);
      }
      continue;
    }
    if (!sourceEntry && isKeptByDeployment(context)) {
      comparison.notInSource++;
      continue;
    }
    const detail: CompareDetail = {
      kind: tag,
      key: recordType ?? layoutObject(entries[0]),
      status: !targetEntry ? 'added' : !sourceEntry ? 'removed' : 'changed',
      source: sourceEntry ? decodeName(String(sourceEntry.layout)) : 'none',
      target: targetEntry ? decodeName(String(targetEntry.layout)) : 'none',
    };
    const isPicked = layouts.some((layout) => context.isPickedItem('Layout', layout)) || (recordType !== null && context.isPickedItem('RecordType', recordType));
    addDifference(detail, isPicked, context, comparison);
  }
}

// An entry on the side said not to have the item is evidence that it may be there: a project does not track every item
function isOnOneSide(existence: Existence, inSource: unknown, inTarget: unknown): boolean {
  return (existence === 'source' && !inTarget) || (existence === 'target' && !inSource);
}

function countAccess(type: string, name: string, comparison: PermissionComparison): void {
  const itemKey = normalizeKey(type, name);
  comparison.accessByItem.set(itemKey, (comparison.accessByItem.get(itemKey) ?? 0) + 1);
}

function compareProperty(tag: string, source: unknown, target: unknown, context: PermissionContext, comparison: PermissionComparison): void {
  // A list with a key comes here when its entries are repeated: one that grants nothing can undo the other
  const keepEveryEntry = keyTagOf(tag) !== undefined;
  const [sourceText, targetText] = [toComparableText(source, keepEveryEntry), toComparableText(target, keepEveryEntry)];
  if (sourceText === targetText) {
    return;
  }
  if (isAbsent(source) && isKeptByDeployment(context)) {
    comparison.notInSource++;
    return;
  }
  addDifference(describeChangedProperty(tag, sourceText, targetText), context.picked, context, comparison);
}

function addDifference(detail: CompareDetail, isPicked: boolean, context: PermissionContext, comparison: PermissionComparison): void {
  if (isPicked || context.onlyAccessPicked) {
    comparison.details.push(detail);
  } else {
    comparison.unlistedEntries++;
  }
}

// Deploying a Profile leaves alone what its file does not list, deploying a Permission Set removes it
function isKeptByDeployment(context: PermissionContext): boolean {
  return context.sourceIsLocal && context.type === 'Profile';
}

/** Null when the entries can not be told apart: the list is then compared as a whole */
function indexEntries(tag: string, value: unknown): Map<string, Entry> | null {
  const keyTag = keyTagOf(tag);
  const entries = toList(value) as Entry[];
  if (!keyTag || !entries.every((entry) => typeof entry?.[keyTag] === 'string')) {
    return null;
  }
  const entriesByKey = new Map(entries.map((entry) => [entryKey(tag, entry), entry]));
  return entriesByKey.size === entries.length ? entriesByKey : null;
}

function keyTagOf(tag: string): string | undefined {
  return tag === LAYOUTS_TAG ? 'layout' : LIST_KEYS[tag];
}

// Salesforce ignores the case of names: access to LcCase and to LCCASE is the same access
function withKeysOf(sourceEntries: Map<string, Entry>, targetEntries: Map<string, Entry>): Map<string, Entry> {
  const sourceKeys = new Map([...pairKeysInOtherCase([...sourceEntries.keys()], [...targetEntries.keys()])].map(([sourceKey, targetKey]) => [targetKey, sourceKey]));
  return new Map([...targetEntries].map(([key, entry]) => [sourceKeys.get(key) ?? key, entry]));
}

// The object is needed beside the record type: Case.Support has a layout of Case and one of CaseClose
function entryKey(tag: string, entry: Entry): string {
  return tag === LAYOUTS_TAG ? `${layoutObject(entry)}:${entry.recordType ?? ''}` : decodeName(nameOf(tag, entry));
}

function nameOf(tag: string, entry: Entry): string {
  return String(entry[keyTagOf(tag) as string]);
}

function layoutObject(entry: Entry): string {
  return decodeName(String(entry.layout)).split('-')[0];
}

function grantsAccess(entry: Entry | undefined): boolean {
  return entry !== undefined && !isInactiveEntry(entry) && !TAB_VISIBILITIES_WITHOUT_ACCESS.includes(String(entry.visibility));
}

function describeAccess(tag: string, entry: Entry | undefined): string {
  if (!entry || !grantsAccess(entry)) {
    return entry && ('enabled' in entry || 'visible' in entry) ? 'off' : 'none';
  }
  const knownRights = Object.keys(RIGHT_TEXTS).filter((right) => String(entry[right]) === 'true');
  // A right added by a later API version must not be hidden
  const otherValues = Object.keys(entry)
    .filter((name) => !(name in RIGHT_TEXTS) && name !== keyTagOf(tag) && String(entry[name]) !== 'false')
    .sort()
    .map((name) => (String(entry[name]) === 'true' ? name : String(entry[name])));
  return [...knownRights.map((right) => RIGHT_TEXTS[right]), ...otherValues].join(', ') || 'on';
}

/** The same text whatever the order of the entries and of their tags, undefined without any value */
function toComparableText(value: unknown, keepEveryEntry: boolean): string | undefined {
  if (isAbsent(value) || value === '') {
    return undefined;
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  // Only "enabled" is a right for sure: a login flow has another boolean, and applies when it is false
  const grantsNothing = (entry: unknown) => isInactiveEntry(entry) && 'enabled' in (entry as Entry);
  const entries = toList(value).filter((entry) => keepEveryEntry || !grantsNothing(entry));
  return entries.length > 0 ? JSON.stringify(sortDeep(entries)) : undefined;
}

function isAbsent(value: unknown): value is null | undefined {
  return value === undefined || value === null;
}

function toList(value: unknown): unknown[] {
  return isAbsent(value) ? [] : [value].flat();
}
