import * as path from 'node:path';
import type { Connection } from '@salesforce/core';
import { ComponentSet, MetadataConverter, type RegistryAccess, type SourceComponent } from '@salesforce/source-deploy-retrieve';
import { crudReadMetadatas, type CrudMetadataOutcome } from '../metadata-utils/crudMetadataApi.js';
import fs from '../utils/fsUtils.js';
import { t } from '../utils/i18n.js';
import { decodeName, ITEM_XML_PARSER, normalizeKey, readItemXml } from '../utils/orgCompareUtils.js';
import { checkXmlFiles, LIST_KEYS, validateXmlFile } from './compareContent.js';
import { TYPES_COMPARED_ELSEWHERE } from './compareItems.js';
import { comparePermissions, TYPES_WITH_ACCESS, type Existence, type PermissionContext } from './comparePermissions.js';
import { readLocalComponents } from './localComponents.js';
import { matchItems, type MatchedItem } from './nameCase.js';
import { matchesPicks } from './picks.js';
import { reasonOnSide, safeErrorMessage } from './reasons.js';
import type { CompareDetail, CompareItem, CompareStatus, ItemListing, ListedItem, MetadataPick } from './types.js';

type Tags = Record<string, unknown>;
type PermissionRead = { state: 'found'; file: string; tags: Tags } | { state: 'absent' } | { state: 'failed'; reason: string };

/** Reads whole profiles and permission sets of one side, by normalizeKey */
export type PermissionReader = (items: ListedItem[]) => Promise<Map<string, PermissionRead>>;

export interface PermissionSide {
  label: string;
  listing: ItemListing;
  read: PermissionReader;
}

export interface OrgPermissionReadOptions {
  connection: Connection;
  components: { type: string; fullName: string }[];
  outputDir: string;
  registry: RegistryAccess;
  commandThis: any;
}

// Smaller calls sent side by side finish sooner: the time is per profile
const COMPONENTS_PER_CALL = 5;
const ONLY_ACCESS_TYPES = [...TYPES_COMPARED_ELSEWHERE, 'PermissionSetGroup', 'MutingPermissionSet'];
// Tags that hold the name of an item inside an entry, layouts and external credentials apart
const NAME_TAGS = [...Object.values(LIST_KEYS), 'agentName', 'content', 'dataCategoryGroup', 'externalDataSource', 'pageOrSobjectType', 'vfFlowPage'];
const EXISTENCE_BY_STATUS: Record<CompareStatus, Existence> = { added: 'source', removed: 'target', changed: 'both', same: 'both', notCompared: 'unknown' };

/** The API version is the one of the connection */
export function readOrgPermissions({ connection, components, outputDir, registry, commandThis }: OrgPermissionReadOptions): Promise<CrudMetadataOutcome> {
  return crudReadMetadatas({ conn: connection, componentSet: new ComponentSet(components, registry), outputDir, registry, chunkSizeOverride: COMPONENTS_PER_CALL, activeOnly: false, commandThis });
}

export function createOrgPermissionReader(
  options: Omit<OrgPermissionReadOptions, 'components'> & { namespace: string | null; readPermissions: typeof readOrgPermissions }
): PermissionReader {
  const { namespace, readPermissions, ...readOptions } = options;
  return async (items) => {
    const components = items.map((item) => ({ type: item.type, fullName: nameInFullRead(item, namespace) }));
    const { registry } = readOptions;
    let outcome: CrudMetadataOutcome;
    let written: SourceComponent[] = [];
    try {
      outcome = await readPermissions({ ...readOptions, components });
      if (outcome.successes.length > 0) {
        written = ComponentSet.fromSource({ fsPaths: [readOptions.outputDir], registry }).getSourceComponents().toArray();
      }
    } catch (error) {
      return new Map(items.map((item) => [keyOf(item), failed(error)]));
    }
    const results = new Map([...outcome.successes, ...outcome.failures].map((result) => [`${result.type}:${result.fullName}`, result]));
    const reads = new Map<string, PermissionRead>();
    for (const [index, item] of items.entries()) {
      const { type, fullName } = components[index];
      const result = results.get(`${type}:${fullName}`);
      const found = written.filter((component) => keyOf({ type: component.type.name, name: component.fullName }) === normalizeKey(type, fullName));
      if (result && outcome.absent?.has(result)) {
        reads.set(keyOf(item), { state: 'absent' });
      } else if (!result || outcome.unanswered?.has(result)) {
        reads.set(keyOf(item), { state: 'failed', reason: t('orgCompareReasonNoAnswer') });
      } else if (result.status === 'success' && found.length > 0) {
        reads.set(keyOf(item), await readComponents(found, registry, `${readOptions.outputDir}-merged`, namespace));
      } else {
        reads.set(keyOf(item), { state: 'failed', reason: result.error ? safeErrorMessage(result.error) : t('orgCompareReasonNotSaved') });
      }
    }
    return reads;
  };
}

