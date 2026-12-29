import * as path from 'node:path';
import { SfProject } from '@salesforce/core';
import { ComponentSet, type RegistryAccess, type SourceComponent } from '@salesforce/source-deploy-retrieve';
import { isBinaryMetadataFile } from '../utils/backpromoteRules.js';
import fs from '../utils/fsUtils.js';
import { t } from '../utils/i18n.js';
import {
  createRetrieveProject,
  decodeName,
  describeRetrieveProblems,
  groupByKey,
  listItemsNotFoundInOrg,
  normalizeKey,
  retrieveIntoBlankProject,
  type BlankProjectRetrieveRunners,
  type ParsedFiles,
} from '../utils/orgCompareUtils.js';
import { maskCredentialsInText } from '../utils/secretMaskingUtils.js';
import { checkXmlFile, compareContent, listItemFiles, MAX_DETAILS, type FilePair } from './compareContent.js';
import { readLocalComponents } from './localComponents.js';
import { ignoringCase, matchItems, type MatchedItem } from './nameCase.js';
import { joinNames } from './picks.js';
import { reasonOnSide } from './reasons.js';
import { findRefusedItems, findRefusedTypes } from './refusedItems.js';
import type { CompareDetail, CompareItem, ItemListing, ListedItem } from './types.js';

type ItemName = Pick<MatchedItem, 'type' | 'name' | 'targetName'>;

interface SideRead {
  components: SourceComponent[];
  // Only the items proven absent, by normalizeKey
  notFound: Set<string>;
  problem: string | null;
  // Items returned with an error of their own, by normalizeKey: their files can be incomplete
  failedItems?: Map<string, string>;
}

export interface SideReader {
  label: string;
  read(items: Record<string, string[]>): Promise<SideRead>;
}

/** What one side answered in all its reads, by normalizeKey */
interface SideAnswers {
  label: string;
  registry: RegistryAccess;
  listedKeys: Set<string>;
  // Items to read: only the reads that ask for one of them say something about it
  requestedKeys: Set<string>;
  found: Map<string, SourceComponent[]>;
  provenAbsent: Set<string>;
  // Parents that came back with all their children
  wholeParents: Set<string>;
  // Objects without a file of their own, known only through their children
  untrackedParents: Set<string>;
  problems: Map<string, string>;
  // Items that Salesforce refused, with its answer: they are not asked for again
  refused: Map<string, string>;
}

/** What does not depend on the item that is compared */
interface CompareContext {
  registry: RegistryAccess;
  parsedFiles: ParsedFiles;
  // True when the item has a result of its own, or when the result says why it has none
  isAccountedFor(item: ItemName): boolean;
  problems: Map<string, string[]>;
  batchCount: BatchCount;
}

/** The reads of the orgs, both sides together */
interface BatchCount {
  started: number;
  waiting: number;
  report(): void;
}

/** Items of one side to ask for in one read */
interface Batch {
  items: ListedItem[];
  // True when it is a failed batch without the items that Salesforce refused by their name or their type
  isRetryWithoutRefused: boolean;
}

/** One initial batch: its reads done and still to do, each one followed by the batches cut from it */
interface ReadingPlan {
  steps: (Batch | 'answered' | 'failed')[];
  lastProblem: string;
}

const MAX_ITEMS_PER_BATCH = 2500;
// Per org. Salesforce queues the retrieves it can not run yet, and a few are enough as most runs have one batch
const MAX_PARALLEL_READS = 3;
// Halving 2,500 items down to a bad one takes 13 failed reads in a row: after more, a few single items tell if the org still answers
const MAX_FAILED_READS_IN_A_ROW = 15;
const PROBED_ITEMS = 6;
// Compared entry by entry in a later step
export const TYPES_COMPARED_ELSEWHERE = ['Profile', 'PermissionSet'];
const ALL_ITEMS = '*';
// What sfdx-project.json says about the types and their files
const REGISTRY_OPTIONS = ['sourceBehaviorOptions', 'registryPresets', 'registryCustomizations'];

