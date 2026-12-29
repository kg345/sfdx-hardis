import { t } from '../utils/i18n.js';
import { hasValue, MAX_DETAILS } from './compareContent.js';
import { TYPES_COMPARED_ELSEWHERE } from './compareItems.js';
import { joinNames } from './picks.js';
import { TYPE_LABEL_KEYS } from './typeLabels.js';
import type { CompareDetail, CompareItem, CompareSide, CompareStatus } from './types.js';

const NO_ACCESS = ['none', 'off'];

// The detail that shows two spellings of a name
const NAME = 'name';

const MAX_VALUE_LENGTH = 80;

const RIGHTS_KINDS = ['fieldPermissions', 'objectPermissions'];
// The rights that can be said as "can read and edit"
const VERB_RIGHTS = ['read', 'create', 'edit', 'delete'];

// Entries of a profile that are compared as properties, with a key such as "customPermissions.Approve"
const ENTRY_THINGS: Record<string, string> = {
  customMetadataTypeAccesses: 'CustomMetadataType',
  customPermissions: 'CustomPermission',
  customSettingAccesses: 'CustomSetting',
};

const ACRONYMS = ['api', 'id', 'ip', 'url'];

// The word that names the thing in the sentence keys of a kind
const KIND_THINGS: Record<string, string> = {
  applicationVisibilities: 'App',
  classAccesses: 'ApexClass',
  flowAccesses: 'Flow',
  pageAccesses: 'Page',
  recordTypeVisibilities: 'RecordType',
  tabSettings: 'Tab',
  tabVisibilities: 'Tab',
  userPermissions: 'UserPermission',
};

// The words of Setup for the settings whose tag says little
const SETTING_NAME_KEYS: Record<string, string> = {
  columns: 'orgCompareSettingColumns',
  criteriaItems: 'orgCompareSettingFilters',
  customValue: 'orgCompareSettingPicklistValues',
  dashboardFilters: 'orgCompareSettingFilters',
  filter: 'orgCompareSettingFilters',
  filters: 'orgCompareSettingFilters',
  inlineHelpText: 'orgCompareSettingHelpText',
  layoutSections: 'orgCompareSettingSections',
  picklistValues: 'orgCompareSettingPicklistValues',
  sections: 'orgCompareSettingSections',
  sorted: 'orgCompareSettingSortedValues',
  standardValue: 'orgCompareSettingPicklistValues',
  valueSet: 'orgCompareSettingPicklistValues',
  'valueSet.controllingField': 'orgCompareSettingControllingField',
  'valueSet.restricted': 'orgCompareSettingRestrictedPicklist',
  'valueSet.valueSetDefinition': 'orgCompareSettingPicklistValues',
  'valueSet.valueSetDefinition.sorted': 'orgCompareSettingSortedValues',
  'valueSet.valueSetDefinition.value': 'orgCompareSettingPicklistValues',
  'valueSet.valueSetName': 'orgCompareSettingGlobalValueSet',
  'valueSet.valueSettings': 'orgCompareSettingFieldDependencies',
};

// Tags of the steps of a flow, with their names in Flow Builder
const FLOW_STEPS: Record<string, string> = {
  actionCalls: 'Actions',
  apexPluginCalls: 'Apex Plugins',
  assignments: 'Assignments',
  collectionProcessors: 'Collections',
  customErrors: 'Custom Errors',
  decisions: 'Decisions',
  loops: 'Loops',
  orchestratedStages: 'Stages',
  recordCreates: 'Create Records',
  recordDeletes: 'Delete Records',
  recordLookups: 'Get Records',
  recordRollbacks: 'Roll Back Records',
  recordUpdates: 'Update Records',
  screens: 'Screens',
  steps: 'Steps',
  subflows: 'Subflows',
  transforms: 'Transforms',
  waits: 'Waits',
};

const FLOW_STATUS_KEYS: Record<string, string> = {
  Active: 'orgCompareFlowStatusActive',
  Draft: 'orgCompareFlowStatusDraft',
  InvalidDraft: 'orgCompareFlowStatusInvalidDraft',
  Obsolete: 'orgCompareFlowStatusObsolete',
};

// Texts of the user, where "true" is a word and not a setting that is on
const FREE_TEXT = /^(value|text|content|subject|name|fullName)$|(label|text|description|formula|message|value)$/i;

