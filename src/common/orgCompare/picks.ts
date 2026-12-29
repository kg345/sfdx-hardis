import type { MetadataType, RegistryAccess } from '@salesforce/source-deploy-retrieve';
import { t } from '../utils/i18n.js';
import { parsePackageXmlFile } from '../utils/xmlUtils.js';
import { compareError } from './errors.js';
import { childTypesOf, findType } from './metadataRegistry.js';
import type { MetadataPick } from './types.js';

const OTHER_GROUP = 'other';

export const COMPARE_GROUPS: {
  id: string;
  labelKey: string;
  descriptionKey: string;
  types: string[];
}[] = [
  {
    id: 'objects',
    labelKey: 'orgCompareGroupObjects',
    descriptionKey: 'orgCompareGroupObjectsDescription',
    types: ['CustomObject', 'CustomField', 'RecordType', 'ValidationRule', 'GlobalValueSet', 'StandardValueSet', 'CustomMetadata', 'CustomLabel'],
  },
  {
    id: 'screens',
    labelKey: 'orgCompareGroupScreens',
    descriptionKey: 'orgCompareGroupScreensDescription',
    types: ['Layout', 'FlexiPage', 'ListView', 'QuickAction', 'CustomTab', 'CustomApplication', 'WebLink'],
  },
  {
    id: 'automation',
    labelKey: 'orgCompareGroupAutomation',
    descriptionKey: 'orgCompareGroupAutomationDescription',
    types: ['Flow', 'Workflow', 'ApprovalProcess', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules'],
  },
  {
    id: 'access',
    labelKey: 'orgCompareGroupAccess',
    descriptionKey: 'orgCompareGroupAccessDescription',
    types: ['Profile', 'PermissionSet', 'PermissionSetGroup', 'Role', 'Group', 'Queue', 'SharingRules'],
  },
  {
    id: 'code',
    labelKey: 'orgCompareGroupCode',
    descriptionKey: 'orgCompareGroupCodeDescription',
    types: ['ApexClass', 'ApexTrigger', 'ApexPage', 'ApexComponent', 'LightningComponentBundle', 'AuraDefinitionBundle', 'StaticResource'],
  },
  {
    id: 'reports',
    labelKey: 'orgCompareGroupReports',
    descriptionKey: 'orgCompareGroupReportsDescription',
    types: ['Report', 'Dashboard', 'ReportType'],
  },
  // Empty on purpose: typesOfGroup resolves it to every type no other group lists
  { id: OTHER_GROUP, labelKey: 'orgCompareGroupOther', descriptionKey: 'orgCompareGroupOtherDescription', types: [] },
];

const DOCUMENT = 'Document';
const MAX_NAMES = 20;

// Patterns of one item type: exact names are looked up, only wildcard ones are tried one by one
interface NameMatcher {
  exact: Set<string>;
  wildcards: RegExp[];
  // The same patterns in lower case
  exactInAnyCase: Set<string>;
  wildcardsInAnyCase: RegExp[];
}
interface PickIndex {
  registry: RegistryAccess;
  all: boolean;
  byType: Map<string, NameMatcher>;
  byChildType: Map<string, NameMatcher>;
}

// A picks array is indexed on first use, so it must not be modified afterwards
const pickIndexes = new WeakMap<MetadataPick[], PickIndex>();

export function typesOfGroup(id: string, registry: RegistryAccess): string[] {
  const group = COMPARE_GROUPS.find((candidate) => candidate.id === id);
  if (!group) {
    const validIds = COMPARE_GROUPS.map((candidate) => candidate.id);
    throw compareError('OrgCompareUnknownGroup', t('orgCompareUnknownGroup', { id, ids: validIds.join(', ') }), { group: id, validIds });
  }
  if (id !== OTHER_GROUP) {
    return [...group.types];
  }
  const grouped = new Set(COMPARE_GROUPS.flatMap((candidate) => candidate.types));
  // A parent of a grouped type is left out too, or picking it would bring the grouped children back
  return Object.values(registry.getRegistry().types)
    .map((type) => type.name)
    .filter((name) => !grouped.has(name) && !childTypeNames(name, registry).some((child) => grouped.has(child)));
}

/** The id of the group whose types bring this one */
export function groupOfType(typeName: string, registry: RegistryAccess): string {
  const groupHolding = (names: string[]) => COMPARE_GROUPS.find((group) => names.some((name) => group.types.includes(name)))?.id;
  const parentType = registry.getParentType(typeName)?.name;
  return groupHolding([typeName]) ?? groupHolding(parentType ? [parentType] : []) ?? groupHolding(childTypeNames(typeName, registry)) ?? OTHER_GROUP;
}

/** The picks with every type that their groups have today, each once */
export function withTypesOfGroups(groups: string[], picks: MetadataPick[], registry: RegistryAccess): MetadataPick[] {
  const groupPicks = groups.flatMap((id) => typesOfGroup(id, registry)).map((type) => ({ type, pattern: '*' }));
  return withoutRepeatedPicks([...groupPicks, ...picks]);
}

export function withoutRepeatedPicks(picks: MetadataPick[]): MetadataPick[] {
  return [...new Map(picks.map((pick) => [toPickText(pick), pick])).values()];
}

export function parsePick(text: string, registry: RegistryAccess): MetadataPick {
  if (text === '*') {
    return { type: '*', pattern: '*' };
  }
  const [typeName, ...patternParts] = text.split(':');
  const pattern = patternParts.join(':');
  if (patternParts.length > 0 && !pattern) {
    throw compareError('OrgComparePickWithoutName', t('orgComparePickWithoutName', { pick: text }), { pick: text });
  }
  return { type: canonicalTypeName(typeName, registry), pattern: pattern || '*' };
}

/** Picks saved in another project can name a type that only that project knows */
export function checkPicks(picks: MetadataPick[], registry: RegistryAccess): MetadataPick[] {
  return picks.map((pick) => parsePick(toPickText(pick), registry));
}

export async function picksFromManifest(file: string, registry: RegistryAccess): Promise<{ picks: MetadataPick[]; typesWithoutMembers: string[] }> {
  const membersByType: Record<string, string[]> = await parsePackageXmlFile(file);
  const types = Object.entries(membersByType).map(([type, members]) => ({ type, members: members.filter(Boolean) }));
  return {
    picks: types.flatMap(({ type, members }) => members.map((member) => parsePick(`${type}:${member}`, registry))),
    typesWithoutMembers: types.filter(({ members }) => members.length === 0).map(({ type }) => canonicalTypeName(type, registry)),
  };
}

/** True for "*" and for the group of everything else, which take much longer than the other groups */
export function includesAlmostEverything(picks: MetadataPick[], registry: RegistryAccess): boolean {
  const wholeTypes = new Set(picks.filter((pick) => pick.pattern === '*').map((pick) => pick.type));
  return wholeTypes.has('*') || typesOfGroup('other', registry).every((type) => wholeTypes.has(type));
}

/** Picks as they are typed in --metadata, the first ones only when there are many */
export function listPickTexts(picks: MetadataPick[]): string {
  return joinNames(picks.map(toPickText));
}

/** What a saved filter holds. A group that this version does not know is named by its id */
export function listFilterTexts({ groups = [], picks }: { groups?: string[]; picks: MetadataPick[] }): string {
  const groupNames = groups.map((id) => {
    const group = COMPARE_GROUPS.find((candidate) => candidate.id === id);
    return group ? t(group.labelKey) : id;
  });
  return joinNames([...groupNames, ...picks.map(toPickText)]);
}

export function toPickText({ type, pattern }: MetadataPick): string {
  return pattern === '*' ? type : `${type}:${pattern}`;
}

export function joinNames(names: string[], maxNames = MAX_NAMES): string {
  return names.length > maxNames ? `${names.slice(0, maxNames).join(', ')}, ... (+${names.length - maxNames})` : names.join(', ');
}

export function matchesPicks(item: { type: string; name: string }, picks: MetadataPick[], registry: RegistryAccess, options: { ignoreCase?: boolean } = {}): boolean {
  let index = pickIndexes.get(picks);
  if (!index || index.registry !== registry) {
    index = indexPicks(picks, registry);
    pickIndexes.set(picks, index);
  }
  const matches = options.ignoreCase ? matchesNameInAnyCase : matchesName;
  // A child is picked through its parent: CustomObject:Account covers the field Account.Tier__c
  return index.all || matches(index.byType.get(item.type), item.name) || matches(index.byChildType.get(item.type), item.name.split('.')[0]);
}

/** What to pick to compare a type that Salesforce only gives inside another item, such as CustomFieldTranslation */
export function holderOfPick({ type, pattern }: MetadataPick, registry: RegistryAccess): MetadataPick | null {
  const holder = findType(type, registry)?.isAddressable === false ? registry.getParentType(type) : undefined;
  return holder ? { type: holder.name, pattern: pattern.split('.')[0] } : null;
}

/** "Folder/Terms.txt" is the document "Folder/Terms": source-deploy-retrieve and a retrieve ignore the extension */
export function withoutExtension(documentName: string): string {
  return documentName.replace(/\.[^/]*$/, '');
}

export function pickedTypes(picks: MetadataPick[], registry: RegistryAccess): string[] {
  const types = picks.flatMap((pick) => {
    const names = pick.type === '*' ? Object.values(registry.getRegistry().types).map((type) => type.name) : [pick.type];
    return names.flatMap((name) => [name, ...childTypeNames(name, registry)]);
  });
  return [...new Set(types)];
}

function canonicalTypeName(typeName: string, registry: RegistryAccess): string {
  const type = findType(typeName, registry);
  if (!type) {
    throw compareError('OrgCompareUnknownType', t('orgCompareUnknownType', { type: typeName }), { type: typeName });
  }
  return type.name;
}

// decomposePermissionSetBeta calls a part of a permission set CustomPermission, the name of a real type that nobody picked
function childTypeNames(typeName: string, registry: RegistryAccess): string[] {
  const isNameOfOtherType = ({ id, name }: MetadataType) => (findType(name, registry)?.id ?? id) !== id;
  return childTypesOf(typeName, registry).filter((child) => !isNameOfOtherType(child)).map((child) => child.name);
}

function indexPicks(picks: MetadataPick[], registry: RegistryAccess): PickIndex {
  const index: PickIndex = { registry, all: false, byType: new Map(), byChildType: new Map() };
  for (const pick of picks) {
    if (pick.type === '*') {
      index.all = true;
      continue;
    }
    addPattern(index.byType, pick.type, pick.pattern);
    // Manifests name all labels CustomLabels:CustomLabels, and a label name carries no parent name
    const childPattern = pick.type === 'CustomLabels' && pick.pattern === 'CustomLabels' ? '*' : pick.pattern;
    for (const childType of childTypeNames(pick.type, registry)) {
      addPattern(index.byChildType, childType, childPattern);
    }
  }
  return index;
}

function addPattern(matchers: Map<string, NameMatcher>, type: string, pickedPattern: string): void {
  const pattern = type === DOCUMENT ? withoutExtension(pickedPattern) : pickedPattern;
  const matcher = matchers.get(type) ?? { exact: new Set<string>(), wildcards: [], exactInAnyCase: new Set<string>(), wildcardsInAnyCase: [] };
  matchers.set(type, matcher);
  if (!pattern.includes('*')) {
    matcher.exact.add(pattern);
    matcher.exactInAnyCase.add(pattern.toLowerCase());
    return;
  }
  const literalParts = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  matcher.wildcards.push(new RegExp(`^${literalParts.join('.*')}$`));
  matcher.wildcardsInAnyCase.push(new RegExp(`^${literalParts.join('.*')}$`, 'i'));
}

function matchesNameInAnyCase(matcher: NameMatcher | undefined, name: string): boolean {
  return !!matcher && (matcher.exactInAnyCase.has(name.toLowerCase()) || matcher.wildcardsInAnyCase.some((wildcard) => wildcard.test(name)));
}

function matchesName(matcher: NameMatcher | undefined, name: string): boolean {
  return !!matcher && (matcher.exact.has(name) || matcher.wildcards.some((wildcard) => wildcard.test(name)));
}
