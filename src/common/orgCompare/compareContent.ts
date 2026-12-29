import type { SourceComponent } from '@salesforce/source-deploy-retrieve';
import { XMLValidator } from 'fast-xml-parser';
import { isDeepStrictEqual } from 'util';
import fs from '../utils/fsUtils.js';
import { t } from '../utils/i18n.js';
import { decodeName, isSameFile, normalizeKey, readItem, readItemXml, TAGS_NOT_DEPLOYED, type ParsedFiles } from '../utils/orgCompareUtils.js';
import { redactSecretsDeep, stringifyWithoutCredentials } from '../utils/secretMaskingUtils.js';
import type { CompareDetail } from './types.js';

type Tags = Record<string, unknown>;

/** One file on each side, null when the side does not have it */
export interface FilePair {
  source: string | null;
  target: string | null;
}

export interface ContentComparison {
  same: boolean;
  apiVersionOnly: boolean;
  // Files that are not XML differ, or something that no detail tells
  contentDiffers: boolean;
  details: CompareDetail[];
  // Also those left out of the details
  detailCount: number;
  differentFiles: FilePair[];
}

interface XmlPart {
  file: string;
  // Written before the tags in the details, empty for the item itself
  prefix: string;
  rootTag: string;
  tags: Tags;
  apiVersion: number;
}

interface ItemContent {
  // The item itself and its children that are never listed as items, by type and full name
  parts: Map<string, XmlPart>;
  files: Map<string, string>;
}

export const MAX_DETAILS = 20;
const MAX_TEXT_LENGTH = 200;
const TEXT_BEFORE_DIFFERENCE = 40;

// Lists whose order means nothing, and the tag that identifies an entry
export const LIST_KEYS: Record<string, string> = {
  applicationVisibilities: 'application',
  classAccesses: 'apexClass',
  cleanRules: 'developerName',
  customLabels: 'name',
  customMetadataTypeAccesses: 'name',
  customPermissions: 'name',
  customSettingAccesses: 'name',
  fieldMappings: 'developerName',
  fieldPermissions: 'field',
  flowAccesses: 'flow',
  objectPermissions: 'object',
  pageAccesses: 'apexPage',
  recordTypeVisibilities: 'recordType',
  tabSettings: 'tab',
  tabVisibilities: 'tab',
  userPermissions: 'name',
};
const TRANSLATIONS_TAG = /Translations?$/;

// Wrappers whose own settings are compared one by one: "restricted" is not a picklist value
const TAGS_READ_INSIDE = ['valueSet', 'valueSetDefinition'];

// Directly under an item, an empty tag says nothing, except these: an empty list of actions, cards or fields replaces the default one,
// an empty feedLayout turns on the feed view, a rule entry without criteria takes every record, and a column takes its place
const TAGS_MEANINGFUL_WHEN_EMPTY = ['quickActionList', 'relatedContent', 'miniLayout', 'feedLayout', 'ruleEntry', 'formColumns', 'sharedFrom', 'sharedTo'];

// Files already checked, for the comparisons that share their parsed files
const fileChecks = new WeakMap<ParsedFiles, Map<string, Promise<void>>>();

