import type { RegistryAccess } from '@salesforce/source-deploy-retrieve';
import { t } from '../utils/i18n.js';
import { FOLDER_LISTING_TYPES } from '../utils/metadataListingUtils.js';
import { normalizeKey } from '../utils/orgCompareUtils.js';
import { findType } from './metadataRegistry.js';
import { ignoringCase } from './nameCase.js';
import { holderOfPick, joinNames, matchesPicks, pickedTypes, toPickText } from './picks.js';
import type { CompareItem, CompareWarning, CompareWarningCode, ItemListing, ListedItem, MetadataPick } from './types.js';

export interface WarningContext {
  picks: MetadataPick[];
  registry: RegistryAccess;
  // As listed, source first
  listings: ItemListing[];
  // Without the managed and ignored items
  keptListings: ItemListing[];
  // Every result, the identical ones included
  items: CompareItem[];
  sourceIsLocal: boolean;
  targetLabel: string;
  unavailableTypes: string[];
  // Profiles and permission sets that could not be read on the side of an added or removed item
  unknownAccess: string[];
  includeManaged: boolean;
  // Types of the package.xml that name no item, and that nothing else picks
  typesWithoutMembers: string[];
}

// The text of each problem, with the code that --json gives
const PICK_PROBLEMS = {
  orgComparePicksIgnored: 'OrgComparePicksIgnored',
  orgComparePicksManaged: 'OrgComparePicksManaged',
  orgComparePicksMaybeFolders: 'OrgComparePicksMaybeFolders',
  orgComparePicksNotFound: 'OrgComparePicksNotFound',
  orgComparePicksNotInProject: 'OrgComparePicksNotInProject',
  orgComparePicksNotListed: 'OrgComparePicksNotListed',
  orgComparePicksNothingInside: 'OrgComparePicksNothingInside',
} satisfies Record<string, CompareWarningCode>;
type PickProblem = keyof typeof PICK_PROBLEMS;

const TYPES_NEEDING_ACCESS = ['CustomObject', 'CustomField', 'ApexClass', 'ApexPage'];
const ACCESS_TYPES = ['Profile', 'PermissionSet'];
const MAX_UNAVAILABLE_TYPE_NAMES = 5;
const MAX_PROFILE_NAMES = 5;

/** Advice does not count as a pick left out: the access that nobody picked or that only the org gives, and the types that no side has */
export function listWarnings(context: WarningContext): { warnings: CompareWarning[]; hasLeftOutPicks: boolean } {
  const { picks, registry, unavailableTypes, unknownAccess } = context;
  const advice: CompareWarning[] = [];
  const leftOutPicks: CompareWarning[] = [];
  const types = pickedTypes(picks, registry);
  const missingAccessTypes = ACCESS_TYPES.filter((type) => !types.includes(type));
  if (missingAccessTypes.length > 0 && TYPES_NEEDING_ACCESS.some((type) => types.includes(type))) {
    advice.push({ code: 'OrgCompareAccessNotCompared', message: t('orgCompareAccessNotCompared', { types: missingAccessTypes.join(', ') }), names: missingAccessTypes });
  }
  if (unknownAccess.length > 0) {
    advice.push({ code: 'OrgCompareAccessUnknown', message: t('orgCompareAccessUnknown', { names: joinNames(unknownAccess) }), names: unknownAccess });
  }
  advice.push(...describeAccessNotInProject(context.items, context.targetLabel));
  leftOutPicks.push(...describeTypesWithoutMembers(context.typesWithoutMembers));
  const missingObjects = [...new Set(picks.filter((pick) => lacksObjectOfStandardFields(pick, context)).map(objectOf))];
  if (missingObjects.length > 0) {
    const objectPicks = missingObjects.map((name) => toPickText({ type: 'CustomObject', pattern: name }));
    leftOutPicks.push({ code: 'OrgCompareStandardFieldsNotCompared', message: t('orgCompareStandardFieldsNotCompared', { picks: objectPicks.join(', ') }), names: objectPicks });
  }
  const missingHolders = [...new Set(picks.flatMap((pick) => missingHolderOf(pick, context) ?? []).map(toPickText))];
  if (missingHolders.length > 0) {
    leftOutPicks.push({ code: 'OrgComparePicksInsideOthers', message: t('orgComparePicksInsideOthers', { picks: missingHolders.join(', ') }), names: missingHolders });
  }
  const unknownPicks = picks.filter((pick) => isOfUnknownType(pick, context)).map(toPickText);
  if (unknownPicks.length > 0) {
    leftOutPicks.push({ code: 'OrgComparePicksUnknownType', message: t('orgComparePicksUnknownType', { picks: joinNames(unknownPicks) }), names: unknownPicks });
  }
  leftOutPicks.push(...listPickProblems(context));
  const partialItems = context.sourceIsLocal ? listItemsWithoutOwnFile(context) : [];
  if (partialItems.length > 0) {
    leftOutPicks.push({ code: 'OrgComparePicksOnlyInParts', message: t('orgComparePicksOnlyInParts', { picks: joinNames(partialItems) }), names: partialItems });
  }
  return { warnings: [...advice, ...leftOutPicks, ...describeUnavailableTypes(unavailableTypes)], hasLeftOutPicks: leftOutPicks.length > 0 };
}