/** localProjectDir: the project on the other side, whose way of splitting files is then used here too. The registry is the one of that project */
export function createOrgReader(options: {
  username: string;
  label: string;
  apiVersion: string;
  runDir: string;
  commandThis: any;
  registry: RegistryAccess;
  localProjectDir?: string;
  runners?: Partial<BlankProjectRetrieveRunners>;
}): SideReader {
  const createBlankProject = async (runDir: string) => {
    const projectDir = await createRetrieveProject(runDir, options.apiVersion);
    if (options.localProjectDir) {
      await copyRegistryOptions(options.localProjectDir, projectDir);
    }
    return projectDir;
  };
  return {
    label: options.label,
    read: async (items) => {
      await fs.ensureDir(options.runDir);
      const { retrieved, projectDir } = await retrieveIntoBlankProject({
        runDir: await fs.mkdtemp(path.join(options.runDir, 'batch-')),
        packageContent: items,
        username: options.username,
        commandThis: options.commandThis,
        apiVersion: options.apiVersion,
        runners: { createBlankProject, ...options.runners },
      });
      const problem = describeRetrieveProblems(retrieved) || (retrieved?.status === 0 ? null : t('orgCompareReasonRetrieveFailed'));
      const components = ComponentSet.fromSource({ fsPaths: [path.join(projectDir, 'force-app')], registry: options.registry }).getSourceComponents().toArray();
      const notFound = withFolders(listItemsNotFoundInOrg(retrieved), items, options.registry);
      return { components, notFound, problem, failedItems: listFailedItems(retrieved, notFound) };
    },
  };
}

export function createLocalReader(projectDir: string, registry: RegistryAccess): SideReader {
  let projectContent: ReturnType<typeof loadProjectContent> | undefined;
  return {
    label: t('orgCompareYourProject'),
    read: async (items) => {
      projectContent = projectContent ?? loadProjectContent(projectDir, registry);
      const { componentsByKey, ignoredKeys, failedTypes } = await projectContent;
      const parents = new Set<SourceComponent>();
      const notFound = new Set<string>();
      for (const [type, names] of Object.entries(items)) {
        for (const key of names.map((name) => normalizeKey(type, name))) {
          const components = componentsByKey.get(key);
          if (components) {
            components.forEach((component) => parents.add(component.parent ?? component));
          } else if (!ignoredKeys.has(key) && !failedTypes.has(type)) {
            notFound.add(key);
          }
        }
      }
      return { components: [...parents], notFound, problem: null };
    },
  };
}

/** An item is on one side only when the other side is proven not to have it. Without a proof it is notCompared. */
export async function compareItems(
  source: ItemListing,
  target: ItemListing,
  sourceReader: SideReader,
  targetReader: SideReader,
  // onBatch is called before each read, only when an org needs several
  options: { sourceIsLocal: boolean; registry: RegistryAccess; onBatch?: (current: number, total: number) => void }
): Promise<CompareItem[]> {
  const { sourceIsLocal, registry, onBatch } = options;
  const failedItems = listFailedTypes(source, target, sourceReader.label, targetReader.label);
  const leftOutTypes = new Set([...failedItems.map((item) => item.type), ...TYPES_COMPARED_ELSEWHERE]);
  const isCompared = (item: ListedItem) => !leftOutTypes.has(item.type);
  const matchedItems = matchItems(source.items.filter(isCompared), target.items.filter(isCompared));
  const listedKeys = new Set(matchedItems.map(keyOfItem));
  const targetItems = matchedItems.map((item) => ({ ...item, name: item.targetName ?? item.name }));
  const comparedKeys = new Set([...listedKeys, ...targetItems.map(keyOfItem)]);
  const leftOutKeys = new Set([...(source.leftOutKeys ?? []), ...(target.leftOutKeys ?? [])]);
  const orgCount = sourceIsLocal ? 1 : 2;
  const batchCount: BatchCount = {
    started: 0,
    waiting: orgCount * Math.ceil(matchedItems.length / MAX_ITEMS_PER_BATCH),
    report() {
      const total = this.started + this.waiting;
      if (total > orgCount) {
        onBatch?.(this.started, total);
      }
    },
  };
  const context: CompareContext = {
    registry,
    batchCount,
    parsedFiles: new Map(),
    // The standard fields are compared after their object, except those that the project does not track
    isAccountedFor: (item) => leftOutTypes.has(item.type) || comparedKeys.has(keyOfItem(item)) || leftOutKeys.has(ignoringCase(item)) || isStandardField(item),
    problems: listProblems(source, target, sourceReader.label, targetReader.label),
  };
  const [sourceAnswers, targetAnswers] = await Promise.all([
    readSide(sourceReader, source, matchedItems, sourceIsLocal ? { ...context, batchCount: { started: 0, waiting: 0, report: () => {} } } : context),
    readSide(targetReader, target, targetItems, context),
  ]);

  const compared: CompareItem[] = [];
  for (const item of matchedItems) {
    if (sourceIsLocal && sourceAnswers.untrackedParents.has(keyOfItem(item))) {
      continue;
    }
    compared.push(await compareItem(item, sourceAnswers, targetAnswers, context));
    if (item.type === 'CustomObject' && !leftOutTypes.has('CustomField')) {
      for (const field of listStandardFields(item, sourceAnswers, targetAnswers)) {
        // Every org has the standard fields: a project without them only does not track them
        const isUntracked = sourceIsLocal && !sourceAnswers.found.has(keyOfItem(field));
        if (!listedKeys.has(keyOfItem(field)) && !isUntracked) {
          compared.push(await compareItem(field, sourceAnswers, targetAnswers, context));
        }
      }
    }
  }
  return [...failedItems, ...compared];
}