export function createLocalPermissionReader(projectDir: string, mergeDir: string, registry: RegistryAccess): PermissionReader {
  return async (items) => {
    const { components } = await readLocalComponents(projectDir, registry);
    const reads = new Map<string, PermissionRead>();
    for (const item of items) {
      const found = components.filter((component) => !component.parent && keyOf({ type: component.type.name, name: component.fullName }) === keyOf(item));
      reads.set(keyOf(item), found.length > 0 ? await readComponents(found, registry, mergeDir, null) : { state: 'absent' });
    }
    return reads;
  };
}

/** Compares the listed profiles and permission sets, and adds the access to an item of one side to that item in otherItems */
export async function comparePermissionItems(
  source: PermissionSide,
  target: PermissionSide,
  otherItems: CompareItem[],
  options: { picks: MetadataPick[]; sourceIsLocal: boolean; registry: RegistryAccess }
): Promise<{ items: CompareItem[]; unknownAccess: string[] }> {
  // Without any proof about an item on one side, access through these profiles and permission sets is unknown
  const hasAccessItem = (status: CompareStatus) => otherItems.some((item) => item.status === status && TYPES_WITH_ACCESS.includes(item.type));
  const [hasAddedItem, hasRemovedItem] = [hasAccessItem('added'), hasAccessItem('removed')];
  const unlistedTypes = TYPES_COMPARED_ELSEWHERE.filter((type) => source.listing.failedTypes.has(type) || target.listing.failedTypes.has(type));
  const unknownAccess = hasAddedItem || hasRemovedItem ? unlistedTypes.map((type) => `${type}:*`) : [];
  const listedItems = listPermissionItems(source.listing, target.listing);
  if (listedItems.length === 0) {
    return { items: [], unknownAccess };
  }
  const [sourceReads, targetReads] = await Promise.all([source.read(listedItems), target.read(listedItems.map(inTarget))]);
  // An item whose name has another case in the target is known by its two names
  const itemsByKey = new Map(otherItems.flatMap((item) => [inTarget(item), item].map((named) => [keyOf(named), item])));
  const namesOf = (type: string, name: string) => {
    const item = itemsByKey.get(normalizeKey(type, name));
    return [decodeName(name), ...(item ? [item.name, item.targetName ?? item.name] : [])];
  };
  const context: Omit<PermissionContext, 'type'> = {
    sourceIsLocal: options.sourceIsLocal,
    picked: true,
    onlyAccessPicked: options.picks.every((pick) => ONLY_ACCESS_TYPES.includes(pick.type)),
    isPickedItem: (type, name) => namesOf(type, name).some((itemName) => matchesPicks({ type, name: itemName }, options.picks, options.registry)),
    isSameItem: (type, sourceName, targetName) => {
      const item = itemsByKey.get(normalizeKey(type, sourceName));
      return item !== undefined && item === itemsByKey.get(normalizeKey(type, targetName));
    },
    existence: (type, name) => EXISTENCE_BY_STATUS[itemsByKey.get(normalizeKey(type, name))?.status ?? 'notCompared'],
  };
  const items = listedItems.map((item): CompareItem => {
    const [sourceRead, targetRead] = [sourceReads.get(keyOf(item)), targetReads.get(keyOf(inTarget(item)))] as PermissionRead[];
    const targetName = item.targetName === undefined ? {} : { targetName: item.targetName };
    const files = [{ source: fileOf(sourceRead), target: fileOf(targetRead) }];
    const result = { type: item.type, name: item.name, description: '', sourceFile: fileOf(sourceRead), targetFile: fileOf(targetRead), details: [], ...targetName };
    // With one side only, the comparison still tells the access to the items of that side
    const { status, details, notInSource, unlistedEntries, accessByItem } = comparePermissions(tagsOf(sourceRead), tagsOf(targetRead), {
      ...context,
      type: item.type as PermissionContext['type'],
    });
    [...accessByItem.keys()].forEach((key) => addAccess(itemsByKey.get(key), item));
    const isUnknownIn = (side: PermissionSide, read: PermissionRead, sideItem: ListedItem = item) => read.state !== 'found' && !isProvenAbsent(sideItem, side, read);
    if ((hasAddedItem && isUnknownIn(source, sourceRead)) || (hasRemovedItem && isUnknownIn(target, targetRead, inTarget(item)))) {
      unknownAccess.push(`${item.type}:${item.name}`);
    }
    if (sourceRead.state === 'found' && targetRead.state === 'found') {
      if (item.targetName !== undefined) {
        const nameDetail: CompareDetail = { kind: 'name', key: 'fullName', status: 'changed', source: item.name, target: item.targetName };
        return { ...result, status: 'changed', details: [nameDetail, ...details], notInSource, unlistedEntries, ...(status === 'same' ? { nameCaseOnly: true } : { files }) };
      }
      return { ...result, ...(status === 'changed' ? { files } : {}), status, details, notInSource, unlistedEntries };
    }
    if (sourceRead.state === 'found' && !item.targetName && isProvenAbsent(item, target, targetRead)) {
      return { ...result, files, status: 'added' };
    }
    if (targetRead.state === 'found' && !item.targetName && isProvenAbsent(item, source, sourceRead)) {
      return { ...result, files, status: 'removed' };
    }
    const reasons = [whyNotFound(item, source, sourceRead), whyNotFound(inTarget(item), target, targetRead)].filter((reason) => reason !== null);
    return { ...result, status: 'notCompared', reason: reasons.join('\n') };
  });
  return { items, unknownAccess: [...new Set(unknownAccess)] };
}