const VALUE_KEYS: Record<string, string> = {
  read: 'orgCompareRightRead',
  create: 'orgCompareRightCreate',
  edit: 'orgCompareRightEdit',
  delete: 'orgCompareRightDelete',
  'view all': 'orgCompareRightViewAll',
  'modify all': 'orgCompareRightModifyAll',
  'view all fields': 'orgCompareRightViewAllFields',
  on: 'orgCompareValueEnabled',
  default: 'orgCompareValueDefault',
  'person account default': 'orgCompareValuePersonAccountDefault',
  DefaultOn: 'orgCompareValueShownByDefault',
  DefaultOff: 'orgCompareValueHiddenByDefault',
  Visible: 'orgCompareValueVisible',
  Available: 'orgCompareValueAvailable',
};

export function describeItem(item: Omit<CompareItem, 'description'>, source: CompareSide, target: CompareSide): string {
  const sides = { source: source.label, target: target.label };
  switch (item.status) {
    case 'added':
    case 'removed': {
      const label = item.status === 'added' ? source.label : target.label;
      if (!item.accessChanges) {
        return t('orgCompareOnlyIn', { label });
      }
      const key = item.accessChanges === 1 ? 'orgCompareOnlyInWithAccessOne' : 'orgCompareOnlyInWithAccessMany';
      return t(key, { label, count: item.accessChanges });
    }
    case 'same': {
      if (!item.notInSource) {
        return t('orgCompareTheSame');
      }
      const key = item.notInSource === 1 ? 'orgCompareTheSameWithExtraAccessOne' : 'orgCompareTheSameWithExtraAccessMany';
      return t(key, { ...sides, count: item.notInSource });
    }
    case 'notCompared':
      return t('orgCompareCouldNotBeCompared', { reason: item.reason?.replace(/[.\s]*[\r\n]+\s*/g, '; ') });
  }
  const changes = describeChanged(item, source, target);
  const extraAccessKey = item.notInSource === 1 ? 'orgCompareAndExtraAccessOne' : 'orgCompareAndExtraAccessMany';
  const sentence = item.notInSource ? t(extraAccessKey, { ...sides, sentence: changes, count: item.notInSource }) : changes;
  return item.childrenNotCompared ? t('orgCompareAndChildrenNotCompared', { sentence, items: joinNames(item.childrenNotCompared) }) : sentence;
}

/** The name of a metadata type in Setup, or the metadata name of a type that has none here */
export function describeType(type: string): string {
  return type in TYPE_LABEL_KEYS ? t(TYPE_LABEL_KEYS[type]) : type;
}

/** The result of an item in a few words, for a count or a column */
export function describeStatus(status: CompareStatus, source: CompareSide, target: CompareSide): string {
  switch (status) {
    case 'added':
      return t('orgCompareOnlyIn', { label: source.label });
    case 'removed':
      return t('orgCompareOnlyIn', { label: target.label });
    case 'changed':
      return t('orgCompareDifferent');
    case 'same':
      return t('orgCompareTheSame');
    case 'notCompared':
      return t('orgCompareNotCompared');
  }
}

/** The differences that are not listed, as a sentence of its own */
export function describeUnlisted(count: number): string {
  return t(count === 1 ? 'orgCompareUnlistedAccessOne' : 'orgCompareUnlistedAccessMany', { count });
}

function describeChanged(item: Omit<CompareItem, 'description'>, source: CompareSide, target: CompareSide): string {
  const sides = { source: source.label, target: target.label };
  const apiVersion = item.details.find(isApiVersion);
  if (item.apiVersionOnly && apiVersion) {
    const values = { ...sides, sourceValue: apiVersion.source, targetValue: apiVersion.target };
    if (!apiVersion.target) {
      return t('orgCompareOnlyApiVersionInSource', values);
    }
    return t(apiVersion.source ? 'orgCompareOnlyApiVersionDiffers' : 'orgCompareOnlyApiVersionInTarget', values);
  }
  const sentence = describeDifferences(item, source, target);
  // Without any detail, the count of the unlisted differences is the whole sentence
  if (!item.unlistedEntries || item.details.length === 0) {
    return sentence;
  }
  const key = item.unlistedEntries === 1 ? 'orgCompareAndOneUnlistedAccess' : 'orgCompareAndUnlistedAccess';
  return t(key, { sentence, count: item.unlistedEntries });
}