/** The items that can not be told apart from another one of the same side, by normalizeKey */
function listProblems(source: ItemListing, target: ItemListing, sourceLabel: string, targetLabel: string): Map<string, string[]> {
  const problems = new Map<string, string[]>();
  for (const [label, { items }] of [[sourceLabel, source], [targetLabel, target]] as const) {
    for (const item of items.filter(({ problem }) => problem)) {
      problems.set(keyOfItem(item), [...(problems.get(keyOfItem(item)) ?? []), reasonOnSide(label, item.problem as string)]);
    }
  }
  return problems;
}

function listFailedTypes(source: ItemListing, target: ItemListing, sourceLabel: string, targetLabel: string): CompareItem[] {
  const types = new Set([...source.failedTypes.keys(), ...target.failedTypes.keys()]);
  return [...types].map((type) => {
    const failures: [string, string | undefined][] = [
      [sourceLabel, source.failedTypes.get(type)],
      [targetLabel, target.failedTypes.get(type)],
    ];
    const reasons = failures.flatMap(([label, reason]) => (reason === undefined ? [] : [reasonOnSide(label, reason)]));
    return notCompared({ type, name: ALL_ITEMS }, reasons);
  });
}

async function compareItem(item: ItemName, source: SideAnswers, target: SideAnswers, context: CompareContext): Promise<CompareItem> {
  const { parsedFiles, problems } = context;
  const itemInTarget = { type: item.type, name: item.targetName ?? item.name };
  const sourceComponents = source.found.get(keyOfItem(item));
  const targetComponents = target.found.get(keyOfItem(itemInTarget));
  const files = { sourceFile: fileToOpen(sourceComponents), targetFile: fileToOpen(targetComponents) };
  const result = { type: item.type, name: item.name, description: '', ...files, details: [], ...(item.targetName ? { targetName: item.targetName } : {}) };
  const ownProblems = problems.get(keyOfItem(item)) ?? problems.get(keyOfItem(itemInTarget));
  if (ownProblems) {
    return notCompared(item, ownProblems, files);
  }
  let onlySideFiles: FilePair[] = [];
  try {
    if (sourceComponents && targetComponents) {
      const { same, apiVersionOnly, contentDiffers, details, detailCount, differentFiles } = await compareContent(sourceComponents, targetComponents, parsedFiles);
      const hiddenChildren = await listHiddenChildren(sourceComponents, targetComponents, context);
      const hasHiddenChildren = hiddenChildren.length > 0;
      if (hasHiddenChildren && same && !item.targetName) {
        return notCompared(item, [t('orgCompareReasonChildrenNotCompared', { items: joinNames(hiddenChildren) })], files);
      }
      const openedFiles = filesToOpen(files, differentFiles);
      const changed: CompareItem = {
        ...result,
        ...openedFiles,
        files: listFilePairs(openedFiles, differentFiles),
        status: 'changed',
        details,
        detailCount,
        ...(contentDiffers ? { contentDiffers } : {}),
        ...(hasHiddenChildren ? { childrenNotCompared: hiddenChildren } : {}),
      };
      if (item.targetName) {
        const nameDetail: CompareDetail = { kind: 'name', key: 'fullName', status: 'changed', source: item.name, target: item.targetName };
        return { ...changed, details: [nameDetail, ...details].slice(0, MAX_DETAILS), detailCount: detailCount + 1, ...(same && !hasHiddenChildren ? { nameCaseOnly: true } : {}) };
      }
      return same ? { ...result, status: 'same' } : { ...changed, ...(apiVersionOnly ? { apiVersionOnly } : {}) };
    }
    const ownFiles = await listItemFiles(sourceComponents ?? targetComponents ?? [], parsedFiles);
    onlySideFiles = listFilePairs(files, ownFiles.map((file) => (sourceComponents ? { source: file, target: null } : { source: null, target: file })));
  } catch (error) {
    return notCompared(item, [(error as Error).message], files);
  }
  if (sourceComponents && !item.targetName && isProvenAbsent(item, target)) {
    return { ...result, files: onlySideFiles, status: 'added' };
  }
  if (targetComponents && !item.targetName && isProvenAbsent(item, source)) {
    return { ...result, files: onlySideFiles, status: 'removed' };
  }
  const missing = [
    ...(sourceComponents ? [] : [reasonOnSide(source.label, whyNotFound(item, source))]),
    ...(targetComponents ? [] : [reasonOnSide(target.label, whyNotFound(itemInTarget, target))]),
  ];
  return notCompared(item, missing, files);
}

