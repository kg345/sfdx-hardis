import * as path from 'node:path';
import { SfProject, type Connection } from '@salesforce/core';
import { ForceIgnore, standardValueSet, type MetadataType, type RegistryAccess, type SourceComponent } from '@salesforce/source-deploy-retrieve';
import { isTransientMetadataApiError, parallelReadCallSizes, READ_RETRY_PAUSES_MS } from '../metadata-utils/crudMetadataApi.js';
import { mapInAdaptiveBatchesSettled, retryOnThrottling } from '../utils/adaptiveBatch.js';
import fs from '../utils/fsUtils.js';
import { t } from '../utils/i18n.js';
import { FOLDER_LISTING_TYPES, isNotListableTypeError, TYPES_WITH_UNFILED_FOLDER, UNFILED_PUBLIC_FOLDER } from '../utils/metadataListingUtils.js';
import { decodeName } from '../utils/orgCompareUtils.js';
import { readLocalComponents } from './localComponents.js';
import { findType, STANDARD_REGISTRY } from './metadataRegistry.js';
import { ignoringCase } from './nameCase.js';
import { matchesPicks, pickedTypes, withoutExtension } from './picks.js';
import { safeErrorMessage } from './reasons.js';
import type { ItemListing, ListedItem, MetadataPick } from './types.js';

interface ListQuery {
  type: string;
  folder?: string;
}

export interface OrgLister {
  describe(): Promise<string[]>;
  list(queries: ListQuery[]): Promise<any[]>;
  standardValueSets(): Promise<string[]>;
}

type Sleep = (ms: number) => Promise<void>;
type CallOutcome<T> = { result: T; error?: undefined; isUnknownType?: undefined } | { error: string; isUnknownType: boolean };

const STANDARD_VALUE_SET = 'StandardValueSet';
const BOT_VERSION = 'BotVersion';
const DOCUMENT = 'Document';
// Namespace of the items Salesforce itself provides, such as the standard apps: no package holds them
const SALESFORCE_NAMESPACE = 'standard';
// Salesforce's answer about a value set the org does not have, for example when its feature is off
const VALUE_SET_NOT_IN_ORG = /This Standard Value Set is either inaccessible or not supported in Metadata API/i;
// jsforce's own list without 500: a value set the org does not have answers 500, and retrying it takes 16 seconds
const VALUE_SET_RETRIED_STATUS_CODES = [420, 429, 502, 503, 504];

// Items named Object-Name, where the object can come from a package and the item from the customer
const TYPES_NAMED_AFTER_OBJECT_AND_DASH = ['Layout', 'CustomObjectTranslation'];
const CUSTOM_NAME_SUFFIX = /__(c|mdt|e|b|x|kav|pc|chn|dlm|dll|dmo)$/i;
const NAMESPACE_PREFIX = /^[a-z][a-z0-9]*(_[a-z0-9]+)*__/i;

export function createOrgLister(connection: Connection, apiVersion: string, sleep?: Sleep): OrgLister {
  return {
    describe: async () => asArray<any>((await connection.metadata.describe(apiVersion)).metadataObjects).map((described) => described.xmlName),
    list: async (queries) => asArray<any>(await connection.metadata.list(queries, apiVersion)),
    standardValueSets: async () => await queryStandardValueSets(connection, apiVersion, sleep),
  };
}