/** The profiles and permission sets of both sides, without the types that a side could not list */
export function listPermissionItems(source: ItemListing, target: ItemListing): MatchedItem[] {
  const types = TYPES_COMPARED_ELSEWHERE.filter((type) => !source.failedTypes.has(type) && !target.failedTypes.has(type));
  const isPermissionItem = (item: ListedItem) => types.includes(item.type);
  return matchItems(source.items.filter(isPermissionItem), target.items.filter(isPermissionItem));
}

function inTarget<T extends { name: string; targetName?: string }>(item: T): T {
  return { ...item, name: item.targetName ?? item.name };
}

function addAccess(item: CompareItem | undefined, { type, name }: ListedItem): void {
  if (item) {
    item.accessChangedIn = [...(item.accessChangedIn ?? []), { type, name }];
    item.accessChanges = item.accessChangedIn.length;
  }
}

function isProvenAbsent(item: ListedItem, side: PermissionSide, read: PermissionRead): boolean {
  return read.state === 'absent' && !isListed(item, side);
}

function whyNotFound(item: ListedItem, side: PermissionSide, read: PermissionRead): string | null {
  switch (read.state) {
    case 'found':
      return null;
    case 'failed':
      return reasonOnSide(side.label, read.reason);
    case 'absent':
      return reasonOnSide(side.label, t(isListed(item, side) ? 'orgCompareReasonListedNotRead' : 'orgCompareReasonAbsent'));
  }
}

function isListed(item: ListedItem, side: PermissionSide): boolean {
  return side.listing.items.some((listed) => keyOf(listed) === keyOf(item));
}