/** The content of an item leaves out its children, which have results of their own: those without any must not hide a difference */
async function listHiddenChildren(source: SourceComponent[], target: SourceComponent[], { parsedFiles, isAccountedFor }: CompareContext): Promise<string[]> {
  const [sourceChildren, targetChildren] = [source, target].map((components) => {
    const children = components.flatMap((component) => component.getChildren());
    return groupByNameInParent(children.filter((child) => child.isAddressable && !isAccountedFor({ type: child.type.name, name: child.fullName })));
  });
  const hiddenChildren: string[] = [];
  for (const key of new Set([...sourceChildren.keys(), ...targetChildren.keys()])) {
    const [sourceChild, targetChild] = [sourceChildren.get(key), targetChildren.get(key)];
    if (!sourceChild || !targetChild || !(await compareContent(sourceChild, targetChild, parsedFiles)).same) {
      const [{ type, fullName }] = (sourceChild ?? targetChild) as SourceComponent[];
      hiddenChildren.push(`${type.name}:${decodeName(fullName)}`);
    }
  }
  return hiddenChildren;
}

// The name of the parent can have another case on each side
function groupByNameInParent(children: SourceComponent[]): Map<string, SourceComponent[]> {
  const groups = new Map<string, SourceComponent[]>();
  for (const child of children) {
    const key = normalizeKey(child.type.name, child.name);
    groups.set(key, [...(groups.get(key) ?? []), child]);
  }
  return groups;
}

function notCompared(
  { type, name, targetName }: ItemName,
  reasons: string[],
  files: Pick<CompareItem, 'sourceFile' | 'targetFile'> = { sourceFile: null, targetFile: null }
): CompareItem {
  return { type, name, status: 'notCompared', description: '', ...files, details: [], reason: maskCredentialsInText(reasons.join('\n')), ...(targetName ? { targetName } : {}) };
}

function isProvenAbsent(item: ItemName, side: SideAnswers): boolean {
  const key = normalizeKey(item.type, item.name);
  // A standard field is never requested: it is only seen inside its object
  const isMissingFromParent = !side.requestedKeys.has(key) && !side.problems.has(key) && side.wholeParents.has(parentKeyOf(item, side.registry) ?? '');
  return !side.listedKeys.has(key) && refusalOf(item, side) === undefined && (side.provenAbsent.has(key) || isMissingFromParent);
}

/** Whatever another read says, "not found" proves nothing about an item that Salesforce refused, alone or with its parent */
function refusalOf(item: ItemName, side: SideAnswers): string | undefined {
  return side.refused.get(normalizeKey(item.type, item.name)) ?? side.refused.get(parentKeyOf(item, side.registry) ?? '');
}

function whyNotFound(item: ItemName, side: SideAnswers): string {
  const key = normalizeKey(item.type, item.name);
  if (isProvenAbsent(item, side)) {
    return t('orgCompareReasonAbsent');
  }
  const refusal = refusalOf(item, side);
  if (refusal === undefined && side.listedKeys.has(key) && side.provenAbsent.has(key)) {
    return t('orgCompareReasonListedNotRead');
  }
  return side.problems.get(key) ?? refusal ?? t(side.listedKeys.has(key) ? 'orgCompareReasonListedNotReturned' : 'orgCompareReasonNotReturned');
}