export async function listOrgItems(lister: OrgLister, picks: MetadataPick[], orgNamespace: string | null, registry: RegistryAccess, sleep?: Sleep): Promise<ItemListing> {
  const describedTypes = new Set(await retryOnThrottling(() => lister.describe(), { shouldRetry: isTransientMetadataApiError, sleep }));
  const failedTypes = new Map<string, string>();
  const unavailableTypes = new Set<string>();
  const types = typesToList(picks, registry).filter((type) => {
    const isKnown = describedTypes.has(type) || describedTypes.has(describedTypeOf(type, registry));
    if (!isKnown) {
      failedTypes.set(type, t('orgCompareReasonTypeNotAvailable', { type }));
      unavailableTypes.add(type);
    }
    return isKnown;
  });
  const foundItems: ListedItem[] = [];
  const addRecords = (type: string, records: any[]) => {
    if (!records.every(hasName)) {
      failedTypes.set(type, t('orgCompareReasonNameless'));
      return;
    }
    foundItems.push(...records.map((record) => orgItem(type, record, orgNamespace, registry)));
  };

  // Folders are listed first, with the types that need no folder
  const folderedTypes = types.filter((type) => FOLDER_LISTING_TYPES[type]);
  const typesWithoutFolder = types.filter((type) => !FOLDER_LISTING_TYPES[type] && type !== STANDARD_VALUE_SET && type !== BOT_VERSION);
  const botTypes = types.includes(BOT_VERSION) ? ['Bot'] : [];
  const firstTypes = [...new Set([...typesWithoutFolder, ...botTypes, ...folderedTypes.flatMap((type) => FOLDER_LISTING_TYPES[type])])];
  const firstOutcomes = await callInBatches(firstTypes, (type) => lister.list([{ type }]), sleep);
  const outcomeByType = new Map(firstTypes.map((type, index) => [type, firstOutcomes[index]]));
  for (const type of typesWithoutFolder) {
    const outcome = outcomeByType.get(type)!;
    if (outcome.error !== undefined) {
      failedTypes.set(type, outcome.error);
      if (outcome.isUnknownType) {
        unavailableTypes.add(type);
      }
    } else {
      addRecords(type, outcome.result);
    }
  }

  // Salesforce answers an empty list of bot versions, even when a bot has some
  if (types.includes(BOT_VERSION)) {
    const bots = outcomeByType.get('Bot')!;
    if (bots.error !== undefined) {
      failedTypes.set(BOT_VERSION, `Bot: ${bots.error}`);
      if (bots.isUnknownType) {
        unavailableTypes.add(BOT_VERSION);
      }
    } else if (bots.result.length > 0) {
      failedTypes.set(BOT_VERSION, t('orgCompareReasonBotVersions'));
    }
  }

  const folderQueries: Required<ListQuery>[] = [];
  for (const type of folderedTypes) {
    const folders = new Set<string>(TYPES_WITH_UNFILED_FOLDER.includes(type) ? [UNFILED_PUBLIC_FOLDER] : []);
    for (const folderType of FOLDER_LISTING_TYPES[type]) {
      const outcome = outcomeByType.get(folderType)!;
      if (outcome.error !== undefined) {
        failedTypes.set(type, `${folderType}: ${outcome.error}`);
      } else if (!outcome.result.every(hasName)) {
        failedTypes.set(type, `${folderType}: ${t('orgCompareReasonNameless')}`);
      } else {
        outcome.result.forEach((folder) => folders.add(folder.fullName));
      }
    }
    // With folders of two types, the other one can still hold items
    if (FOLDER_LISTING_TYPES[type].every((folderType) => outcomeByType.get(folderType)!.isUnknownType)) {
      unavailableTypes.add(type);
    }
    if (!failedTypes.has(type)) {
      folderQueries.push(...[...folders].map((folder) => ({ type, folder })));
    }
  }
  const folderOutcomes = await callInBatches(folderQueries, (query) => lister.list([query]), sleep);
  folderQueries.forEach(({ type, folder }, index) => {
    const outcome = folderOutcomes[index];
    if (outcome.error !== undefined) {
      failedTypes.set(type, `${folder}: ${outcome.error}`);
    } else {
      addRecords(type, outcome.result);
    }
  });

  if (types.includes(STANDARD_VALUE_SET)) {
    try {
      addRecords(STANDARD_VALUE_SET, (await lister.standardValueSets()).map((fullName) => ({ fullName })));
    } catch (error) {
      failedTypes.set(STANDARD_VALUE_SET, safeErrorMessage(error));
    }
  }

  // The items of a type listed in part are dropped: the missing ones would look absent from the org
  const items = withoutDuplicates(foundItems.filter((item) => !failedTypes.has(item.type)));
  return { ...splitByPicks(items, picks, registry), failedTypes, unavailableTypes, ignoredCount: 0 };
}