function describeDifferences(item: Omit<CompareItem, 'description'>, source: CompareSide, target: CompareSide): string {
  // The API version alone would hide that something else differs too
  const first = item.details.find((detail) => !isApiVersion(detail));
  if (!first) {
    return item.unlistedEntries ? describeUnlisted(item.unlistedEntries) : t('orgCompareContentDiffers');
  }
  const sentence = countOthers(describeDetail(first, item, source, target), item);
  return item.contentDiffers ? t('orgCompareAndContentDiffers', { sentence }) : sentence;
}

function countOthers(sentence: string, item: Omit<CompareItem, 'description'>): string {
  const count = item.details.length - 1;
  if (count === 0) {
    return sentence;
  }
  if (item.details.length >= MAX_DETAILS && !TYPES_COMPARED_ELSEWHERE.includes(item.type)) {
    return t('orgCompareAndAtLeastMoreDifferences', { sentence, count });
  }
  return t(count === 1 ? 'orgCompareAndOneMoreDifference' : 'orgCompareAndMoreDifferences', { sentence, count });
}

export function describeDetail(detail: CompareDetail, item: Pick<CompareItem, 'type' | 'name'>, source: CompareSide, target: CompareSide): string {
  const sides = { name: item.name, source: source.label, target: target.label };
  if (detail.kind === NAME) {
    return t('orgCompareNameCaseDiffers', { ...sides, sourceValue: detail.source, targetValue: detail.target });
  }
  if (detail.kind === 'layoutAssignments') {
    return describeLayout(detail, sides);
  }
  if (RIGHTS_KINDS.includes(detail.kind)) {
    return describeRights(detail, sides);
  }
  if (detail.kind === 'userPermissions') {
    return describeAccessSetting(detail, KIND_THINGS[detail.kind], toWords(detail.key), sides);
  }
  if (detail.kind in KIND_THINGS) {
    return describeAccessSetting(detail, KIND_THINGS[detail.kind], detail.key, sides);
  }
  if (isAccessEntry(detail.key)) {
    const [tag, ...entry] = detail.key.split('.');
    return describeAccessSetting(detail, ENTRY_THINGS[tag], entry.join('.'), sides);
  }
  if (isFlowStatus(detail, item.type)) {
    return describeFlowStatus(detail, sides, source.kind === 'local');
  }
  return describeProperty(detail, item.type, sides);
}

/** The value of one side of a difference, as shown in a report column */
export function describeValue(detail: CompareDetail, value: string | null, itemType: string): string {
  // A whole list is written as JSON, which says nothing to the reader
  if (!hasValue(detail) || [detail.source, detail.target].some(isList)) {
    return '';
  }
  const isAccess = !['property', NAME].includes(detail.kind) || isAccessEntry(detail.key);
  if (!value) {
    return t('orgCompareValueNotSet');
  }
  if (detail.kind === 'layoutAssignments') {
    return value === 'none' ? t('orgCompareValueNotSet') : toLayoutName(value);
  }
  if (isFlowStatus(detail, itemType)) {
    return toFlowStatus(value);
  }
  if (!isAccess) {
    return isSwitch(detail) ? toOnOrOff(value) : value;
  }
  return NO_ACCESS.includes(value) ? t('orgCompareValueNoAccess') : listValues(value);
}

type Sides = { name: string; source: string; target: string };

function describeRights(detail: CompareDetail, sides: Sides): string {
  const item = detail.key;
  const [sourceValue, targetValue] = [detail.source ?? 'none', detail.target ?? 'none'];
  const [sourceRights, targetRights] = [sourceValue, targetValue].map((value) => (NO_ACCESS.includes(value) ? [] : value.split(', ')));
  if ([...sourceRights, ...targetRights].some((right) => !VERB_RIGHTS.includes(right))) {
    return describeRightsList(sourceRights, targetRights, { ...sides, item });
  }
  const values = { ...sides, item, sourceRights: listValues(sourceValue), targetRights: listValues(targetValue) };
  if (NO_ACCESS.includes(targetValue)) {
    return t('orgCompareRightsOnlySource', values);
  }
  if (NO_ACCESS.includes(sourceValue)) {
    return t('orgCompareRightsOnlyTarget', values);
  }
  if (targetRights.every((right) => sourceRights.includes(right))) {
    return t('orgCompareRightsFewerInTarget', values);
  }
  if (sourceRights.every((right) => targetRights.includes(right))) {
    return t('orgCompareRightsFewerInSource', values);
  }
  return t('orgCompareRightsDiffer', values);
}