/** Any difference counts, whichever side has it. The children listed as items of their own are not compared with their parent. */
export async function compareContent(source: SourceComponent[], target: SourceComponent[], parsedFiles: ParsedFiles): Promise<ContentComparison> {
  const sourceContent = await readContent(source, parsedFiles);
  const targetContent = withNameOf(source[0], target[0], await readContent(target, parsedFiles));
  const partKeys = [...new Set([...sourceContent.parts.keys(), ...targetContent.parts.keys()])];
  let sameTags = true;
  let sameApiVersion = true;
  const details: CompareDetail[] = [];
  const differentFiles: FilePair[] = [];
  for (const partKey of partKeys) {
    const sourcePart = sourceContent.parts.get(partKey);
    const targetPart = targetContent.parts.get(partKey);
    const hasSameTags = sourcePart?.rootTag === targetPart?.rootTag && isDeepStrictEqual(sourcePart?.tags, targetPart?.tags);
    const hasSameApiVersion = sourcePart?.apiVersion === targetPart?.apiVersion;
    if (!hasSameTags || !hasSameApiVersion) {
      differentFiles.push({ source: sourcePart?.file ?? null, target: targetPart?.file ?? null });
    }
    sameTags = sameTags && hasSameTags;
    sameApiVersion = sameApiVersion && hasSameApiVersion;
    details.push(...describeChangedTags((sourcePart ?? targetPart)?.prefix ?? '', tagsWithApiVersion(sourcePart), tagsWithApiVersion(targetPart)));
  }
  const differentContents = await listDifferentFiles(sourceContent.files, targetContent.files);
  differentFiles.push(...differentContents);
  const sameContent = sameTags && differentContents.length === 0;
  // The first detail is the one that a sentence gives
  const isFlow = source[0].type.name === 'Flow';
  const rankOf = (detail: CompareDetail) => (isFlow && detail.key === 'status' ? 0 : hasValue(detail) ? 1 : 2);
  const sortedDetails = [...details].sort((a, b) => rankOf(a) - rankOf(b));
  return {
    same: sameContent && sameApiVersion,
    apiVersionOnly: sameContent && !sameApiVersion,
    contentDiffers: differentContents.length > 0 || (!sameTags && details.length === 0),
    details: sortedDetails.slice(0, MAX_DETAILS),
    detailCount: sortedDetails.length,
    differentFiles,
  };
}

/** Every file of an item, without those of the children that are items of their own */
export async function listItemFiles(components: SourceComponent[], parsedFiles: ParsedFiles): Promise<string[]> {
  const { parts, files } = await readContent(components, parsedFiles);
  return [...[...parts.values()].map((part) => part.file), ...files.values()];
}

/** False for a setting that is not plain text, such as a list */
export function hasValue(detail: CompareDetail): boolean {
  return detail.source !== null || detail.target !== null;
}

// Two spellings of a name are one item: its parts and files are matched as if the target had the name of the source
function withNameOf(source: SourceComponent, target: SourceComponent, content: ItemContent): ItemContent {
  const [sourceName, targetName] = [decodeName(source.fullName), decodeName(target.fullName)];
  if (sourceName === targetName) {
    return content;
  }
  const lastPart = (name: string) => name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('.')) + 1);
  const renamedPart = ([key, part]: [string, XmlPart]): [string, XmlPart] => {
    const tags = part.tags.fullName === lastPart(targetName) ? { ...part.tags, fullName: lastPart(sourceName) } : part.tags;
    return [key.replace(`:${targetName}`, () => `:${sourceName}`), { ...part, tags }];
  };
  return {
    parts: new Map([...content.parts].map(renamedPart)),
    files: new Map([...content.files].map(([name, file]) => [withNameInPath(name, lastPart(targetName), lastPart(sourceName)), file])),
  };
}

// The files of an item are named after it, those of an Aura component with a suffix too, as in "cardController.js"
function withNameInPath(file: string, oldName: string, newName: string): string {
  const renamed = (part: string) => (part.startsWith(oldName) && /^((Controller|Helper|Renderer)?\.|$)/.test(part.slice(oldName.length)) ? newName + part.slice(oldName.length) : part);
  return file.split('/').map(renamed).join('/');
}

async function readContent(components: SourceComponent[], parsedFiles: ParsedFiles): Promise<ItemContent> {
  const parts = new Map<string, XmlPart>();
  const unlistedChildren: SourceComponent[] = [];
  await checkXmlFiles(components, parsedFiles);
  for (const component of components) {
    unlistedChildren.push(...component.getChildren().filter((child) => !child.isAddressable));
  }
  const { xml, contents } = await readItem(components, parsedFiles);
  for (const item of [...components, ...unlistedChildren]) {
    const key = normalizeKey(item.type.name, item.fullName);
    const isUnlistedChild = !item.isAddressable;
    const parsedFile = item.xml && parsedFiles.get(item.xml);
    // readItem keeps a single entry of a permission set file when the entry has the name of the file
    const itemXml = isUnlistedChild && item.xml !== item.parent?.xml ? readItemXml(parsedFile) : xml.get(key);
    if (itemXml && parsedFile) {
      parts.set(key, { file: item.xml as string, ...toXmlPart(isUnlistedChild ? `${item.name}.` : '', itemXml, parsedFile) });
    }
  }
  return { parts, files: contents };
}