export async function listLocalItems(projectDir: string, picks: MetadataPick[], registry: RegistryAccess): Promise<ItemListing> {
  const types = new Set(typesToList(picks, registry));
  const { components, ignoredComponents, failedTypes } = await readLocalComponents(projectDir, registry);
  const listComponents = (found: SourceComponent[]) => splitByPicks(withoutDuplicates(found.filter((component) => types.has(component.type.name)).map(localItem)), picks, registry);
  const { items: ignoredItems } = listComponents(ignoredComponents);
  return {
    ...listComponents(components),
    failedTypes: new Map([...failedTypes].filter(([type]) => types.has(type))),
    ignoredCount: ignoredItems.length,
    ignoredItems,
  };
}

// projectDir is set when the source is a local project: its .forceignore then applies to the target org
export function applyListingRules(
  source: ItemListing,
  target: ItemListing,
  options: { includeManaged: boolean; projectDir: string | null; registry: RegistryAccess }
): { source: ItemListing; target: ItemListing; managedCount: number } {
  const managedItems = options.includeManaged ? [] : [...source.items, ...target.items].filter((item) => item.managed);
  const managedKeys = new Set(managedItems.map(itemKey));
  const sourceItems = source.items.filter((item) => !managedKeys.has(itemKey(item)));
  const locallyIgnoredKeys = new Set((source.ignoredItems ?? []).map(ignoringCase));
  let newlyIgnoredItems: ListedItem[] = [];
  if (options.projectDir) {
    const isIgnored = projectIgnoreRule(options.projectDir, options.registry);
    // The path of an org item is a guess, so an item the project lists from its real path is not ignored
    const projectKeys = new Set(source.items.map(ignoringCase));
    newlyIgnoredItems = target.items.filter((item) => ![projectKeys, locallyIgnoredKeys].some((keys) => keys.has(ignoringCase(item))) && isIgnored(item));
  }
  const ignoredKeys = new Set([...locallyIgnoredKeys, ...newlyIgnoredItems.map(ignoringCase)]);
  const targetItems = target.items.filter((item) => !managedKeys.has(itemKey(item)) && !ignoredKeys.has(ignoringCase(item)));
  const leftOutKeys = new Set([...managedItems.map(ignoringCase), ...ignoredKeys]);
  // The items ignored locally are already in the count of the source
  return {
    source: { ...source, items: sourceItems, leftOutKeys },
    target: { ...target, items: targetItems, leftOutKeys, ignoredItems: newlyIgnoredItems, ignoredCount: target.ignoredCount + newlyIgnoredItems.length },
    // An item that is also ignored is already in the count of the ignored ones
    managedCount: new Set(managedItems.filter((item) => !ignoredKeys.has(ignoringCase(item))).map(itemKey)).size,
  };
}

async function queryStandardValueSets(connection: Connection, apiVersion: string, sleep?: Sleep): Promise<string[]> {
  const names: string[] = standardValueSet.fullnames;
  const outcomes = await callInBatches(
    names,
    async (name) => {
      // Metadata is what makes Salesforce tell whether the org has the value set
      const soql = `SELECT MasterLabel, Metadata FROM StandardValueSet WHERE MasterLabel = '${name}'`;
      try {
        const answer = await connection.request<{ records: unknown[] }>(
          { method: 'GET', url: `/services/data/v${apiVersion}/tooling/query?q=${encodeURIComponent(soql)}` },
          { retry: { statusCodes: VALUE_SET_RETRIED_STATUS_CODES } }
        );
        return answer.records.length > 0;
      } catch (error) {
        if (VALUE_SET_NOT_IN_ORG.test(safeErrorMessage(error))) {
          return false;
        }
        throw error;
      }
    },
    sleep
  );
  const found = names.filter((name, index) => {
    const outcome = outcomes[index];
    if (outcome.error !== undefined) {
      throw new Error(`${name}: ${outcome.error}`);
    }
    return outcome.result;
  });
  if (found.length === 0) {
    throw new Error(t('orgCompareReasonNoValueSet'));
  }
  return found;
}