function describeRightsList(sourceRights: string[], targetRights: string[], sides: Sides & { item: string }): string {
  const values = { ...sides, sourceRights: joinWithCommas(sourceRights.map(translateValue)), targetRights: joinWithCommas(targetRights.map(translateValue)) };
  if (targetRights.length === 0) {
    return t('orgCompareRightsListOnlySource', values);
  }
  if (sourceRights.length === 0) {
    return t('orgCompareRightsListOnlyTarget', values);
  }
  return t('orgCompareRightsListDiffer', values);
}

function describeAccessSetting(detail: CompareDetail, thing: string, item: string, sides: Sides): string {
  const values = { ...sides, item };
  if (NO_ACCESS.includes(detail.target ?? 'none')) {
    return t(`orgCompareHas${thing}OnlySource`, values);
  }
  if (NO_ACCESS.includes(detail.source ?? 'none')) {
    return t(`orgCompareHas${thing}OnlyTarget`, values);
  }
  const settings = { ...values, sourceValue: listValues(detail.source as string), targetValue: listValues(detail.target as string) };
  return t(`orgCompareHas${thing}Differs`, settings);
}

function describeLayout(detail: CompareDetail, sides: Sides): string {
  const [sourceLayout, targetLayout] = [detail.source ?? 'none', detail.target ?? 'none'];
  // The key is a record type, such as Case.Support, which also has a layout for CaseClose
  const object = [sourceLayout, targetLayout].find((layout) => layout !== 'none')?.split('-')[0];
  const item = object && object !== detail.key.split('.')[0] ? `${detail.key} (${object})` : detail.key;
  const values = { ...sides, item, sourceValue: toLayoutName(sourceLayout), targetValue: toLayoutName(targetLayout) };
  if (targetLayout === 'none') {
    return t('orgCompareLayoutOnlySource', values);
  }
  if (sourceLayout === 'none') {
    return t('orgCompareLayoutOnlyTarget', values);
  }
  return t('orgCompareLayoutDiffers', values);
}

// A retrieve returns the latest version of a flow, and the active one can be older
function describeFlowStatus(detail: CompareDetail, sides: Sides, sourceIsLocal: boolean): string {
  const values = { ...sides, sourceValue: toFlowStatus(detail.source), targetValue: toFlowStatus(detail.target) };
  const [isActiveInSource, isActiveInTarget] = [detail.source, detail.target].map((status) => status === 'Active');
  // A project has one version only
  if (sourceIsLocal) {
    return t(isActiveInTarget ? 'orgCompareFlowProject' : 'orgCompareFlowProjectOlderInTarget', values);
  }
  if (isActiveInTarget) {
    return t('orgCompareFlowLatestOlderInSource', values);
  }
  return t(isActiveInSource ? 'orgCompareFlowLatestOlderInTarget' : 'orgCompareFlowLatestOlderInBoth', values);
}

function toFlowStatus(status: string | null): string {
  if (!status) {
    return t('orgCompareFlowStatusNone');
  }
  return status in FLOW_STATUS_KEYS ? t(FLOW_STATUS_KEYS[status]) : status;
}

function describeProperty(detail: CompareDetail, itemType: string, sides: Sides): string {
  const property = toPropertyName(detail.key, itemType);
  if (!hasValue(detail)) {
    return describeSetting(detail, { ...sides, property });
  }
  if ([detail.source, detail.target].some(isList)) {
    return t('orgComparePropertyListDiffers', { ...sides, property });
  }
  const [sourceValue, targetValue] = [detail.source, detail.target].map((value) => (value ? toShortLine(isSwitch(detail) ? toOnOrOff(value) : value) : ''));
  const values = { ...sides, property, sourceValue, targetValue };
  // Masked secrets, cut texts and empty values would show twice the same thing
  if (sourceValue === targetValue) {
    return t('orgComparePropertyHiddenDifference', values);
  }
  if (!targetValue) {
    return t('orgComparePropertyOnlySource', values);
  }
  if (!sourceValue) {
    return t('orgComparePropertyOnlyTarget', values);
  }
  return t('orgComparePropertyDiffers', values);
}