/** What was left out on purpose. The terminal shows these counts apart from the warnings */
export function describeLeftOutItems({ ignoredCount, managedCount }: { ignoredCount: number; managedCount: number }): CompareWarning[] {
  return [
    ...(ignoredCount > 0 ? [{ code: 'OrgCompareItemsIgnored' as const, message: t('orgCompareItemsIgnored', { count: ignoredCount }) }] : []),
    ...(managedCount > 0 ? [{ code: 'OrgCompareItemsManaged' as const, message: t('orgCompareItemsManaged', { count: managedCount }) }] : []),
  ];
}

/** Deploying a profile of the project does not take this access away, so it is no difference, but it must not go unseen */
function describeAccessNotInProject(items: CompareItem[], target: string): CompareWarning[] {
  const profiles = items.filter((item) => item.notInSource);
  if (profiles.length === 0) {
    return [];
  }
  const names = profiles.map((profile) => profile.name);
  const count = profiles.reduce((total, profile) => total + (profile.notInSource ?? 0), 0);
  return [{ code: 'OrgCompareAccessNotInProject', message: t('orgCompareAccessNotInProject', { target, count, names: joinNames(names, MAX_PROFILE_NAMES) }), names }];
}

export function describeTypesWithoutMembers(types: string[]): CompareWarning[] {
  return types.length > 0 ? [{ code: 'OrgCompareManifestTypesWithoutMembers', message: t('orgCompareManifestTypesWithoutMembers', { types: joinNames(types) }), names: types }] : [];
}

function describeUnavailableTypes(types: string[]): CompareWarning[] {
  if (types.length === 0) {
    return [];
  }
  const names = [...types].sort();
  const message = types.length > MAX_UNAVAILABLE_TYPE_NAMES ? t('orgCompareUnavailableTypes', { count: types.length }) : t('orgCompareUnavailableTypesNamed', { types: names.join(', ') });
  return [{ code: 'OrgCompareTypesNotAvailable', message, names }];
}

function isOfUnknownType({ type }: MetadataPick, { registry }: WarningContext): boolean {
  return type !== '*' && findType(type, registry) === undefined;
}

// Standard fields are never listed: they are only compared from inside their object
function lacksObjectOfStandardFields(pick: MetadataPick, { picks, registry }: WarningContext): boolean {
  return pick.type === 'CustomField' && !pick.pattern.endsWith('__c') && !matchesPicks({ type: 'CustomObject', name: objectOf(pick) }, picks, registry);
}

function missingHolderOf(pick: MetadataPick, { picks, registry }: WarningContext): MetadataPick | null {
  const holder = holderOfPick(pick, registry);
  return holder && !matchesPicks({ type: holder.type, name: holder.pattern }, picks, registry) ? holder : null;
}

/** A project can hold the fields of an object without the object itself, which then has no result */
function listItemsWithoutOwnFile({ items, keptListings }: WarningContext): string[] {
  const keyOf = ({ type, name }: { type: string; name: string }) => normalizeKey(type, name);
  const comparedKeys = new Set(items.flatMap((item) => [keyOf(item), keyOf({ type: item.type, name: item.targetName ?? item.name })]));
  const typesWithoutListing = new Set(items.filter((item) => item.name === '*').map((item) => item.type));
  const [, target] = keptListings;
  return target.items.filter((item) => !typesWithoutListing.has(item.type) && !comparedKeys.has(keyOf(item))).map(toText);
}

