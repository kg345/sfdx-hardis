import * as os from 'node:os';
import * as path from 'node:path';
import fs from '../utils/fsUtils.js';
import { t } from '../utils/i18n.js';
import { compareError } from './errors.js';
import { safeErrorMessage } from './reasons.js';
import type { MetadataPick } from './types.js';

export interface SavedFilter {
  name: string;
  // Ids of the ticked groups, whose types are read when the filter runs. Absent without any
  groups?: string[];
  picks: MetadataPick[];
  includeManaged: boolean;
}

const FILE_VERSION = 1;
const defaultFile = () => path.join(os.homedir(), '.sfdx', 'sfdx-hardis-compare-filters.json');

export async function listSavedFilters(file = defaultFile()): Promise<SavedFilter[]> {
  let content: string;
  try {
    content = await fs.readFile(file, 'utf8');
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw compareError('OrgCompareFiltersNotRead', safeErrorMessage(error), { file });
  }
  let data: any;
  try {
    data = JSON.parse(content);
  } catch {
    throw damagedFileError(file);
  }
  if (data?.version !== FILE_VERSION || !Array.isArray(data.filters) || !data.filters.every(isSavedFilter)) {
    throw damagedFileError(file);
  }
  return data.filters;
}

export async function getSavedFilter(name: string, file = defaultFile()): Promise<SavedFilter> {
  const filters = await listSavedFilters(file);
  const found = filters.find((filter) => isSameName(filter.name, name));
  if (!found) {
    const savedFilters = filters.map((filter) => filter.name);
    const message = savedFilters.length > 0 ? t('orgCompareUnknownFilter', { name, names: savedFilters.join(', ') }) : t('orgCompareNoSavedFilter', { name });
    throw compareError('OrgCompareUnknownFilter', message, { name, savedFilters });
  }
  return found;
}

/** Returns the filter as it was saved */
export async function saveFilter(filter: SavedFilter, file = defaultFile()): Promise<SavedFilter> {
  const name = filter.name.trim();
  if (!name) {
    throw compareError('OrgCompareFilterWithoutName', t('orgCompareFilterWithoutName'));
  }
  const others = (await listSavedFilters(file)).filter((existing) => !isSameName(existing.name, name));
  const savedFilter = { name, ...(filter.groups?.length ? { groups: filter.groups } : {}), picks: filter.picks, includeManaged: filter.includeManaged };
  await writeFilters([...others, savedFilter], file);
  return savedFilter;
}

export async function deleteSavedFilter(name: string, file = defaultFile()): Promise<boolean> {
  const filters = await listSavedFilters(file);
  const kept = filters.filter((filter) => !isSameName(filter.name, name));
  if (kept.length === filters.length) {
    return false;
  }
  await writeFilters(kept, file);
  return true;
}

async function writeFilters(filters: SavedFilter[], file: string): Promise<void> {
  const sorted = [...filters].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  // Renaming a complete file over the old one keeps an interrupted save from truncating it
  const temporaryFile = `${file}.${process.pid}.tmp`;
  await fs.outputJson(temporaryFile, { version: FILE_VERSION, filters: sorted }, { spaces: 2 });
  await fs.rename(temporaryFile, file);
}

function isSameName(first: string, second: string): boolean {
  return first.trim().toLowerCase() === second.trim().toLowerCase();
}

function isSavedFilter(value: any): value is SavedFilter {
  return (
    typeof value?.name === 'string' &&
    typeof value.includeManaged === 'boolean' &&
    (value.groups === undefined || (Array.isArray(value.groups) && value.groups.every((group: any) => typeof group === 'string'))) &&
    Array.isArray(value.picks) &&
    value.picks.every((pick: any) => typeof pick?.type === 'string' && typeof pick.pattern === 'string')
  );
}

function damagedFileError(file: string): Error {
  return compareError('OrgCompareFiltersDamaged', t('orgCompareFiltersDamaged', { file }), { file });
}
