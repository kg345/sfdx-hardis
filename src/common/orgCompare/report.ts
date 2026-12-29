import c from 'chalk';
import { createXlsxFromCsvFiles, generateCsvFile, generateReportPath } from '../utils/filesUtils.js';
import { t } from '../utils/i18n.js';
import { uxLog } from '../utils/index.js';
import { writePackageXmlFile } from '../utils/xmlUtils.js';
import { WebSocketClient } from '../websocketClient.js';
import { describeDetail, describeItem, describeStatus, describeUnlisted, describeValue } from './describe.js';
import type { CompareItem, CompareResult } from './types.js';

// Excel runs a cell that starts like this as a formula
const FORMULA_START = /^[=+\-@\t\r]/;

/** Writes the CSV, Excel and package.xml of a comparison, and returns their paths */
export async function writeCompareReports(result: CompareResult, commandThis: any, options: { noOpen?: boolean } = {}): Promise<string[]> {
  const fileName = `org-compare-${toFileName(result.source.label)}-vs-${toFileName(result.target.label)}`;
  const columns = [
    { key: 'type', header: t('docMdColType') },
    { key: 'name', header: t('docMdColName') },
    { key: 'result', header: t('orgCompareColumnResult') },
    { key: 'difference', header: t('orgCompareColumnDifference') },
    { key: 'source', header: t('orgCompareColumnIn', { label: result.source.label }) },
    { key: 'target', header: t('orgCompareColumnIn', { label: result.target.label }) },
    { key: 'reason', header: t('orgCompareColumnReason') },
  ] as const;
  const headers = columns.map(({ header }) => toSafeCell(header));
  const rows = toRows(result).map((row) => Object.fromEntries(columns.map(({ key }, index) => [headers[index], toSafeCell(row[key])])));
  const reportPath = await generateReportPath(fileName, '', { withDate: true, withBranchName: false });
  const reportOptions = { fileTitle: t('orgCompareReportLabel'), noOpen: options.noOpen };
  const { csvFile } = await generateCsvFile(rows, reportPath, { ...reportOptions, noExcel: true });
  // generateCsvFile makes an Excel copy too, but without forceTextColumns: it would show the version 62.0 as 62
  const xlsxFile = csvFile && rows.length > 0 ? await createXlsxFromCsvFiles([csvFile], reportPath, { ...reportOptions, forceTextColumns: headers }) : undefined;
  const packageXml = await writePackageXml(result, reportPath.replace(/\.csv$/, '-package.xml'), commandThis);
  return [csvFile, xlsxFile, ...packageXml].filter((file) => file !== undefined);
}

function toSafeCell(text: string): string {
  return FORMULA_START.test(text) ? `'${text}` : text;
}

function toRows(result: CompareResult) {
  const { source, target } = result;
  return result.items.flatMap((item) => {
    const row = { type: item.type, name: item.name, result: describeStatus(item.status, source, target) };
    return [
      { ...row, difference: describeItem(item, source, target), source: '', target: '', reason: item.reason ?? '' },
      ...item.details.map((detail) => ({
        ...row,
        difference: describeDetail(detail, item, source, target),
        source: describeValue(detail, detail.source, item.type),
        target: describeValue(detail, detail.target, item.type),
        reason: '',
      })),
      // Without any detail, the row of the item already says it
      ...(item.unlistedEntries && item.details.length > 0 ? [{ ...row, difference: describeUnlisted(item.unlistedEntries), source: '', target: '', reason: '' }] : []),
    ];
  });
}

// Only what a deployment from the source would bring: never the removed items, which it can not delete
async function writePackageXml(result: CompareResult, file: string, commandThis: any): Promise<string[]> {
  const items = result.items.filter((item) => (item.status === 'added' || item.status === 'changed') && item.name !== '*');
  if (items.length === 0) {
    return [];
  }
  const members: Record<string, string[]> = {};
  for (const item of items) {
    (members[item.type] = members[item.type] ?? []).push(item.name);
  }
  await writePackageXmlFile(file, members, result.apiVersion);
  WebSocketClient.sendReportFileMessage(file, t('orgComparePackageXml'), 'report');
  uxLog('log', commandThis, c.grey(`- package.xml: ${file}`));
  warnAboutAccess(result, items, commandThis);
  return [file];
}

function warnAboutAccess(result: CompareResult, items: CompareItem[], commandThis: any): void {
  const itemsWithAccess = items.filter((item) => item.accessChanges);
  if (itemsWithAccess.length === 0) {
    return;
  }
  // A profile or permission set written to the package.xml brings its access with it
  const written = new Set(items.map((item) => `${item.type}:${item.name}`));
  const leftOut = itemsWithAccess.flatMap((item) => item.accessChangedIn ?? []).filter((holder) => !written.has(`${holder.type}:${holder.name}`));
  const names = [...new Set(leftOut.map((holder) => holder.name))].sort();
  if (names.length === 0 && itemsWithAccess.every((item) => item.accessChangedIn)) {
    return;
  }
  const warning = names.length > 0 ? t('orgCompareAccessNotInPackage', { names: names.join(', ') }) : t('orgCompareAccessNotInPackageNoNames');
  result.warnings.push(warning);
  result.warningDetails.push({ code: 'OrgCompareAccessNotInPackage', message: warning, ...(names.length > 0 ? { names } : {}) });
  uxLog('warning', commandThis, c.yellow(warning));
}

function toFileName(label: string): string {
  return label.replace(/[^\p{L}\p{N}.-]+/gu, '_');
}
