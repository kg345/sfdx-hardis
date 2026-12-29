import * as path from 'node:path';
import { Org, type Connection, type SfError } from '@salesforce/core';
import type { RegistryAccess } from '@salesforce/source-deploy-retrieve';
import c from 'chalk';
import { t } from '../utils/i18n.js';
import { uxLog } from '../utils/index.js';
import { reportCommandProgress } from '../utils/progressFileUtils.js';
import { compareItems, createLocalReader, createOrgReader } from './compareItems.js';
import { describeDetail, describeItem, describeStatus, describeType, describeValue } from './describe.js';
import { compareError, type CompareErrorCode } from './errors.js';
import { applyListingRules, createOrgLister, listLocalItems, listOrgItems } from './listItems.js';
import { createRegistry } from './metadataRegistry.js';
import { followPicksInOtherCase } from './nameCase.js';
import { groupOfType } from './picks.js';
import { comparePermissionItems, createLocalPermissionReader, createOrgPermissionReader, listPermissionItems, readOrgPermissions } from './readPermissions.js';
import { safeErrorMessage } from './reasons.js';
import { createRunFolder } from './runFolders.js';
import { describeLeftOutItems, listWarnings } from './warnings.js';
import type { CompareItem, CompareResult, CompareSide, CompareStatus, ItemListing, MetadataPick } from './types.js';

export interface ConnectedOrg {
  username: string;
  orgId: string;
  namespace: string | null;
  maxApiVersion: string;
  connection: Connection;
}

/** The calls to the orgs, replaced by fakes in the unit tests */
export interface OrgCompareDependencies {
  connect: (aliasOrUsername: string) => Promise<ConnectedOrg>;
  createLister: typeof createOrgLister;
  createReader: typeof createOrgReader;
  readPermissions: typeof readOrgPermissions;
}

export interface OrgCompareOptions {
  // Null when the source is the local project
  sourceOrg: string | null;
  targetOrg: string;
  picks: MetadataPick[];
  // Types of a package.xml that name no item, to warn about
  typesWithoutMembers?: string[];
  includeManaged: boolean;
  includeSame: boolean;
  commandThis: any;
  dependencies?: Partial<OrgCompareDependencies>;
}

type SideName = 'source' | 'target';

// Everything the comparison needs from a side, whether it is an org or the project
interface SideAccess {
  list: () => Promise<ItemListing>;
  reader: ReturnType<typeof createOrgReader>;
  readPermissions: ReturnType<typeof createOrgPermissionReader>;
}

