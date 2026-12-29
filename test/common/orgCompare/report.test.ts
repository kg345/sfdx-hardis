import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import ExcelJS from 'devextreme-exceljs-fork';
import Papa from 'papaparse';
import { writeCompareReports } from '../../../src/common/orgCompare/report.js';
import type { CompareItem, CompareResult } from '../../../src/common/orgCompare/types.js';
import { isGitRepo } from '../../../src/common/utils/index.js';
import { parsePackageXmlFile } from '../../../src/common/utils/xmlUtils.js';

function item(type: string, name: string, status: CompareItem['status'], fields: Partial<CompareItem> = {}): CompareItem {
  return { type, name, status, description: '', sourceFile: null, targetFile: null, details: [], ...fields };
}

function resultOf(items: CompareItem[], sourceLabel = 'dev1'): CompareResult {
  return {
    source: { kind: 'org', label: sourceLabel },
    target: { kind: 'org', label: 'uat' },
    apiVersion: '62.0',
    summary: { added: 0, changed: 0, removed: 0, same: 0, notCompared: 0 },
    items,
    ignoredCount: 0,
    managedCount: 0,
    allPicksCompared: true,
    warnings: [],
    warningDetails: [],
    reportFiles: [],
  };
}

const command = { id: 'hardis:org:compare' };