// Listings leave out the namespace of the org itself, but the full read finds a permission set only with it
function nameInFullRead({ type, name, managed }: ListedItem, namespace: string | null): string {
  const fullName = type === 'PermissionSet' && namespace && !managed ? `${namespace}__${name}` : name;
  // Salesforce accepts encoded names, and some of these characters can not be in the name of the file written
  return fullName.replace(/[%<>:"/\\|?*.]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function readComponents(components: SourceComponent[], registry: RegistryAccess, mergeDir: string, namespace: string | null): Promise<PermissionRead> {
  const type = components[0].type.name;
  try {
    const file = await toWholeFile(components, registry, mergeDir);
    await validateXmlFile(file);
    const content = readItemXml(ITEM_XML_PARSER.parse(await fs.readFile(file, 'utf8'))).content as Tags;
    if (!(type in content)) {
      throw new Error(t('orgCompareReasonWrongFile', { file, type }));
    }
    // An empty root tag is read as a text
    const tags = typeof content[type] === 'object' ? (content[type] as Tags) : {};
    return { state: 'found', file, tags: namespace ? withoutNamespace(tags, namespace) : tags };
  } catch (error) {
    return failed(error);
  }
}

function withoutNamespace(tags: Tags, namespace: string): Tags {
  const inName = new RegExp(`(^|\\.)${namespace}__`, 'gi');
  // "ns__Billing-ns__Admin"
  const inPrincipal = new RegExp(`(^|-)${namespace}__`, 'gi');
  // "ns__Deal__c-ns__Deal Layout": the rest is the name the user gave
  const inLayout = new RegExp(`^(?:${namespace}__)?([^-]*-)(?:${namespace}__)?`, 'i');
  const strip = (entry: unknown): unknown => {
    if (Array.isArray(entry)) {
      return entry.map(strip);
    }
    if (typeof entry !== 'object' || entry === null) {
      return entry;
    }
    return Object.fromEntries(
      Object.entries(entry).map(([tag, value]) => {
        if (typeof value !== 'string') {
          return [tag, strip(value)];
        }
        switch (tag) {
          case 'layout':
            return [tag, value.replace(inLayout, '$1')];
          case 'externalCredentialPrincipal':
            return [tag, value.replace(inPrincipal, '$1')];
          default:
            return [tag, NAME_TAGS.includes(tag) ? value.replace(inName, '$1') : value];
        }
      })
    );
  };
  return Object.fromEntries(Object.entries(tags).map(([tag, value]) => [tag, strip(value)]));
}

/** A split permission set, or a profile written in several package folders, is merged as a deployment does */
async function toWholeFile(components: SourceComponent[], registry: RegistryAccess, mergeDir: string): Promise<string> {
  await checkXmlFiles(components, new Map());
  const [{ type, fullName, xml }] = components;
  const isSplit = components.some((component) => component.getChildren().length > 0);
  if (components.length === 1 && !isSplit && xml) {
    return path.resolve(xml);
  }
  if (components.length > 1 && type.name !== 'Profile') {
    throw new Error(t('orgCompareReasonSeveralFiles', { files: components.map((component) => component.xml ?? component.content).join(', ') }));
  }
  await fs.ensureDir(mergeDir);
  const outputDirectory = await fs.mkdtemp(path.join(mergeDir, `${type.name}-`));
  await new MetadataConverter(registry).convert(components, 'metadata', { type: 'directory', outputDirectory, genUniqueDir: false });
  return path.join(outputDirectory, type.directoryName, `${fullName}.${type.suffix}`);
}

function tagsOf(read: PermissionRead): Tags {
  return read.state === 'found' ? read.tags : {};
}

function fileOf(read: PermissionRead): string | null {
  return read.state === 'found' ? read.file : null;
}

function failed(error: unknown): PermissionRead {
  return { state: 'failed', reason: safeErrorMessage(error) };
}

function keyOf({ type, name }: { type: string; name: string }): string {
  return normalizeKey(type, name);
}