/** Throws when a file of the components, or of their children, is malformed */
export async function checkXmlFiles(components: SourceComponent[], parsedFiles: ParsedFiles): Promise<void> {
  for (const component of components) {
    // Checked before getChildren(), which reads the file of the parent
    await checkXmlFile(component.xml, parsedFiles);
    for (const file of new Set(component.getChildren().map((child) => child.xml))) {
      await checkXmlFile(file, parsedFiles);
    }
  }
}

export function checkXmlFile(file: string | undefined, parsedFiles: ParsedFiles): Promise<void> {
  if (!file?.endsWith('.xml')) {
    return Promise.resolve();
  }
  const checks = fileChecks.get(parsedFiles) ?? new Map<string, Promise<void>>();
  fileChecks.set(parsedFiles, checks);
  const check = checks.get(file) ?? validateXmlFile(file);
  checks.set(file, check);
  return check;
}

// The parser accepts a broken or empty file, and two of them would look the same
export async function validateXmlFile(file: string): Promise<void> {
  const validation = XMLValidator.validate(await fs.readFile(file, 'utf8'));
  if (validation !== true) {
    throw new Error(t('orgCompareReasonBrokenFile', { file, message: validation.err.msg, line: validation.err.line }));
  }
}

/** Secrets are masked and long texts are cut around their first difference */
export function describeChangedProperty(tag: string, source: string | undefined, target: string | undefined, prefix = ''): CompareDetail {
  const [sourceText, targetText] = toExcerpts(withoutSecrets(tag, source), withoutSecrets(tag, target));
  return {
    kind: 'property',
    key: `${prefix}${tag}`,
    status: source === undefined ? 'removed' : target === undefined ? 'added' : 'changed',
    source: sourceText,
    target: targetText,
  };
}

/** The same value whatever the order of the entries and of their tags, at any depth */
export function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return sortByText(value.map(sortDeep), (entry) => JSON.stringify(entry));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(sortByText(Object.entries(value), ([name]) => name).map(([name, entry]) => [name, sortDeep(entry)]));
  }
  return String(value);
}

function sortByText<T>(values: T[], textOf: (value: T) => string): T[] {
  return [...values].sort((a, b) => (textOf(a) < textOf(b) ? -1 : Number(textOf(a) > textOf(b))));
}

function toXmlPart(prefix: string, itemXml: { content: unknown; apiVersion: number }, parsedFile: any): Omit<XmlPart, 'file'> {
  const content = itemXml.content as Tags;
  const [rootTag, ...otherTags] = Object.keys(content);
  const root = content[rootTag];
  // An item written in the file of its parent has no root tag
  if (otherTags.length > 0 || !isObject(root)) {
    return { prefix, rootTag: '', tags: sortKeyedLists('', withoutEmptyTags(content)), apiVersion: itemXml.apiVersion };
  }
  // readItem leaves these tags out, as its other callers prepare a deployment
  const tagsNotDeployed = (TAGS_NOT_DEPLOYED[rootTag] ?? []).filter((tag) => typeof parsedFile[rootTag][tag] === 'string');
  const tags = { ...root, ...Object.fromEntries(tagsNotDeployed.map((tag) => [tag, parsedFile[rootTag][tag]])) };
  return { prefix, rootTag, tags: sortKeyedLists(rootTag, withoutEmptyTags(tags)), apiVersion: itemXml.apiVersion };
}

// Deeper tags are kept: <sharedTo><allInternalUsers/></sharedTo> shares with everybody. A tag with an attribute is read as an object, so it is not empty.
function withoutEmptyTags(tags: Tags): Tags {
  return Object.fromEntries(Object.entries(tags).filter(([tag, value]) => value !== '' || TAGS_MEANINGFUL_WHEN_EMPTY.includes(tag)));
}

