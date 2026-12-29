import c from 'chalk';
import { SfError } from '@salesforce/core';
import type { SfCommand } from '@salesforce/sf-plugins-core';
import type { RegistryAccess } from '@salesforce/source-deploy-retrieve';
import fs from '../utils/fsUtils.js';
import { t } from '../utils/i18n.js';
import { uxLog } from '../utils/index.js';
import { promptOrg } from '../utils/orgUtils.js';
import { reportCommandProgress } from '../utils/progressFileUtils.js';
import { isSfdxProject } from '../utils/projectUtils.js';
import { prompts } from '../utils/prompts.js';
import { chooseOrgs, choosePicks, type AskFunctions } from './askWhatToCompare.js';
import { compareError, type CompareErrorCode } from './errors.js';
import { createRegistry, STANDARD_REGISTRY } from './metadataRegistry.js';
import { checkPicks, COMPARE_GROUPS, includesAlmostEverything, listFilterTexts, listPickTexts, parsePick, picksFromManifest, typesOfGroup, withoutRepeatedPicks, withTypesOfGroups } from './picks.js';
import { safeErrorMessage } from './reasons.js';
import { writeCompareReports } from './report.js';
import { runOrgCompare } from './runOrgCompare.js';
import { deleteSavedFilter, getSavedFilter, listSavedFilters, saveFilter, type SavedFilter } from './savedFilters.js';
import { showCompareResult } from './showResult.js';
import type { CompareResult, CompareWarning } from './types.js';
import { describeTypesWithoutMembers } from './warnings.js';

export interface CompareCommandOptions {
  sourceOrg?: string;
  targetOrg?: string;
  // Ids of groups, as given by --list-filters
  group?: string[];
  metadata: string[];
  manifest?: string;
  filter?: string;
  // Name under which the picks are saved
  saveFilter?: string;
  includeManaged: boolean;
  includeSame: boolean;
  skipReport: boolean;
  // False for an agent, a CI job or a --json call: what is missing is then an error
  canPrompt: boolean;
}

/** Replaced by fakes in the unit tests */
export interface CompareCommandDependencies extends AskFunctions {
  compare: typeof runOrgCompare;
}

export interface FiltersAndGroups {
  filters: SavedFilter[];
  groups: { id: string; label: string; description: string; types: string[] }[];
  warnings: string[];
  warningDetails: CompareWarning[];
}

type Choice = Omit<SavedFilter, 'name'>;
type GivenChoice = Choice & { typesWithoutMembers: string[] };

/** Asks for what the flags do not say, compares, then shows and writes the result. Picks to save without any org are only saved */
export async function compareOrgs(
  options: CompareCommandOptions,
  commandThis: SfCommand<unknown>,
  dependencies: CompareCommandDependencies = { compare: runOrgCompare, ask: prompts, askOrg: promptOrg }
): Promise<CompareResult | { savedFilter: SavedFilter }> {
  if (options.saveFilter !== undefined && !options.saveFilter.trim()) {
    throw compareError('OrgCompareFilterWithoutName', t('orgCompareFilterWithoutName'));
  }
  for (const [flag, org, code] of [['--source-org', options.sourceOrg, 'OrgCompareSourceMissing'], ['--target-org', options.targetOrg, 'OrgCompareTargetMissing']] as const) {
    if (org !== undefined && !org.trim()) {
      throw compareError(code, t('orgCompareOrgNameMissing', { flag }));
    }
  }
  // Without a source org, the picks given in flags are about the project
  const given = await readGivenChoice(options, createRegistry(options.sourceOrg === undefined && isSfdxProject() ? process.cwd() : null));
  const typesWithoutMembers = given?.typesWithoutMembers ?? [];
  const givenChoice: Choice | null = given && { groups: given.groups, picks: given.picks, includeManaged: given.includeManaged };
  if (!givenChoice && !options.canPrompt) {
    throw compareError('OrgCompareNothingPicked', t('orgCompareNeedsPicks'));
  }
  if (givenChoice && options.saveFilter !== undefined && options.sourceOrg === undefined && options.targetOrg === undefined) {
    const savedFilter = await saveFilter({ name: options.saveFilter, ...givenChoice });
    uxLog('action', commandThis, c.cyan(t('orgCompareFilterSaved', { name: savedFilter.name })));
    describeTypesWithoutMembers(typesWithoutMembers).forEach(({ message }) => uxLog('warning', commandThis, c.yellow(message)));
    return { savedFilter };
  }
  const { sourceOrg, targetOrg } = await chooseOrgs({ ...options, picksAreGiven: givenChoice !== null }, commandThis, dependencies);
  const registry = createRegistry(sourceOrg === null ? process.cwd() : null);
  const { filterName, ...choice } = givenChoice ? { ...givenChoice, filterName: undefined } : await choosePicks({ ...options, registry }, dependencies);
  const { includeManaged } = choice;
  const picks = withTypesOfGroups(choice.groups ?? [], choice.picks, registry);
  const newFilterName = options.saveFilter ?? filterName;
  if (newFilterName !== undefined) {
    await saveFilter({ name: newFilterName, ...choice });
  }

  uxLog('action', commandThis, c.cyan(t('orgCompareWhatIsCompared', { picks: listPickTexts(picks) })));
  if (newFilterName !== undefined) {
    uxLog('success', commandThis, c.green(t('orgCompareFilterSaved', { name: newFilterName.trim() })));
  }
  if (includesAlmostEverything(picks, registry)) {
    uxLog('warning', commandThis, c.yellow(t('orgCompareTakesLong')));
  }

  const result = await dependencies.compare({ sourceOrg, targetOrg, picks, typesWithoutMembers, includeManaged, includeSame: options.includeSame, commandThis });
  showCompareResult(result, commandThis);
  if (!options.skipReport) {
    reportCommandProgress({ step: 'writingReports', message: t('orgCompareProgressReports') });
    result.reportFiles = await writeCompareReports(result, commandThis, { noOpen: !options.canPrompt });
  }
  return result;
}

