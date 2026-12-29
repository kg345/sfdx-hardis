import c from 'chalk';
import type { SfCommand } from '@salesforce/sf-plugins-core';
import type { RegistryAccess } from '@salesforce/source-deploy-retrieve';
import { t } from '../utils/i18n.js';
import type { promptOrg } from '../utils/orgUtils.js';
import { isSfdxProject } from '../utils/projectUtils.js';
import type { prompts, PromptsQuestion } from '../utils/prompts.js';
import { compareError } from './errors.js';
import { checkPicks, COMPARE_GROUPS, listFilterTexts, typesOfGroup } from './picks.js';
import { listSavedFilters, type SavedFilter } from './savedFilters.js';
import type { MetadataPick } from './types.js';

export interface AskFunctions {
  ask: typeof prompts;
  askOrg: typeof promptOrg;
}

interface OrgOptions {
  sourceOrg?: string;
  targetOrg?: string;
  picksAreGiven: boolean;
  canPrompt: boolean;
}

export interface ChosenPicks {
  // Ids of the ticked groups, whose types are not in the picks
  groups: string[];
  picks: MetadataPick[];
  includeManaged: boolean;
  // Name typed to save the choice as a filter
  filterName?: string;
}

const CHOOSE_TYPES = 'types';
const SOMETHING_ELSE = 'somethingElse';
const TYPES_PER_PAGE = 20;

/** The source is null when it is the local project */
export async function chooseOrgs(options: OrgOptions, commandThis: SfCommand<unknown>, { ask, askOrg }: AskFunctions): Promise<{ sourceOrg: string | null; targetOrg: string }> {
  const { canPrompt, picksAreGiven } = options;
  const hasProject = isSfdxProject();
  if (!canPrompt && !options.sourceOrg && !hasProject) {
    throw compareError('OrgCompareSourceMissing', t('orgCompareNeedsSource'));
  }
  if (!canPrompt && !options.targetOrg) {
    throw compareError('OrgCompareTargetMissing', t('orgCompareNeedsTarget'));
  }
  const chooseOrg = async (promptMessage: string): Promise<string> => {
    const org = await askOrg(commandThis, { devHub: false, setDefault: false, promptMessage });
    return org.alias || org.username;
  };
  let sourceOrg = options.sourceOrg || null;
  if (!sourceOrg) {
    const comparesProject = hasProject && (picksAreGiven || !canPrompt || (await isProjectChosen(ask)));
    sourceOrg = comparesProject ? null : await chooseOrg(t('orgCompareChooseSource'));
  }
  return { sourceOrg, targetOrg: options.targetOrg || (await chooseOrg(t('orgCompareChooseTarget'))) };
}

export async function choosePicks(options: { includeManaged: boolean; saveFilter?: string; registry: RegistryAccess }, { ask }: AskFunctions): Promise<ChosenPicks> {
  const savedFilter = await chooseSavedFilter(ask);
  if (savedFilter) {
    return { groups: savedFilter.groups ?? [], picks: checkPicks(savedFilter.picks, options.registry), includeManaged: options.includeManaged || savedFilter.includeManaged };
  }
  const choices = await askSeveral(ask, {
    message: t('orgCompareChooseGroups'),
    description: t('orgCompareChooseGroupsDescription'),
    choices: [
      ...COMPARE_GROUPS.map(({ id, labelKey, descriptionKey }) => ({ title: t(labelKey), description: t(descriptionKey), value: id })),
      { title: t('orgCompareChooseTypes'), description: t('orgCompareChooseTypesDescription'), value: CHOOSE_TYPES },
    ],
  });
  const groups = choices.filter((choice) => choice !== CHOOSE_TYPES);
  // All the groups together already have every type
  const asksForTypes = choices.includes(CHOOSE_TYPES) && !COMPARE_GROUPS.every(({ id }) => groups.includes(id));
  const types = asksForTypes ? await chooseTypes(ask, options.registry) : [];
  const picks = types.map((type) => ({ type, pattern: '*' }));
  // --save-filter already gives the name
  const filterName = options.saveFilter === undefined ? await askFilterName(ask) : undefined;
  return { groups, picks, includeManaged: options.includeManaged, filterName };
}

async function isProjectChosen(ask: AskFunctions['ask']): Promise<boolean> {
  const { value } = await ask({
    type: 'select',
    message: c.cyanBright(t('orgCompareChooseSourceKind')),
    description: t('orgCompareChooseSourceKindDescription'),
    choices: [
      { title: t('orgCompareSourceProject'), description: t('orgCompareSourceProjectDescription'), value: 'project' },
      { title: t('orgCompareSourceOrg'), description: t('orgCompareSourceOrgDescription'), value: 'org' },
    ],
  });
  return value === 'project';
}

async function chooseSavedFilter(ask: AskFunctions['ask']): Promise<SavedFilter | null> {
  const filters = await listSavedFilters();
  if (filters.length === 0) {
    return null;
  }
  // A filter can have any name, so the whole filter is the value
  const { value } = await ask({
    type: 'select',
    message: c.cyanBright(t('orgCompareChooseFilter')),
    description: t('orgCompareChooseFilterDescription'),
    choices: [
      ...filters.map((filter) => ({ title: filter.name, description: listFilterTexts(filter), value: filter })),
      { title: t('orgCompareChooseSomethingElse'), description: t('orgCompareChooseSomethingElseDescription'), value: SOMETHING_ELSE },
    ],
  });
  return value === SOMETHING_ELSE ? null : value;
}

async function chooseTypes(ask: AskFunctions['ask'], registry: RegistryAccess): Promise<string[]> {
  const types = COMPARE_GROUPS.flatMap(({ id, labelKey }) => typesOfGroup(id, registry).map((type) => ({ title: type, description: t(labelKey), value: type })));
  return await askSeveral(ask, {
    message: t('orgCompareChooseTypesQuestion'),
    description: t('orgCompareChooseTypesQuestionDescription'),
    choices: types.sort((a, b) => a.title.localeCompare(b.title)),
    optionsPerPage: TYPES_PER_PAGE,
  });
}

async function askFilterName(ask: AskFunctions['ask']): Promise<string | undefined> {
  const { value } = await ask({ type: 'text', message: c.cyanBright(t('orgCompareOfferFilter')), description: t('orgCompareOfferFilterDescription') });
  return value?.trim() || undefined;
}

async function askSeveral(ask: AskFunctions['ask'], question: Omit<PromptsQuestion, 'type' | 'validate'>): Promise<string[]> {
  const { value } = await ask({
    ...question,
    message: c.cyanBright(question.message),
    type: 'multiselect',
    validate: (chosen: unknown[]) => chosen.length > 0 || t('orgCompareNoPicks'),
  });
  // VS Code does not call validate
  if (!value?.length) {
    throw compareError('OrgCompareNothingPicked', t('orgCompareNoPicks'));
  }
  return value;
}