/** A list, or another setting without a value to show */
function describeSetting(detail: CompareDetail, values: Sides & { property: string }): string {
  if (detail.otherOrderOnly) {
    return t(detail.otherOrderInside ? 'orgCompareSettingInOtherOrderInside' : 'orgCompareSettingInOtherOrder', values);
  }
  switch (detail.status) {
    case 'added':
      return t('orgCompareSettingOnlySource', values);
    case 'removed':
      return t('orgCompareSettingOnlyTarget', values);
    default:
      return t('orgCompareSettingDiffers', values);
  }
}

function toPropertyName(key: string, itemType: string): string {
  if (key in SETTING_NAME_KEYS) {
    return t(SETTING_NAME_KEYS[key]);
  }
  if (itemType === 'Flow' && key === 'start') {
    return t('orgCompareSettingFlowStart');
  }
  if (itemType === 'Flow' && key in FLOW_STEPS) {
    return `${t('orgCompareSettingFlowSteps')} (${FLOW_STEPS[key]})`;
  }
  const [tag, ...parents] = key.split('.').reverse();
  const knownWord = tag === 'apiVersion' ? 'orgCompareApiVersion' : SETTING_NAME_KEYS[tag];
  const word = knownWord ? t(knownWord) : toWords(tag);
  return parents.length > 0 ? `${word} (${parents.reverse().join('.')})` : word;
}

function isSwitch({ key, source, target }: CompareDetail): boolean {
  return !FREE_TEXT.test(key.split('.').pop() as string) && [source, target].every((value) => value === null || value === '' || value === 'true' || value === 'false');
}

function toOnOrOff(value: string): string {
  return t(value === 'true' ? 'orgCompareValueOn' : 'orgCompareValueOff');
}

function toShortLine(value: string): string {
  const line = value.replace(/\s*[\r\n]+\s*/g, ' ');
  return line.length > MAX_VALUE_LENGTH ? `${line.slice(0, MAX_VALUE_LENGTH - 3)}...` : line;
}

/** "read, create, edit" gives "read, create and edit", each word translated. An unknown one is kept */
function listValues(text: string): string {
  const words = text.split(', ').map(translateValue);
  const last = words.pop() as string;
  return words.length === 0 ? last : t('orgCompareListAnd', { first: joinWithCommas(words), last });
}

function translateValue(value: string): string {
  return value in VALUE_KEYS ? t(VALUE_KEYS[value]) : value;
}

function joinWithCommas(words: string[]): string {
  return words.length === 0 ? '' : words.reduce((list, word) => t('orgCompareListComma', { first: list, last: word }));
}

// A list of settings compared as a whole is written as JSON, and may be cut at both ends
function isList(value: string | null): boolean {
  return value !== null && (value.startsWith('[{') || value.startsWith('["') || (value.startsWith('...') && value.includes('":"')));
}

// "loginIpRanges" and "EditHTMLTemplates" give "Login IP ranges" and "Edit HTML templates"
function toWords(tag: string): string {
  const words = tag
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .split(' ')
    .map((word) => (/^[A-Z]{2,}$/.test(word) || ACRONYMS.includes(word.toLowerCase()) ? word.toUpperCase() : word.toLowerCase()))
    .join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// "Account-Sales Layout" is the layout "Sales Layout" of Account
function toLayoutName(layout: string): string {
  return layout.slice(layout.indexOf('-') + 1);
}

function isAccessEntry(key: string): boolean {
  const [tag, ...entry] = key.split('.');
  return tag in ENTRY_THINGS && entry.length > 0;
}

function isFlowStatus(detail: CompareDetail, itemType: string): boolean {
  return itemType === 'Flow' && detail.kind === 'property' && detail.key === 'status';
}

function isApiVersion(detail: CompareDetail): boolean {
  return detail.kind === 'property' && detail.key.split('.').pop() === 'apiVersion';
}