export async function listFiltersAndGroups(commandThis: SfCommand<unknown>): Promise<FiltersAndGroups> {
  const { filters, warningDetails } = await readFiltersToList();
  const groups = COMPARE_GROUPS.map(({ id, labelKey, descriptionKey }) => ({ id, label: t(labelKey), description: t(descriptionKey), types: typesOfGroup(id, STANDARD_REGISTRY) }));
  uxLog('action', commandThis, c.cyan(t('orgCompareSavedFilters')));
  warningDetails.forEach(({ message }) => uxLog('warning', commandThis, c.yellow(message)));
  if (filters.length === 0 && warningDetails.length === 0) {
    uxLog('log', commandThis, c.grey(t('orgCompareNoFilterYet')));
  }
  filters.forEach((filter) => uxLog('log', commandThis, c.grey(`- ${filter.name}: ${listFilterTexts(filter)}`)));
  uxLog('action', commandThis, c.cyan(t('orgCompareGroups')));
  groups.forEach((group) => uxLog('log', commandThis, c.grey(`- ${group.label}: ${group.description}`)));
  return { filters, groups, warnings: warningDetails.map((warning) => warning.message), warningDetails };
}

/** A file that can not be read must not hide the groups, which do not depend on it */
async function readFiltersToList(): Promise<Pick<FiltersAndGroups, 'filters' | 'warningDetails'>> {
  try {
    return { filters: await listSavedFilters(), warningDetails: [] };
  } catch (error) {
    const { name, message, data } = error as SfError<{ file: string }>;
    return { filters: [], warningDetails: [{ code: name as CompareErrorCode, message, names: data ? [data.file] : [] }] };
  }
}

export async function deleteFilter(nameToDelete: string, commandThis: SfCommand<unknown>): Promise<{ deletedFilter: string }> {
  const { name } = await getSavedFilter(nameToDelete);
  await deleteSavedFilter(name);
  uxLog('action', commandThis, c.cyan(t('orgCompareFilterDeleted', { name })));
  return { deletedFilter: name };
}

/** The groups and picks of the flags together, or null when no flag gives any */
async function readGivenChoice({ filter, manifest, metadata, includeManaged, group = [] }: CompareCommandOptions, registry: RegistryAccess): Promise<GivenChoice | null> {
  if (filter === undefined && manifest === undefined && metadata.length === 0 && group.length === 0) {
    return null;
  }
  const savedFilter = filter === undefined ? undefined : await getSavedFilter(filter);
  const fromManifest = manifest === undefined ? { picks: [], typesWithoutMembers: [] } : await readManifest(manifest, registry);
  const filterPicks = checkPicks(savedFilter?.picks ?? [], registry);
  const picks = withoutRepeatedPicks([...filterPicks, ...fromManifest.picks, ...metadata.map((text) => parsePick(text, registry))]);
  const groups = [...new Set([...(savedFilter?.groups ?? []), ...group])];
  // Also stops on an unknown group, before anything is saved
  const allPicks = withTypesOfGroups(groups, picks, registry);
  if (allPicks.length === 0) {
    throw compareError('OrgCompareNothingPicked', t('orgCompareNoPicks'));
  }
  const typesWithoutMembers = fromManifest.typesWithoutMembers.filter((type) => !allPicks.some((pick) => pick.type === type || pick.type === '*'));
  return { groups, picks, includeManaged: includeManaged || savedFilter?.includeManaged === true, typesWithoutMembers };
}

async function readManifest(file: string, registry: RegistryAccess): ReturnType<typeof picksFromManifest> {
  if (!fs.existsSync(file)) {
    throw compareError('OrgCompareManifestNotRead', t('fileNotFound', { filePath: file }), { file });
  }
  try {
    return await picksFromManifest(file, registry);
  } catch (error) {
    // The XML parser adds the position on the next lines
    const [message] = safeErrorMessage(error).split('\n');
    // A type that does not exist keeps its own code: the file itself was read
    const { name, data } = error instanceof SfError && error.name.startsWith('OrgCompare') ? error : { name: 'OrgCompareManifestNotRead', data: {} };
    throw compareError(name as CompareErrorCode, t('orgCompareManifestNotRead', { file, message }), { ...(data as object), file });
  }
}