export async function runOrgCompare(options: OrgCompareOptions): Promise<CompareResult> {
  const { sourceOrg, targetOrg, picks, commandThis } = options;
  const dependencies: OrgCompareDependencies = {
    connect: connectToOrg,
    createLister: createOrgLister,
    createReader: createOrgReader,
    readPermissions: readOrgPermissions,
    ...options.dependencies,
  };
  if (picks.length === 0) {
    throw compareError('OrgCompareNothingPicked', t('orgCompareNoPicks'));
  }
  const source: CompareSide = sourceOrg === null ? { kind: 'local', label: t('orgCompareYourProject') } : { kind: 'org', label: sourceOrg };
  const target: CompareSide = { kind: 'org', label: targetOrg };
  const projectDir = sourceOrg === null ? process.cwd() : null;
  const sourceIsLocal = projectDir !== null;
  const registry = createRegistry(projectDir);

  uxLog('action', commandThis, c.cyan(t('orgCompareListing', { source: source.label, target: target.label })));
  const connectedLabels = sourceOrg === null ? target.label : t('orgCompareListAnd', { first: source.label, last: target.label });
  reportCommandProgress({ step: 'connecting', message: t('orgCompareProgressConnecting', { orgs: connectedLabels }) });
  const [connectedSource, connectedTarget] = await Promise.all([sourceOrg === null ? null : connectOrExplain(sourceOrg, 'source', dependencies), connectOrExplain(targetOrg, 'target', dependencies)]);
  if (connectedSource?.orgId === connectedTarget.orgId) {
    throw compareError('OrgCompareSameOrg', t('orgCompareSameOrg', { source: source.label, target: target.label }), { source: source.label, target: target.label });
  }
  const apiVersion = lowestVersion([connectedSource, connectedTarget].filter((org) => org !== null).map((org) => org.maxApiVersion));
  const runDir = await createRunFolder();
  const accessTo = (org: ConnectedOrg, label: string, folder: string) =>
    accessToOrg(org, { label, apiVersion, runDir: path.join(runDir, folder), localProjectDir: projectDir ?? undefined, registry, picks, commandThis, dependencies });
  const targetAccess = accessTo(connectedTarget, target.label, 'target');
  const sourceAccess = connectedSource ? accessTo(connectedSource, source.label, 'source') : accessToProject(projectDir as string, path.join(runDir, 'source'), picks, registry);

  const [sourceListing, targetListing] = await Promise.all([listOrExplain(sourceAccess, source.label, 'source'), listOrExplain(targetAccess, target.label, 'target')]);
  const listings = followPicksInOtherCase(sourceListing, targetListing, registry);
  const unavailableTypes = leaveOutUnavailableTypes(listings, sourceIsLocal);
  const kept = applyListingRules(listings[0], listings[1], { includeManaged: options.includeManaged, projectDir, registry });
  for (const [side, listing, step] of [[source, kept.source, 'itemsFoundSource'], [target, kept.target, 'itemsFoundTarget']] as const) {
    const message = t('orgCompareItemsFound', { label: side.label, count: listing.items.length });
    reportCommandProgress({ step, message });
    uxLog('log', commandThis, c.grey(message));
  }

  const permissionItems = listPermissionItems(kept.source, kept.target);
  if (permissionItems.length > 0) {
    reportCommandProgress({ step: 'readingAccess', message: t('orgCompareReadingAccess', { count: permissionItems.length }) });
    uxLog('action', commandThis, c.cyan(t('orgCompareReadingAccess', { count: permissionItems.length })));
  }
  // Last, as the retrieves are what takes the longest
  reportCommandProgress({ step: 'comparing', message: t('orgCompareComparing') });
  uxLog('action', commandThis, c.cyan(t('orgCompareComparing')));
  const onBatch = (current: number, total: number) => reportCommandProgress({ step: 'comparing', message: t('orgCompareProgressBatch', { current, total }), current, total });
  // The full reads need nothing from the retrieves, so they do not wait for them
  const targetPermissionItems = permissionItems.map((item) => ({ ...item, name: item.targetName ?? item.name }));
  const [otherItems, sourcePermissions, targetPermissions] = await Promise.all([
    compareItems(kept.source, kept.target, sourceAccess.reader, targetAccess.reader, { sourceIsLocal, registry, onBatch }),
    permissionItems.length > 0 ? sourceAccess.readPermissions(permissionItems) : new Map(),
    permissionItems.length > 0 ? targetAccess.readPermissions(targetPermissionItems) : new Map(),
  ]);
  const permissions = await comparePermissionItems(
    { label: source.label, listing: kept.source, read: async () => sourcePermissions },
    { label: target.label, listing: kept.target, read: async () => targetPermissions },
    otherItems,
    { picks, sourceIsLocal, registry }
  );

  const items = [...otherItems, ...permissions.items].sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  const { warnings, hasLeftOutPicks } = listWarnings({
    picks,
    registry,
    listings,
    keptListings: [kept.source, kept.target],
    items,
    sourceIsLocal,
    targetLabel: target.label,
    unavailableTypes,
    unknownAccess: permissions.unknownAccess,
    includeManaged: options.includeManaged,
    typesWithoutMembers: options.typesWithoutMembers ?? [],
  });
  const summary = countByStatus(items);
  const ignoredCount = kept.source.ignoredCount + kept.target.ignoredCount;
  return {
    source,
    target,
    apiVersion,
    summary,
    items: items.filter((item) => options.includeSame || item.status !== 'same').map((item) => withDescriptions(item, source, target, registry)),
    ignoredCount,
    managedCount: kept.managedCount,
    allPicksCompared: !hasLeftOutPicks && ignoredCount === 0 && summary.notCompared === 0 && !items.some((item) => item.childrenNotCompared),
    warnings: warnings.map((warning) => warning.message),
    warningDetails: [...warnings, ...describeLeftOutItems({ ignoredCount, managedCount: kept.managedCount })],
    reportFiles: [],
  };
}

async function connectToOrg(aliasOrUsername: string): Promise<ConnectedOrg> {
  const org = await Org.create({ aliasOrUsername });
  // The list of API versions is public: only this call notices an expired login
  await org.refreshAuth();
  const connection = org.getConnection();
  const maxApiVersion = await connection.retrieveMaxApiVersion();
  connection.setApiVersion(maxApiVersion);
  const { Id, NamespacePrefix } = await connection.singleRecordQuery<{ Id: string; NamespacePrefix: string | null }>('SELECT Id, NamespacePrefix FROM Organization');
  return { username: org.getUsername() as string, orgId: Id, namespace: NamespacePrefix, maxApiVersion, connection };
}

