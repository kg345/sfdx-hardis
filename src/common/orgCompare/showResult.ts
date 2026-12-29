import c from 'chalk';
import { t } from '../utils/i18n.js';
import { uxLog, uxLogTable } from '../utils/index.js';
import { describeStatus } from './describe.js';
import type { CompareItem, CompareResult, CompareStatus } from './types.js';

// Above this count, the items of a type that were not compared for the same reason share a line
const MAX_ROWS_PER_REASON = 3;
const COUNTED_STATUSES: CompareStatus[] = ['added', 'changed', 'removed', 'same'];

/** Counts in plain words, then what differs, then the warnings */
export function showCompareResult(result: CompareResult, commandThis: any): void {
  const { source, target, summary, items, ignoredCount, managedCount, warnings } = result;
  uxLog('action', commandThis, c.cyan(t('orgCompareResults', { source: source.label, target: target.label })));
  const statuses: CompareStatus[] = summary.notCompared > 0 ? [...COUNTED_STATUSES, 'notCompared'] : COUNTED_STATUSES;
  for (const status of statuses) {
    uxLog('log', commandThis, c.grey(t('orgCompareStatusCount', { result: describeStatus(status, source, target), count: summary[status] })));
  }
  uxLogTable(
    commandThis,
    groupNotCompared(items).map((item) => ({
      [t('docMdColType')]: item.type,
      [t('docMdColName')]: item.name,
      [t('orgCompareColumnResult')]: describeStatus(item.status, source, target),
      [t('orgCompareColumnDifference')]: item.description,
    }))
  );
  showConclusion(result, commandThis);
  if (ignoredCount > 0) {
    uxLog('warning', commandThis, c.yellow(t('orgCompareItemsIgnored', { count: ignoredCount })));
  }
  if (managedCount > 0) {
    uxLog('log', commandThis, c.grey(t('orgCompareItemsManaged', { count: managedCount })));
  }
  warnings.forEach((warning) => uxLog('warning', commandThis, c.yellow(warning)));
}

function groupNotCompared(items: CompareItem[]): CompareItem[] {
  const groups = new Map<string, CompareItem[]>();
  const groupKey = (item: CompareItem) => JSON.stringify([item.type, item.reason]);
  for (const item of items.filter(({ status }) => status === 'notCompared')) {
    groups.set(groupKey(item), [...(groups.get(groupKey(item)) ?? []), item]);
  }
  return items.flatMap((item) => {
    const group = item.status === 'notCompared' ? (groups.get(groupKey(item)) as CompareItem[]) : [];
    if (group.length <= MAX_ROWS_PER_REASON) {
      return [item];
    }
    return item === group[0] ? [{ ...item, name: t('orgCompareItemCount', { count: group.length }) }] : [];
  });
}

function showConclusion({ source, target, summary, allPicksCompared, warningDetails }: CompareResult, commandThis: any): void {
  const differenceCount = summary.added + summary.changed + summary.removed;
  if (summary.notCompared > 0) {
    uxLog('warning', commandThis, c.yellow(t('orgCompareSomeNotCompared', { count: summary.notCompared })));
  } else if (differenceCount + summary.same === 0) {
    uxLog('warning', commandThis, c.yellow(t('orgCompareNothingToCompare')));
  } else if (differenceCount === 0 && !allPicksCompared) {
    uxLog('warning', commandThis, c.yellow(t('orgCompareSameButPicksLeftOut')));
  } else if (differenceCount === 0 && warningDetails.some(({ code }) => code === 'OrgCompareAccessNotInProject')) {
    uxLog('log', commandThis, c.grey(t('orgCompareSameButExtraAccess', { target: target.label, count: summary.same })));
  } else if (differenceCount === 0) {
    uxLog('success', commandThis, c.green(t('orgCompareNoDifference', { source: source.label, target: target.label, count: summary.same })));
  }
}