async function readSide(reader: SideReader, listing: ItemListing, items: ListedItem[], { registry, parsedFiles, batchCount }: CompareContext): Promise<SideAnswers> {
  const answers: SideAnswers = {
    label: reader.label,
    registry,
    listedKeys: new Set(listing.items.map(keyOfItem)),
    requestedKeys: new Set(items.map(keyOfItem)),
    found: new Map(),
    provenAbsent: new Set(),
    wholeParents: new Set(),
    untrackedParents: new Set(),
    problems: new Map(),
    refused: new Map(),
  };
  const plans = chunkItems(items, registry, MAX_ITEMS_PER_BATCH).map((batch): ReadingPlan => ({ steps: [{ items: batch, isRetryWithoutRefused: false }], lastProblem: '' }));
  const readAll = async (batches: Batch[]) => {
    const contents = batches.map((batch) => toPackageContent(batch.items, registry, answers.refused));
    const reads = await mapInParallel(contents, MAX_PARALLEL_READS, (content) => {
      batchCount.started++;
      batchCount.waiting--;
      batchCount.report();
      return reader.read(content).catch((error): SideRead => ({ components: [], notFound: new Set(), problem: error?.message || String(error) }));
    });
    // Recorded in the order of the batches, whichever finishes first
    for (const [index, read] of reads.entries()) {
      await recordRead(read, contents[index], answers, parsedFiles);
    }
    return reads;
  };

  let next = plans.flatMap(nextBatches);
  while (next.length > 0) {
    const reads = await readAll(next.map(({ batch }) => batch));
    for (const [index, { plan, batch }] of next.entries()) {
      const { problem } = reads[index];
      const retries = problem !== null && batch.items.length > 1 ? listRetries(batch, problem, answers) : [];
      batchCount.waiting += retries.length;
      plan.steps.splice(plan.steps.indexOf(batch), 1, recordOutcome(plan, batch.items, problem, answers), ...retries);
    }
    for (const plan of plans.filter((candidate) => countFailedInARow(candidate) >= MAX_FAILED_READS_IN_A_ROW)) {
      await probeOrStop(plan);
    }
    next = plans.flatMap(nextBatches);
  }
  return answers;

  /** Refused items side by side fail many reads too, so items from everywhere in the rest tell if the org still answers */
  async function probeOrStop(plan: ReadingPlan): Promise<void> {
    const failedCount = countFailedInARow(plan);
    const firstWaiting = plan.steps.findIndex(isBatch);
    const waiting = plan.steps.filter(isBatch);
    const waitingItems = waiting.flatMap((batch) => batch.items);
    const probeCount = Math.min(PROBED_ITEMS, waitingItems.length);
    const probedItems = Array.from({ length: probeCount }, (_value, index) => waitingItems[Math.floor(((index + 0.5) * waitingItems.length) / probeCount)]);
    batchCount.waiting += probeCount;
    const reads = await readAll(probedItems.map((item) => ({ items: [item], isRetryWithoutRefused: false })));
    const outcomes = probedItems.map((item, index) => recordOutcome(plan, [item], reads[index].problem, answers));
    const itemsLeft = waitingItems.filter((item) => !probedItems.includes(item));
    if (outcomes.includes('answered')) {
      const steps = plan.steps.map((step) => (isBatch(step) ? { ...step, items: step.items.filter((item) => !probedItems.includes(item)) } : step));
      steps.splice(firstWaiting, 0, 'answered');
      plan.steps = steps.filter((step) => !isBatch(step) || step.items.length > 0);
    } else {
      const reason = t('orgCompareReasonReadingStopped', { count: failedCount + probeCount, problem: plan.lastProblem });
      itemsLeft.forEach((item) => answers.problems.set(keyOfItem(item), reason));
      plan.steps = plan.steps.filter((step) => !isBatch(step));
    }
    batchCount.waiting += plan.steps.filter(isBatch).length - waiting.length;
  }
}

function isBatch(step: ReadingPlan['steps'][number]): step is Batch {
  return typeof step === 'object';
}

/** One batch at a time until the org gives a first answer, so that an org that refuses everything is not asked for much */
function nextBatches(plan: ReadingPlan): { plan: ReadingPlan; batch: Batch }[] {
  const waiting = plan.steps.filter(isBatch).map((batch) => ({ plan, batch }));
  return waiting.slice(0, plan.steps.includes('answered') ? MAX_PARALLEL_READS : 1);
}

/** The failed reads just before the next batch, in the order of halving one batch after the other, whatever was read ahead */
function countFailedInARow({ steps }: ReadingPlan): number {
  const firstWaiting = steps.findIndex(isBatch);
  const stepsDone = steps.slice(0, Math.max(firstWaiting, 0));
  return stepsDone.length - 1 - stepsDone.lastIndexOf('answered');
}

function recordOutcome(plan: ReadingPlan, items: ListedItem[], problem: string | null, { found, provenAbsent }: SideAnswers): 'answered' | 'failed' {
  if (problem === null || items.some((item) => found.has(keyOfItem(item)) || provenAbsent.has(keyOfItem(item)))) {
    return 'answered';
  }
  plan.lastProblem = problem;
  return 'failed';
}

/**
 * The refused items are out. The others are read again: those of a refused type apart, the rest together once, then in halves.
 * When Salesforce names many refused items one at a time, the reading can stop before some readable items: they are notCompared
 */