/** A pick without any result must not read as "no difference", except a whole type that no side uses */
function listPickProblems(context: WarningContext): CompareWarning[] {
  const foundItems = [...context.items, ...context.keptListings.flatMap((listing) => listing.items)];
  const foundKeys = new Set(foundItems.map(toText));
  const managedItems = listManagedItemsLeftOut(context);
  // Everything is picked type by type, as with the groups
  const typesWithManagedItems = [...new Set(managedItems.map((item) => item.type))];
  const { registry, unavailableTypes } = context;
  const picks = context.picks.flatMap((pick) => (pick.type === '*' ? typesWithManagedItems.map((type) => ({ type, pattern: '*' })) : [pick]));
  const picksByText = new Map(picks.map((pick) => [toPickText(pick), pick]));
  const picksByProblem = new Map<PickProblem, string[]>();
  for (const pick of picksByText.values()) {
    const ownPick = [pick];
    if (unavailableTypes.includes(pick.type) || isOfUnknownType(pick, context)) {
      continue;
    }
    // A field that the customer added to the object of a package does not make up for the object
    const isPackageItem = managedItems.some((item) => item.type === pick.type && item.name === pick.pattern);
    if (foundKeys.has(toText({ type: pick.type, name: pick.pattern })) || (!isPackageItem && foundItems.some((item) => matchesPicks(item, ownPick, registry)))) {
      continue;
    }
    const isWholeType = pick.pattern === '*';
    const wholeTypeProblem = managedItems.some((item) => matchesPicks(item, ownPick, registry)) ? 'orgComparePicksManaged' : null;
    const problem = isWholeType ? wholeTypeProblem : findPickProblem(pick, context);
    if (problem) {
      picksByProblem.set(problem, [...(picksByProblem.get(problem) ?? []), toPickText(problem === 'orgComparePicksMaybeFolders' ? { ...pick, pattern: `${pick.pattern}/*` } : pick)]);
    }
  }
  return [...picksByProblem].map(([problem, names]) => ({ code: PICK_PROBLEMS[problem], message: t(problem, { picks: joinNames(names) }), names }));
}

/** An item that .forceignore leaves out too would not come back with --include-managed */
function listManagedItemsLeftOut({ listings, keptListings, includeManaged }: WarningContext): ListedItem[] {
  if (includeManaged) {
    return [];
  }
  const ignoredKeys = new Set(keptListings.flatMap((listing) => listing.ignoredItems ?? []).map(ignoringCase));
  return listings.flatMap((listing) => listing.items).filter((item) => item.managed && !ignoredKeys.has(ignoringCase(item)));
}

function findPickProblem(pick: MetadataPick, context: WarningContext): PickProblem | null {
  const { registry, listings, items, sourceIsLocal } = context;
  const ownPick = [pick];
  const isPicked = (item: ListedItem) => matchesPicks(item, ownPick, registry);
  if (lacksObjectOfStandardFields(pick, context) || holderOfPick(pick, registry)) {
    return null;
  }
  const listedTypes = pick.type === 'CustomLabels' ? ['CustomLabel', 'CustomLabels'] : [pick.type];
  if (listings.some((listing) => listedTypes.some((type) => listing.failedTypes.has(type)))) {
    return 'orgComparePicksNotListed';
  }
  const leftOutItems = listings.flatMap((listing) => [...listing.items, ...(listing.ignoredItems ?? [])]).filter(isPicked);
  if (leftOutItems.length > 0) {
    return listManagedItemsLeftOut(context).some(isPicked) ? 'orgComparePicksManaged' : 'orgComparePicksIgnored';
  }
  if (pick.type === 'CustomField' && !pick.pattern.includes('__')) {
    const object = items.find((item) => item.type === 'CustomObject' && item.name === objectOf(pick));
    // The result of the object already tells about its fields
    const isToldByObject = object && ['added', 'notCompared', ...(sourceIsLocal ? [] : ['removed'])].includes(object.status);
    if (isToldByObject) {
      return null;
    }
    return sourceIsLocal ? 'orgComparePicksNotInProject' : 'orgComparePicksNotFound';
  }
  if (FOLDER_LISTING_TYPES[pick.type] && !/[/*]/.test(pick.pattern)) {
    return 'orgComparePicksMaybeFolders';
  }
  const parentType = registry.getParentType(pick.type)?.name;
  if (parentType && /^[^*]+\.\*$/.test(pick.pattern)) {
    const isParentFound = [...items, ...listings.flatMap((listing) => listing.items)].some((item) => item.type === parentType && item.name === objectOf(pick));
    return isParentFound ? null : 'orgComparePicksNothingInside';
  }
  return 'orgComparePicksNotFound';
}

function objectOf(pick: MetadataPick): string {
  return pick.pattern.split('.')[0];
}

function toText({ type, name }: { type: string; name: string }): string {
  return `${type}:${name}`;
}