function sortKeyedLists(rootTag: string, tags: Tags): Tags {
  return Object.fromEntries(
    Object.entries(tags).map(([tag, tagValue]) => {
      const sortInside = (entry: unknown) => (tag in LIST_KEYS && isObject(entry) ? sortKeyedLists('', entry) : entry);
      const value: any = Array.isArray(tagValue) ? tagValue.map(sortInside) : sortInside(tagValue);
      const keyTag = LIST_KEYS[tag] ?? (TRANSLATIONS_TAG.test(rootTag) || TRANSLATIONS_TAG.test(tag) ? 'name' : undefined);
      if (!keyTag || !Array.isArray(value) || !value.every((entry) => typeof entry?.[keyTag] === 'string')) {
        return [tag, value];
      }
      return [tag, [...value].sort((a, b) => (a[keyTag] < b[keyTag] ? -1 : Number(a[keyTag] > b[keyTag])))];
    })
  );
}

async function listDifferentFiles(sourceFiles: Map<string, string>, targetFiles: Map<string, string>): Promise<FilePair[]> {
  const differentFiles: FilePair[] = [];
  for (const name of new Set([...sourceFiles.keys(), ...targetFiles.keys()])) {
    const [source, target] = [sourceFiles.get(name) ?? null, targetFiles.get(name) ?? null];
    if (source === null || target === null || !(await isSameFile(source, target))) {
      differentFiles.push({ source, target });
    }
  }
  return differentFiles;
}

function describeChangedTags(prefix: string, sourceTags: Tags, targetTags: Tags): CompareDetail[] {
  const details: CompareDetail[] = [];
  for (const tag of new Set([...Object.keys(sourceTags), ...Object.keys(targetTags)])) {
    const [source, target] = [sourceTags[tag], targetTags[tag]];
    if (isDeepStrictEqual(source, target)) {
      continue;
    }
    if (isTextOrAbsent(source) && isTextOrAbsent(target)) {
      details.push(describeChangedProperty(tag, source, target, prefix));
    } else if (TAGS_READ_INSIDE.includes(tag) && isObject(source) && isObject(target)) {
      details.push(...describeChangedTags(`${prefix}${tag}.`, source, target));
    } else {
      details.push(describeChangedSetting(`${prefix}${tag}`, source, target));
    }
  }
  return details;
}

function describeChangedSetting(key: string, source: unknown, target: unknown): CompareDetail {
  const status = source === undefined ? 'removed' : target === undefined ? 'added' : 'changed';
  const otherOrderOnly = status === 'changed' && isDeepStrictEqual(sortDeep(source), sortDeep(target));
  const otherOrder = otherOrderOnly ? { otherOrderOnly, ...(haveEntriesMoved(source, target) ? {} : { otherOrderInside: true }) } : {};
  return { kind: 'property', key, status, source: null, target: null, ...otherOrder };
}

function haveEntriesMoved(source: unknown, target: unknown): boolean {
  return Array.isArray(source) && Array.isArray(target) && source.some((entry, index) => !isDeepStrictEqual(sortDeep(entry), sortDeep(target[index])));
}

function tagsWithApiVersion(part: XmlPart | undefined): Tags {
  return { ...part?.tags, ...(part?.apiVersion ? { apiVersion: part.apiVersion.toFixed(1) } : {}) };
}

function isTextOrAbsent(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function withoutSecrets(tag: string, value: string | undefined): string | null {
  return value === undefined ? null : redactSecretsDeep(JSON.parse(stringifyWithoutCredentials({ [tag]: value })))[tag];
}

function toExcerpts(source: string | null, target: string | null): (string | null)[] {
  let start = 0;
  if (source !== target && isTooLong(source) && isTooLong(target)) {
    let firstDifference = 0;
    while (source[firstDifference] === target[firstDifference]) {
      firstDifference++;
    }
    start = Math.max(0, firstDifference - TEXT_BEFORE_DIFFERENCE);
  }
  return [source, target].map((text) => {
    if (!isTooLong(text)) {
      return text;
    }
    const end = start + MAX_TEXT_LENGTH;
    return `${start > 0 ? '...' : ''}${text.slice(start, end)}${end < text.length ? '...' : ''}`;
  });
}

function isTooLong(text: string | null): text is string {
  return text !== null && text.length > MAX_TEXT_LENGTH;
}

function isObject(value: unknown): value is Tags {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