async function callInBatches<T, R>(inputs: T[], call: (input: T) => Promise<R>, sleep?: Sleep): Promise<CallOutcome<R>[]> {
  const errors = new Map<number, { error: string; isUnknownType: boolean }>();
  let pushBacks = 0;
  const results = await mapInAdaptiveBatchesSettled(inputs, call, {
    sizes: parallelReadCallSizes(),
    shouldBackoff: isTransientMetadataApiError,
    retryAfter: () => READ_RETRY_PAUSES_MS[Math.min(pushBacks++, READ_RETRY_PAUSES_MS.length - 1)],
    sleep,
    onError: (error, _input, index) => {
      errors.set(index, { error: safeErrorMessage(error), isUnknownType: isNotListableTypeError(error) });
    },
  });
  // results has holes where a call failed, and map() skips holes
  return inputs.map((_input, index) => errors.get(index) ?? { result: results[index] as R });
}

function splitByPicks(foundItems: ListedItem[], picks: MetadataPick[], registry: RegistryAccess): Pick<ItemListing, 'items' | 'otherCaseItems'> {
  const realItems = foundItems.filter((item) => !isUnfiledFolder(item));
  const items = realItems.filter((item) => matchesPicks(item, picks, registry));
  const pickedItems = new Set(items);
  return { items, otherCaseItems: realItems.filter((item) => !pickedItems.has(item) && matchesPicks(item, picks, registry, { ignoreCase: true })) };
}

// Salesforce lists this folder and never returns it: it only stands for the items without a folder
function isUnfiledFolder({ type, name }: ListedItem): boolean {
  return name === UNFILED_PUBLIC_FOLDER && Object.values(FOLDER_LISTING_TYPES).flat().includes(type);
}

function typesToList(picks: MetadataPick[], registry: RegistryAccess): string[] {
  // A type that is not addressable, such as CustomFieldTranslation, only exists inside its parent
  const types = pickedTypes(picks, registry).filter((name) => {
    const type = findType(name, registry);
    return type !== undefined && type.isAddressable !== false;
  });
  // The labels are the whole content of their container
  return types.includes('CustomLabel') ? types.filter((type) => type !== 'CustomLabels') : types;
}

// describe() names neither children nor folders: they come with their parent, or with the type they hold.
// It does not follow the project, where a child can be a type of its own
function describedTypeOf(type: string, registry: RegistryAccess): string {
  const contentType = registry.getTypeByName(type).folderContentType;
  return (STANDARD_REGISTRY.getParentType(type) ?? registry.getParentType(type))?.name ?? (contentType ? registry.getTypeByName(contentType).name : type);
}

function localItem(component: SourceComponent): ListedItem {
  const type = component.type.name;
  const name = decodeName(component.fullName);
  const files = type === DOCUMENT && component.content ? listDocumentFiles(component.content) : [];
  return { type, name, managed: isNameFromPackage(type, name), ...(files.length > 1 ? { problem: describeSameName(files) } : {}) };
}

// source-deploy-retrieve takes the first file that has the name of the document
function listDocumentFiles(content: string): string[] {
  const nameOf = (file: string) => file.split('.')[0];
  return fs.readdirSync(path.dirname(content)).filter((file) => nameOf(file) === nameOf(path.basename(content)) && !file.endsWith('-meta.xml'));
}

function describeSameName(files: string[]): string {
  return t('orgCompareReasonSameNameDocuments', { files: files.map((file) => path.basename(file)).sort().join(', ') });
}

function hasName(record: any): boolean {
  return typeof record?.fullName === 'string' && record.fullName !== '';
}

function orgItem(type: string, record: any, orgNamespace: string | null, registry: RegistryAccess): ListedItem {
  const fullName: string = record.fullName;
  const namespace = typeof record.namespacePrefix === 'string' ? record.namespacePrefix : '';
  return {
    type,
    name: type === DOCUMENT ? withoutExtension(decodeName(fullName)) : decodeName(fullName),
    managed: namespace !== '' && namespace !== SALESFORCE_NAMESPACE && namespace !== orgNamespace,
    fileName: typeof record.fileName === 'string' ? record.fileName : usualFileName(type, fullName, registry),
  };
}

function usualFileName(type: string, fullName: string, registry: RegistryAccess): string | undefined {
  if (type === DOCUMENT) {
    return `documents/${fullName}`;
  }
  const { directoryName, suffix } = registry.getTypeByName(type);
  return suffix ? `${directoryName}/${fullName}.${suffix}` : undefined;
}