function listRetries({ items, isRetryWithoutRefused }: Batch, problem: string, { found, provenAbsent, refused }: SideAnswers): Batch[] {
  const isRefused = (item: ListedItem) => refused.has(keyOfItem(item));
  const itemsToRetry = items.filter((item) => !found.has(keyOfItem(item)) && !provenAbsent.has(keyOfItem(item)) && !isRefused(item));
  const refusedTypes = findRefusedTypes(problem);
  const byType = [itemsToRetry.filter(({ type }) => refusedTypes.has(type)), itemsToRetry.filter(({ type }) => !refusedTypes.has(type))];
  const hasTwoGroups = byType.every((group) => group.length > 0);
  const isFirstRetry = !isRetryWithoutRefused && (items.some(isRefused) || hasTwoGroups);
  const middle = Math.ceil(itemsToRetry.length / 2);
  const parts = isFirstRetry ? byType : [itemsToRetry.slice(0, middle), itemsToRetry.slice(middle)];
  return parts.filter((part) => part.length > 0).map((part) => ({ items: part, isRetryWithoutRefused: isFirstRetry }));
}

/** The results are in the order of the inputs */
async function mapInParallel<T, R>(inputs: T[], limit: number, call: (input: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(inputs.length);
  let nextIndex = 0;
  const callUntilDone = async () => {
    while (nextIndex < inputs.length) {
      const index = nextIndex++;
      results[index] = await call(inputs[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, inputs.length) }, callUntilDone));
  return results;
}

async function recordRead(read: SideRead, packageContent: Record<string, string[]>, answers: SideAnswers, parsedFiles: ParsedFiles): Promise<void> {
  const askedItems = Object.entries(packageContent).flatMap(([type, names]) => names.map((name) => ({ type, name })));
  const askedKeys = new Set(askedItems.map((item) => normalizeKey(item.type, item.name)));
  const { componentsByKey, brokenKeys } = await groupReadableComponents(read.components, parsedFiles);
  const errors = new Map([...brokenKeys, ...(read.failedItems ?? [])]);
  const askedParents = askedItems.flatMap((item) => objectOf(item, answers.registry) ?? []).map((name) => ({ type: 'CustomObject', name }));
  findRefusedItems(read.problem, [...askedItems, ...askedParents]).forEach((refusal, key) => answers.refused.set(key, refusal));

  // A parent that was not asked for is the partial file written with one of its children
  const isComplete = (key: string) => askedKeys.has(key) && !read.notFound.has(key) && !errors.has(key);
  for (const [key, components] of componentsByKey) {
    const { parent, type } = components[0];
    const parentKey = parent ? keyOf(parent) : '';
    const isUnlistedChild = !answers.requestedKeys.has(key) && isComplete(parentKey) && !errors.has(key);
    if (errors.has(parentKey) || !(isComplete(key) || isUnlistedChild)) {
      continue;
    }
    if (isUntrackedParent(components)) {
      answers.untrackedParents.add(key);
      continue;
    }
    if (!answers.found.has(key)) {
      answers.found.set(key, components);
    }
    if (type.children && read.problem === null) {
      answers.wholeParents.add(key);
    }
  }

  errors.forEach((error, key) => answers.problems.set(key, error));
  for (const item of askedItems) {
    const key = normalizeKey(item.type, item.name);
    const parentKey = parentKeyOf(item, answers.registry) ?? '';
    const parents = isComplete(parentKey) ? componentsByKey.get(parentKey) : undefined;
    const isMissingFromParent = read.problem === null && parents !== undefined && !isUntrackedParent(parents) && !componentsByKey.has(key);
    const parentRefusal = answers.refused.get(parentKey);
    // "Not found" inside a refused parent proves nothing. A parent refused although it was not asked for is refused with its children
    const isRefusedWithParent = parentRefusal !== undefined && (read.notFound.has(key) || (!askedKeys.has(parentKey) && read.problem?.includes(parentRefusal)));
    if (isRefusedWithParent && !componentsByKey.has(key)) {
      answers.refused.set(key, parentRefusal);
    } else if (!answers.refused.has(key) && (read.notFound.has(key) || (isMissingFromParent && !errors.has(key)))) {
      answers.provenAbsent.add(key);
    }
    const problem = errors.get(key) ?? errors.get(parentKey) ?? answers.refused.get(key) ?? problemOf(item.name, read.problem);
    if (problem) {
      answers.problems.set(key, problem);
    } else {
      answers.problems.delete(key);
    }
  }
}

// A read has one line per problem, for all its items
function problemOf(name: string, problem: string | null): string | null {
  const ownLines = problem?.split('\n').filter((line) => line.includes(`'${name}'`)) ?? [];
  return ownLines.length > 0 ? ownLines.join('\n') : problem;
}

// groupByKey accepts a malformed file, and silently leaves out some of its children
async function groupReadableComponents(
  components: SourceComponent[],
  parsedFiles: ParsedFiles
): Promise<{ componentsByKey: Map<string, SourceComponent[]>; brokenKeys: Map<string, string> }> {
  const componentsByKey = new Map<string, SourceComponent[]>();
  const brokenKeys = new Map<string, string>();
  for (const component of components) {
    try {
      if (component.type.children && !component.content) {
        await checkXmlFile(component.xml, parsedFiles);
      }
      for (const [key, found] of groupByKey([component])) {
        componentsByKey.set(key, [...(componentsByKey.get(key) ?? []), ...found]);
      }
    } catch (error) {
      brokenKeys.set(keyOf(component), (error as Error).message);
    }
  }
  return { componentsByKey, brokenKeys };
}

function isUntrackedParent(components: SourceComponent[]): boolean {
  const childTypes = Object.values(components[0].type.children?.types ?? {});
  // Children that are never listed on their own are compared with their parent
  return childTypes.length > 0 && childTypes.every((type) => type.isAddressable !== false) && components.every((component) => !component.xml);
}

// Salesforce never lists them
function isStandardField({ type, name }: ItemName): boolean {
  return type === 'CustomField' && !name.slice(name.indexOf('.') + 1).includes('__');
}

function listStandardFields(object: ItemName, source: SideAnswers, target: SideAnswers): ItemName[] {
  const targetName = object.targetName ?? object.name;
  const [sourceObject, targetObject] = [source.found.get(keyOfItem(object)), target.found.get(keyOfItem({ type: object.type, name: targetName }))];
  if (!sourceObject || !targetObject) {
    return [];
  }
  const fields = [...sourceObject, ...targetObject].flatMap((component) => component.getChildren()).filter((child) => isStandardField({ type: child.type.name, name: child.fullName }));
  return [...new Set(fields.map((field) => field.name))]
    .sort()
    .map((name) => ({ type: 'CustomField', name: `${object.name}.${name}`, ...(object.targetName ? { targetName: `${targetName}.${name}` } : {}) }));
}

// The children of an object follow each other, so that few batches ask for the same object
function chunkItems(items: ListedItem[], registry: RegistryAccess, maxPerBatch: number): ListedItem[][] {
  const groups = new Map<string, ListedItem[]>();
  for (const item of items) {
    const groupKey = normalizeKey('CustomObject', objectOf(item, registry) ?? (item.type === 'CustomObject' ? item.name : ''));
    const group = groups.get(groupKey) ?? [];
    group.push(item);
    groups.set(groupKey, group);
  }
  const sortedItems = [...groups.values()].flat();
  return Array.from({ length: Math.ceil(sortedItems.length / maxPerBatch) }, (_value, index) => sortedItems.slice(index * maxPerBatch, (index + 1) * maxPerBatch));
}

/** The object of a child is asked for too, unless Salesforce refused it: the children it returns are right without it */
function toPackageContent(items: ListedItem[], registry: RegistryAccess, refused: Map<string, string>): Record<string, string[]> {
  const namesByType = new Map<string, Set<string>>();
  const addName = (type: string, name: string) => namesByType.set(type, (namesByType.get(type) ?? new Set()).add(name));
  for (const item of items) {
    addName(item.type, item.name);
    const object = objectOf(item, registry);
    if (object && !refused.has(normalizeKey('CustomObject', object))) {
      addName('CustomObject', object);
    }
  }
  return Object.fromEntries([...namesByType].map(([type, names]) => [type, [...names]]));
}

function objectOf(item: ItemName, registry: RegistryAccess): string | null {
  return registry.getParentType(item.type)?.name === 'CustomObject' ? item.name.split('.')[0] : null;
}

function parentKeyOf({ type, name }: ItemName, registry: RegistryAccess): string | null {
  const parentType = registry.getParentType(type);
  if (!parentType) {
    return null;
  }
  // The name of a custom label does not hold the one of its parent
  return normalizeKey(parentType.name, registry.getTypeByName(type).ignoreParentName ? parentType.name : name.split('.')[0]);
}

function keyOfItem({ type, name }: ItemName): string {
  return normalizeKey(type, name);
}

function keyOf(component: SourceComponent): string {
  return normalizeKey(component.type.name, component.fullName);
}

function fileToOpen(components: SourceComponent[] | undefined): string | null {
  const component = components?.find(({ xml }) => xml) ?? components?.[0];
  const mainFile = component?.xml?.replace(/-meta\.xml$/, '');
  const codeFile = [mainFile, component?.content].find((file) => file && file !== component?.xml && isTextFile(file));
  const file = codeFile ?? component?.xml;
  return file ? path.resolve(file) : null;
}

// The main file when it differs, or else another one: two files without any difference would show nothing
function filesToOpen(mainFiles: Pick<CompareItem, 'sourceFile' | 'targetFile'>, differentFiles: FilePair[]): Pick<CompareItem, 'sourceFile' | 'targetFile'> {
  const pairs = differentFiles.map(({ source, target }) => ({ sourceFile: source && path.resolve(source), targetFile: target && path.resolve(target) }));
  const isMain = (pair: (typeof pairs)[number]) => (pair.sourceFile ?? mainFiles.sourceFile) === mainFiles.sourceFile && (pair.targetFile ?? mainFiles.targetFile) === mainFiles.targetFile;
  const isText = (pair: (typeof pairs)[number]) => [pair.sourceFile, pair.targetFile].every((file) => file === null || isTextFile(file));
  const isOnBothSides = (pair: (typeof pairs)[number]) => pair.sourceFile !== null && pair.targetFile !== null;
  return pairs.find(isMain) ?? pairs.find((pair) => isOnBothSides(pair) && isText(pair)) ?? pairs.find(isText) ?? pairs[0] ?? mainFiles;
}

/** Every pair once, the one to open first */
function listFilePairs(opened: Pick<CompareItem, 'sourceFile' | 'targetFile'>, pairs: FilePair[]): FilePair[] {
  const absolutePairs = pairs.map(({ source, target }) => ({ source: source && path.resolve(source), target: target && path.resolve(target) }));
  const isOpened = ({ source, target }: FilePair) => source === opened.sourceFile && target === opened.targetFile;
  const sortedPairs = [...absolutePairs.filter(isOpened), ...absolutePairs.filter((pair) => !isOpened(pair))];
  return [...new Map(sortedPairs.map((pair) => [JSON.stringify(pair), pair])).values()];
}

function isTextFile(file: string): boolean {
  return !isBinaryMetadataFile(file) && fs.existsSync(file) && fs.statSync(file).isFile();
}

async function copyRegistryOptions(fromProjectDir: string, toProjectDir: string): Promise<void> {
  const projectJson = (await SfProject.resolve(fromProjectDir)).getSfProjectJson();
  const options = Object.fromEntries(REGISTRY_OPTIONS.map((name) => [name, projectJson.get(name)]).filter(([, value]) => value));
  const projectFile = path.join(toProjectDir, 'sfdx-project.json');
  await fs.writeJson(projectFile, { ...(await fs.readJson(projectFile)), ...options });
}

function listFailedItems(retrieved: any, notFound: Set<string>): Map<string, string> {
  const files = [retrieved?.result?.files || []].flat();
  const failedFiles = files.filter((file: any) => file?.state === 'Failed' && file.type && file.fullName);
  const errors = failedFiles.map((file: any): [string, string] => [normalizeKey(file.type, file.fullName), file.error || t('orgCompareReasonReturnedWithError')]);
  return new Map(errors.filter(([key]) => !notFound.has(key)));
}

/** Salesforce names a missing report folder "Report" and "Folder/" */
function withFolders(notFound: Set<string>, items: Record<string, string[]>, registry: RegistryAccess): Set<string> {
  const missingFolders = Object.entries(items).flatMap(([type, names]) => {
    const contentType = registry.getTypeByName(type).folderContentType;
    const contentTypeName = contentType && registry.getTypeByName(contentType).name;
    return contentTypeName ? names.filter((name) => notFound.has(normalizeKey(contentTypeName, `${name}/`))).map((name) => normalizeKey(type, name)) : [];
  });
  return new Set([...notFound, ...missingFolders]);
}

async function loadProjectContent(projectDir: string, registry: RegistryAccess) {
  const { components, ignoredComponents, failedTypes } = await readLocalComponents(projectDir, registry);
  // An object without a file is only known as the parent of its children
  const parents = new Map(components.map((component) => component.parent ?? component).map((parent) => [`${keyOf(parent)}:${parent.content ?? parent.xml}`, parent]));
  return { componentsByKey: groupByKey([...parents.values()]), ignoredKeys: new Set(ignoredComponents.map(keyOf)), failedTypes };
}