async function connectOrExplain(aliasOrUsername: string, side: SideName, dependencies: OrgCompareDependencies): Promise<ConnectedOrg> {
  try {
    return await dependencies.connect(aliasOrUsername);
  } catch (error) {
    throw explain('OrgCompareLoginFailed', (message) => t('orgCompareLoginFailed', { org: aliasOrUsername, message }), { side, org: aliasOrUsername }, error);
  }
}

function explain(code: CompareErrorCode, describe: (message: string) => string, data: { side: SideName; org: string }, error: unknown): SfError {
  const message = safeErrorMessage(error);
  // --json prints the cause too: the original error could show a secret there
  return compareError(code, describe(message), data, new Error(message));
}

function lowestVersion(versions: string[]): string {
  return versions.reduce((lowest, version) => (Number(version) < Number(lowest) ? version : lowest));
}

function accessToOrg(
  org: ConnectedOrg,
  options: { label: string; apiVersion: string; runDir: string; localProjectDir?: string; registry: RegistryAccess; picks: MetadataPick[]; commandThis: any; dependencies: OrgCompareDependencies }
): SideAccess {
  const { picks, dependencies, ...readerOptions } = options;
  const { connection, namespace, username } = org;
  // The listings and the full read use the version of the connection
  connection.setApiVersion(options.apiVersion);
  return {
    list: () => listOrgItems(dependencies.createLister(connection, options.apiVersion), picks, namespace, options.registry),
    reader: dependencies.createReader({ ...readerOptions, username }),
    readPermissions: createOrgPermissionReader({
      connection,
      namespace,
      outputDir: path.join(options.runDir, 'permissions'),
      registry: options.registry,
      commandThis: options.commandThis,
      readPermissions: dependencies.readPermissions,
    }),
  };
}

function accessToProject(projectDir: string, runDir: string, picks: MetadataPick[], registry: RegistryAccess): SideAccess {
  return {
    list: () => listLocalItems(projectDir, picks, registry),
    reader: createLocalReader(projectDir, registry),
    readPermissions: createLocalPermissionReader(projectDir, runDir, registry),
  };
}

async function listOrExplain(side: SideAccess, label: string, sideName: SideName): Promise<ItemListing> {
  reportCommandProgress({ step: sideName === 'source' ? 'listingSource' : 'listingTarget', message: t('orgCompareProgressListing', { label }) });
  try {
    return await side.list();
  } catch (error) {
    throw explain('OrgCompareListingFailed', (message) => t('orgCompareListingFailed', { label, message }), { side: sideName, org: label }, error);
  }
}

/** A type that no side supports can not hold any item, so there is nothing to compare */
function leaveOutUnavailableTypes([source, target]: ItemListing[], sourceIsLocal: boolean): string[] {
  const localTypes = new Set([...source.items.map((item) => item.type), ...source.failedTypes.keys()]);
  const isUnavailableInSource = (type: string) => (sourceIsLocal ? !localTypes.has(type) : source.unavailableTypes?.has(type));
  const leftOut = [...(target.unavailableTypes ?? [])].filter(isUnavailableInSource);
  for (const type of leftOut) {
    source.failedTypes.delete(type);
    target.failedTypes.delete(type);
  }
  return leftOut;
}

function countByStatus(items: CompareItem[]): Record<CompareStatus, number> {
  const summary: Record<CompareStatus, number> = { added: 0, changed: 0, removed: 0, same: 0, notCompared: 0 };
  items.forEach((item) => summary[item.status]++);
  return summary;
}

/** Everything that the screen shows is said here: it has no wording of its own */
function withDescriptions(item: CompareItem, source: CompareSide, target: CompareSide, registry: RegistryAccess): CompareItem {
  const details = item.details.map((detail) => ({
    ...detail,
    sourceText: describeValue(detail, detail.source, item.type),
    targetText: describeValue(detail, detail.target, item.type),
    description: describeDetail(detail, item, source, target),
  }));
  return {
    ...item,
    typeLabel: describeType(item.type),
    group: groupOfType(item.type, registry),
    statusLabel: describeStatus(item.status, source, target),
    description: describeItem(item, source, target),
    files: item.files ?? [],
    detailCount: item.detailCount ?? details.length,
    details,
  };
}