function isNameFromPackage(type: string, name: string): boolean {
  let ownName = name.slice(name.indexOf('.') + 1);
  if (FOLDER_LISTING_TYPES[type]) {
    ownName = name.slice(name.lastIndexOf('/') + 1);
  } else if (TYPES_NAMED_AFTER_OBJECT_AND_DASH.includes(type)) {
    ownName = name.slice(name.indexOf('-') + 1);
  }
  return !ownName.startsWith(`${SALESFORCE_NAMESPACE}__`) && NAMESPACE_PREFIX.test(ownName.replace(CUSTOM_NAME_SUFFIX, ''));
}

function projectIgnoreRule(projectDir: string, registry: RegistryAccess): (item: ListedItem) => boolean {
  const project = SfProject.getInstance(projectDir);
  const forceIgnore = ForceIgnore.findAndCreate(project.getPath());
  const sourceRoot = path.join(project.getDefaultPackage().fullPath, 'main', 'default');
  return (item) =>
    sourcePathsOf(item, registry)
      .map((sourcePath) => path.join(sourceRoot, sourcePath))
      .some((sourcePath) => forceIgnore.denies(sourcePath));
}

function sourcePathsOf(item: ListedItem, registry: RegistryAccess): string[] {
  const type = registry.getParentType(item.type) ?? registry.getTypeByName(item.type);
  const pathInFolder = fileNameInFolder(item, registry);
  // Any other path of a bundle could match a rule aimed at one of its files
  if (isBundle(type)) {
    return pathInFolder ? [pathInFolder] : [];
  }
  return [item.fileName?.replace(/^unpackaged\//, ''), pathInFolder].filter((file) => file !== undefined).flatMap((file) => [file, `${file}-meta.xml`]);
}

// Path of an item that a project stores in a folder, where the org only gives the folder or the file of the parent
function fileNameInFolder({ type, name }: ListedItem, registry: RegistryAccess): string | undefined {
  const itemType = registry.getTypeByName(type);
  const parentType = registry.getParentType(type);
  if (!parentType) {
    const folder = path.join(itemType.directoryName, name);
    // A bundle gets a file name that no real file has, so that only a rule on the whole folder matches
    if (isBundle(itemType)) {
      return path.join(folder, path.basename(name));
    }
    // A child that the project keeps as a type of its own, such as a label, has a file of its own
    if (STANDARD_REGISTRY.getParentType(type)) {
      return `${folder}.${itemType.suffix}`;
    }
    return itemType.strategies?.decomposition ? path.join(folder, `${name}.${itemType.suffix}`) : undefined;
  }
  const [parentName, ...childNameParts] = name.split('.');
  const childName = childNameParts.join('.');
  const parentFolder = path.join(parentType.directoryName, parentName);
  if (isBundle(parentType)) {
    return path.join(parentFolder, childName, path.basename(childName));
  }
  switch (parentType.strategies?.decomposition) {
    case 'folderPerType':
      return path.join(parentFolder, itemType.directoryName, `${childName}.${itemType.suffix}`);
    case 'topLevel':
      return path.join(parentFolder, `${childName}.${itemType.suffix}`);
    default:
      return undefined;
  }
}

// The registry gives no suffix to the types whose items are folders, except for digital experiences
function isBundle(type: MetadataType): boolean {
  return !type.suffix || type.strategies?.adapter === 'digitalExperience';
}

function withoutDuplicates(items: ListedItem[]): ListedItem[] {
  const itemsByKey = new Map<string, ListedItem>();
  for (const item of items) {
    const previous = itemsByKey.get(itemKey(item));
    const files = item.type === DOCUMENT ? [...new Set([previous?.fileName, item.fileName])].filter((file) => file !== undefined) : [];
    const problem = files.length > 1 ? describeSameName(files) : previous?.problem;
    itemsByKey.set(itemKey(item), problem ? { ...item, problem } : item);
  }
  return [...itemsByKey.values()];
}

function itemKey(item: ListedItem): string {
  return `${item.type}:${item.name}`;
}

function asArray<T>(value: T | T[] | null | undefined): T[] {
  return value === null || value === undefined ? [] : Array.isArray(value) ? value : [value];
}