describe('org compare reports', () => {
  let tempDir: string;
  let previousDir: string;

  // Its first answer is kept for the whole process: asked from the temporary folder, it would be wrong for the tests of other files
  before(() => isGitRepo());

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'org-compare-report-')));
    previousDir = process.cwd();
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(previousDir);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const allFiles = () => fs.readdirSync(tempDir, { recursive: true }).map(String);
  const reportOf = (files: string[], extension: string) => fs.readFileSync(files.find((file) => file.endsWith(extension))!, 'utf8');
  const rowsOf = (files: string[]) => Papa.parse<string[]>(reportOf(files, '.csv'), { skipEmptyLines: true }).data;

  it('writes one row per item and one per difference, in plain words', async () => {
    const items = [
      item('Profile', 'Sales', 'changed', { details: [{ kind: 'fieldPermissions', key: 'Account.Rating', status: 'changed', source: 'read, edit', target: 'read' }] }),
      item('Flow', 'Old', 'removed'),
      item('Flow', 'Broken', 'notCompared', { reason: 'uat: Session expired' }),
    ];
    const files = await writeCompareReports(resultOf(items), command);
    const sentence = 'Sales can read and edit Account.Rating in dev1, but only read it in uat';
    const rows = [
      ['Type', 'Name', 'Result', 'What differs', 'In dev1', 'In uat', 'Reason'],
      ['Profile', 'Sales', 'Different', sentence, '', '', ''],
      ['Profile', 'Sales', 'Different', sentence, 'read and edit', 'read', ''],
      ['Flow', 'Old', 'Only in uat', 'Only in uat', '', '', ''],
      ['Flow', 'Broken', 'Not compared', 'Could not be compared: uat: Session expired', '', '', 'uat: Session expired'],
    ];
    expect(rowsOf(files)).to.deep.equal(rows);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(files.find((file) => file.endsWith('.xlsx'))!);
    const excelRows = rows.map((row, index) => row.map((_cell, column) => workbook.worksheets[0].getRow(index + 1).getCell(column + 1).text));
    expect(excelRows).to.deep.equal(rows);
  });

  it('gives the values of the orgs to Excel as they are, also those that look like a number or a date', async () => {
    const values = ['62.0', '007', '2026-12-29', '1e5', 'true'];
    const items = values.map((value) => item('Flow', value, 'changed', { details: [{ kind: 'property', key: 'label', status: 'changed', source: value, target: 'Other' }] }));
    const files = await writeCompareReports(resultOf(items), command);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(files.find((file) => file.endsWith('.xlsx'))!);
    const cells = values.map((_value, index) => workbook.worksheets[0].getRow(3 + index * 2).getCell(5).value);
    expect(cells).to.deep.equal(rowsOf(files).slice(1).filter((_row, index) => index % 2 === 1).map((row) => row[4]));
    expect(cells.slice(0, 4)).to.deep.equal(values.slice(0, 4));
  });

  it('returns only the files that were written', async () => {
    const files = await writeCompareReports(resultOf([item('Flow', 'Old', 'removed')]), command);
    expect(files.map((file) => path.relative(path.join(tempDir, 'hardis-report'), file).replace(/\\/g, '/').replace(/-uat-.*\./, '-uat-<date>.'))).to.deep.equal([
      'org-compare-dev1-vs-uat-<date>.csv',
      'xls/org-compare-dev1-vs-uat-<date>.xlsx',
    ]);
    const withoutRows = await writeCompareReports(resultOf([]), command);
    expect(withoutRows.map((file) => path.extname(file)), 'no Excel file is written without any row').to.deep.equal(['.csv']);
    expect([...files, ...withoutRows].filter((file) => !fs.existsSync(file))).to.deep.equal([]);
  });

  it('writes a text of an org that Excel would run as a formula as plain text, in every column', async () => {
    const texts = ['=HYPERLINK("http://x")', '+1', '-1', '@SUM(A1)', '\tTab', '\rReturn'];
    const items = texts.map((text) => item(text, text, 'changed', { details: [{ kind: 'property', key: 'label', status: 'changed', source: text, target: text.replace('1', '2') }], reason: text }));
    const result = resultOf(items);
    const files = await writeCompareReports({ ...result, target: { kind: 'org', label: '=uat' } }, command);
    const [header, ...rows] = rowsOf(files);
    expect([header, ...rows].flat().filter((cell) => /^[=+\-@\t\r]/.test(cell)), 'a cell can be run as a formula').to.deep.equal([]);
    const detailRows = rows.filter((_row, index) => index % 2 === 1);
    expect(detailRows.map(([type, name, , , source]) => [type, name, source])).to.deep.equal(texts.map((text) => [`'${text}`, `'${text}`, `'${text}`]));
    expect(rows.filter((_row, index) => index % 2 === 0).map((row) => row.at(-1))).to.deep.equal(texts.map((text) => `'${text}`));
    expect(result.items[0].name, 'the result of --json was changed').to.equal(texts[0]);
  });

  it('puts the added and changed items in the package.xml, and writes no destructiveChanges.xml', async () => {
    const items = [
      item('Flow', 'New', 'added'),
      item('CustomField', 'Account.Tier__c', 'changed'),
      item('Flow', 'Old', 'removed'),
      item('Flow', 'Kept', 'same'),
      item('ApexClass', 'Broken', 'notCompared', { reason: 'x' }),
      item('Layout', '*', 'notCompared', { reason: 'x' }),
    ];
    const files = await writeCompareReports(resultOf(items), command);
    const packageXml = files.find((file) => file.endsWith('.xml'))!;
    expect(await parsePackageXmlFile(packageXml)).to.deep.equal({ Flow: ['New'], CustomField: ['Account.Tier__c'] });
    expect(allFiles().filter((file) => file.toLowerCase().includes('destructive'))).to.deep.equal([]);
  });

  it('gives the package.xml the API version of the comparison', async () => {
    const files = await writeCompareReports({ ...resultOf([item('Flow', 'New', 'added')]), apiVersion: '61.0' }, command);
    expect(reportOf(files, '.xml')).to.contain('<version>61.0</version>');
  });

  it('writes no package.xml when nothing is added or changed', async () => {
    const files = await writeCompareReports(resultOf([item('Flow', 'Old', 'removed')]), command);
    expect([...files, ...allFiles()].filter((file) => file.endsWith('.xml'))).to.deep.equal([]);
  });

  it('keeps the reports of an earlier run of the same day', async () => {
    const newFlow = () => resultOf([item('Flow', 'New', 'added')]);
    const first = await writeCompareReports(newFlow(), command);
    const second = await writeCompareReports(newFlow(), command);
    expect([...first, ...second].filter((file) => !fs.existsSync(file)), 'the second run replaced a file of the first').to.deep.equal([]);
    expect(new Set([...first, ...second]).size).to.equal(6);
    const [csv, xlsx, packageXml] = first.map((file) => path.basename(file));
    expect(csv).to.match(/^org-compare-dev1-vs-uat-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}Z\.csv$/);
    expect([xlsx, packageXml]).to.deep.equal([csv.replace('.csv', '.xlsx'), csv.replace('.csv', '-package.xml')]);
  });

  const profiles = (...names: string[]) => names.map((name) => ({ type: 'Profile', name }));

  it('warns that the package.xml does not include access, naming the profiles and permission sets', async () => {
    const result = resultOf([
      item('CustomField', 'Account.Tier__c', 'added', { accessChanges: 2, accessChangedIn: profiles('Sales', 'Support') }),
      item('CustomField', 'Account.Level__c', 'added', { accessChanges: 1, accessChangedIn: profiles('Sales') }),
    ]);
    await writeCompareReports(result, command);
    const message = 'The package.xml does not include the access to these items. Check these profiles and permission sets: Sales, Support';
    expect(result.warnings).to.deep.equal([message]);
    expect(result.warningDetails).to.deep.equal([{ code: 'OrgCompareAccessNotInPackage', message, names: ['Sales', 'Support'] }]);
  });

  it('leaves out of the warning the profiles and permission sets the package.xml brings', async () => {
    const field = (names: string[]) => item('CustomField', 'Account.Tier__c', 'added', { accessChanges: names.length, accessChangedIn: profiles(...names) });
    const some = resultOf([field(['Sales', 'Support']), item('Profile', 'Sales', 'changed')]);
    await writeCompareReports(some, command);
    expect(some.warnings).to.deep.equal(['The package.xml does not include the access to these items. Check these profiles and permission sets: Support']);
    const all = resultOf([field(['Sales']), item('Profile', 'Sales', 'changed')]);
    await writeCompareReports(all, command);
    expect(all.warnings).to.deep.equal([]);
  });

  it('still names a permission set when the package.xml brings a profile of the same name', async () => {
    const result = resultOf([
      item('CustomField', 'Account.Tier__c', 'added', { accessChanges: 1, accessChangedIn: [{ type: 'PermissionSet', name: 'Sales' }] }),
      item('Profile', 'Sales', 'changed'),
    ]);
    await writeCompareReports(result, command);
    expect(result.warnings).to.deep.equal(['The package.xml does not include the access to these items. Check these profiles and permission sets: Sales']);
  });

  it('writes a single row for a profile whose differences are all unlisted', async () => {
    const files = await writeCompareReports(resultOf([item('Profile', 'Sales', 'changed', { unlistedEntries: 12 })]), command);
    expect(rowsOf(files).slice(1)).to.deep.equal([['Profile', 'Sales', 'Different', '12 access differences concern items that you did not pick', '', '', '']]);
  });

  it('warns about access even without the names, and not at all without a package.xml', async () => {
    const unnamed = resultOf([item('Flow', 'New', 'added', { accessChanges: 1 })]);
    await writeCompareReports(unnamed, command);
    expect(unnamed.warnings).to.deep.equal(['The package.xml does not include the access to these items. Check your profiles and permission sets']);
    const removedOnly = resultOf([item('Flow', 'Old', 'removed', { accessChanges: 1 })]);
    await writeCompareReports(removedOnly, command);
    expect(removedOnly.warnings).to.deep.equal([]);
  });

  it('gives the differences that are not listed a row, and leaves the columns of a whole list empty', async () => {
    const list = JSON.stringify([{ startAddress: '1.1.1.1' }]);
    const details = [{ kind: 'property', key: 'loginIpRanges', status: 'changed' as const, source: list, target: null }];
    const files = await writeCompareReports(resultOf([item('Profile', 'Sales', 'changed', { details, unlistedEntries: 12 })]), command);
    expect(rowsOf(files).slice(2)).to.deep.equal([
      ['Profile', 'Sales', 'Different', 'The values of Login IP ranges differ between dev1 and uat', '', '', ''],
      ['Profile', 'Sales', 'Different', '12 access differences concern items that you did not pick', '', '', ''],
    ]);
  });

  it('names the files after both sides, so another comparison of the same day keeps its own', async () => {
    const first = await writeCompareReports(resultOf([item('Flow', 'New', 'added')], 'me@dev.com / main'), command);
    const second = await writeCompareReports(resultOf([item('Flow', 'New', 'added')], 'dev2'), command);
    expect(path.basename(first[0])).to.match(/^org-compare-me_dev\.com_main-vs-uat-[\dZ_-]+\.csv$/);
    expect(first.every((file) => fs.existsSync(file))).to.equal(true);
    expect(first.filter((file) => second.includes(file))).to.deep.equal([]);
  });
});
