import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { compareOrgs } from '../../../src/common/orgCompare/compareCommand.js';
import { runOrgCompare } from '../../../src/common/orgCompare/runOrgCompare.js';
import { getSavedFilter } from '../../../src/common/orgCompare/savedFilters.js';
import type { CompareDetail, CompareItem, CompareResult, CompareStatus } from '../../../src/common/orgCompare/types.js';
import { parsePackageXmlFile } from '../../../src/common/utils/xmlUtils.js';
import { pickEnv, restoreEnv } from '../../utils/env.js';
import { cleanRecording, findIdentifiers, findIdentifiersInRecording, refuseIdentifiers } from './recorded/cleanRecording.js';
import { writeProjectFromRecording, type ProjectOptions } from './recorded/projectFromRecording.js';
import { readRecording, zipFiles, type Recording } from './recorded/recording.js';
import { replayDependencies, ReplayedOrg } from './recorded/replayedOrg.js';
import { checkIdenticalSides, checkRawDifferences, checkScreenFields, checkSwappedSides, KNOWN_EXCEPTIONS } from './recorded/rules.js';

interface UseCase {
  // What an admin did, and what the comparison must say about it
  did: string;
  item: string;
  status: CompareStatus;
  sentence: string;
  // Every detail, when the first one is not enough
  details?: string[];
  // The files that a click on the row opens
  opens?: string;
}

const FOLDER_VARIABLES = ['TMPDIR', 'TMP', 'TEMP', 'HOME', 'USERPROFILE'];

/** Everything that was recorded, without a type that both orgs refuse to list */
const ALL_PICKS = [
  ...['Account', 'Lc_Thing__c', 'Lc_Priv__c', 'Lc_Conf__mdt'].map((name) => `CustomObject:${name}`),
  ...['ApexClass', 'ApexTrigger', 'AuraDefinitionBundle', 'CleanDataService', 'CustomApplication', 'CustomLabel', 'CustomMetadata', 'CustomPermission', 'CustomTab', 'Document', 'EmailTemplate', 'Flow', 'GlobalValueSet'],
  ...['Group', 'Layout', 'LightningComponentBundle', 'PermissionSet', 'PermissionSetGroup', 'Profile', 'Report', 'SharingRules', 'StaticResource', 'Workflow'],
];
const LISTED_NOT_RETURNED = 'Salesforce lists this item, but does not return it';

const USE_CASES: UseCase[] = [
  // Only in one org
  { did: 'added a field in dev1, and gave access to it', item: 'CustomField:Account.Lc_OnlyA__c', status: 'added', sentence: 'Only in dev1. 2 profiles or permission sets can use it' },
  { did: 'added a layout with special characters in its name in dev1', item: 'Layout:Lc_Thing__c-Lc (50%) R&D Layout', status: 'added', sentence: 'Only in dev1' },
  { did: 'added a class in uat', item: 'ApexClass:LcOnlyB', status: 'removed', sentence: 'Only in uat' },
  { did: 'added a label in uat', item: 'CustomLabel:Lc_Extra', status: 'removed', sentence: 'Only in uat' },
  { did: 'added a field set in uat', item: 'FieldSet:Lc_Thing__c.Lc_Set', status: 'removed', sentence: 'Only in uat' },
  { did: 'added a permission set in uat', item: 'PermissionSet:Lc_PSB', status: 'removed', sentence: 'Only in uat' },

  // Settings
  { did: 'renamed a field in uat', item: 'CustomField:Account.Lc_Shared__c', status: 'changed', sentence: 'Label: Tier in dev1, Level in uat' },
  { did: 'wrote a help text on a standard field in uat', item: 'CustomField:Account.Phone', status: 'changed', sentence: 'Help text: not set in dev1, With the country code in uat' },
  { did: 'moved the values of a picklist in uat', item: 'CustomField:Lc_Thing__c.Lc_Pick__c', status: 'changed', sentence: 'Picklist values: the same in dev1 and uat, but in another order' },
  { did: 'turned a validation rule off in uat', item: 'ValidationRule:Lc_Thing__c.Lc_Rule', status: 'changed', sentence: 'Active: on in dev1, off in uat' },
  { did: 'changed the address of a button in uat', item: 'WebLink:Lc_Thing__c.Lc_Link', status: 'changed', sentence: 'URL: https://example.com/a in dev1, https://example.com/b in uat' },
  { did: 'changed the description of an object in uat', item: 'CustomObject:Lc_Priv__c', status: 'changed', sentence: 'Description: First text in dev1, Second text in uat' },
  { did: 'renamed a global picklist in uat', item: 'GlobalValueSet:Lc_Gvs', status: 'changed', sentence: 'Master label: Lc Gvs in dev1, Lc Gvs B in uat' },
  { did: 'changed the value of a custom metadata record in uat', item: 'CustomMetadata:Lc_Conf.One', status: 'changed', sentence: 'Values: not the same in dev1 and uat' },
  { did: 'swapped two fields of a page layout in uat', item: 'Layout:Lc_Thing__c-Lc Thing Layout', status: 'changed', sentence: 'Sections: the same in dev1 and uat, but what is inside is in another order' },
  { did: 'added a column to a report in uat', item: 'Report:LcFolder/Lc_Report', status: 'changed', sentence: 'Columns: not the same in dev1 and uat' },
  { did: 'let a sharing rule give more in uat', item: 'SharingCriteriaRule:Lc_Priv__c.Lc_Share', status: 'changed', sentence: 'Access level: Read in dev1, Edit in uat' },
  { did: 'changed a field update in uat', item: 'WorkflowFieldUpdate:Lc_Thing__c.Lc_Update', status: 'changed', sentence: 'Literal value: x in dev1, y in uat' },
  { did: 'added a permission set to a group in uat', item: 'PermissionSetGroup:Lc_PSG', status: 'changed', sentence: 'Permission sets: not the same in dev1 and uat' },

  // Labels, whose exact text counts
  { did: 'translated a label in uat', item: 'CustomLabel:Lc_Two', status: 'changed', sentence: 'Value: Two in dev1, Deux in uat' },
  { did: 'wrote a label with another number of decimals in uat', item: 'CustomLabel:Lc_Num', status: 'changed', sentence: 'Value: 1.0 in dev1, 1.00 in uat' },
  { did: 'removed the zeros at the start of a label in uat', item: 'CustomLabel:Lc_Zero', status: 'changed', sentence: 'Value: 007 in dev1, 7 in uat' },
  { did: 'wrote a sign in place of its code in a label in uat', item: 'CustomLabel:Lc_Entity', status: 'changed', sentence: 'Value: a &lt; b in dev1, a < b in uat' },
  { did: 'removed a space in a label in uat', item: 'CustomLabel:Lc_Space', status: 'changed', sentence: 'Value: a  b in dev1, a b in uat' },
  { did: 'removed the line break of a label in uat', item: 'CustomLabel:Lc_Lines', status: 'changed', sentence: 'Value differs between dev1 and uat' },
  { did: 'changed the end of a long label in uat', item: 'CustomLabel:Lc_Long', status: 'changed', sentence: `Value: ...${'0123456789'.repeat(4).slice(1)} first in dev1, ...${'0123456789'.repeat(4).slice(1)} second in uat` },

  // Code and files
  { did: 'changed the code of a class in uat', item: 'ApexClass:LcCalc', status: 'changed', sentence: 'Content differs', opens: 'LcCalc.cls' },
  { did: 'has a trigger with an older API version in uat', item: 'ApexTrigger:LcThingTrigger', status: 'changed', sentence: 'Only the API version differs: 66.0 in dev1, 65.0 in uat', opens: 'LcThingTrigger.trigger-meta.xml' },
  { did: 'changed a Lightning component in uat', item: 'LightningComponentBundle:lcHello', status: 'changed', sentence: 'Content differs', opens: 'lcHello.js' },
  { did: 'changed only the style of an Aura component in uat', item: 'AuraDefinitionBundle:LcAura', status: 'changed', sentence: 'Content differs', opens: 'LcAura.css' },
  { did: 'changed a static resource in uat', item: 'StaticResource:LcRes', status: 'changed', sentence: 'Content differs', opens: 'LcRes.css' },
  { did: 'changed the text of an email template in uat', item: 'EmailTemplate:LcMail/Lc_Mail', status: 'changed', sentence: 'Content differs', opens: 'Lc_Mail.email' },
  { did: 'has a class named with other capital letters in uat', item: 'ApexClass:LcCase', status: 'changed', sentence: 'The name is written LcCase in dev1, LCCASE in uat, and the content differs', opens: 'LcCase.cls' },
  {
    did: 'saved a draft of a flow in uat, with another value',
    item: 'Flow:Lc_Flow',
    status: 'changed',
    sentence: 'The latest version is active in dev1, and a draft in uat. An older version can still be active in uat (and 1 more difference)',
    details: ['The latest version is active in dev1, and a draft in uat. An older version can still be active in uat', 'Flow steps (Assignments): not the same in dev1 and uat'],
  },

  // Access
  {
    did: 'took the right to edit a field away and chose another layout in a profile of uat',
    item: 'Profile:Lc Shared Profile',
    status: 'changed',
    sentence: 'Lc Shared Profile can read and edit Lc_Thing__c.Lc_Number__c in dev1, but only read it in uat',
    details: [
      'Lc Shared Profile can read and edit Lc_Thing__c.Lc_Number__c in dev1, but only read it in uat',
      'Lc Shared Profile uses the page layout Lc Thing Layout for Lc_Thing__c in dev1, and Lc Other Layout in uat',
    ],
  },
  { did: 'gave a permission set access to a class in uat', item: 'PermissionSet:Lc_PS', status: 'changed', sentence: 'Lc_PS has the Apex class LcCalc in uat, but not in dev1' },
  {
    did: 'changed the rights of a profile on an object, an app, a tab, a permission and its login addresses in uat',
    item: 'Profile:Lc Rights',
    status: 'changed',
    sentence: 'Lc Rights has these rights on Lc_Thing__c: read, create, edit in dev1, read, create, edit, delete, View All in uat',
    details: [
      'The values of Login IP ranges differ between dev1 and uat',
      'Lc Rights has the app Lc_App in dev1, but not in uat',
      'Lc Rights has the tab Lc_Thing__c in dev1, but not in uat',
      'Lc Rights has the user permission View setup in dev1, but not in uat',
    ],
  },
  {
    did: 'renamed a permission set in uat, and changed three rights',
    item: 'PermissionSet:Lc_PS2',
    status: 'changed',
    sentence: 'Label: Lc PS2 in dev1, Lc PS2 renamed in uat (and 3 more differences)',
    details: [
      'Lc_PS2 has the custom permission Lc_Perm in uat, but not in dev1',
      'Lc_PS2 has the record type Lc_Thing__c.Lc_Main in dev1, but not in uat',
      'Lc_PS2 has the tab Lc_Thing__c set to visible in dev1, and to available in uat',
    ],
  },

  // Nothing to say
  { did: 'saved a class with the line endings of Windows in uat', item: 'ApexClass:LcLines', status: 'same', sentence: 'The same' },
  { did: 'zipped the same files again, in another order and with other dates', item: 'StaticResource:LcZip', status: 'same', sentence: 'The same' },
  { did: 'did nothing: each org has its own order of the same clean rules', item: 'CleanDataService:DataCloudGeoLocation', status: 'same', sentence: 'The same' },
  { did: 'deployed the same document to both orgs', item: 'Document:LcDocs/Lc_Doc', status: 'same', sentence: 'The same' },
  { did: 'deployed the same label to both orgs', item: 'CustomLabel:Lc_One', status: 'same', sentence: 'The same' },
  { did: 'changed only parts of an object, which have their own results', item: 'CustomObject:Lc_Thing__c', status: 'same', sentence: 'The same' },
  { did: 'deployed the same layout with a percent sign in its name', item: 'Layout:Lc_Thing__c-Lc Both 100% Layout', status: 'same', sentence: 'The same' },
  { did: 'deployed the same app to both orgs', item: 'CustomApplication:Lc_App', status: 'same', sentence: 'The same' },
];

describe('org compare on the recorded answers of two orgs', () => {
  const previousDir = process.cwd();
  const previousVariables = pickEnv([...FOLDER_VARIABLES, 'SFDX_HARDIS_PROGRESS_FILE']);
  const dev1 = readRecording('source');
  const uat = readRecording('target');
  let tempDir: string;
  let everything: CompareResult;

  before(async () => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'org-compare-recorded-')));
    delete process.env.SFDX_HARDIS_PROGRESS_FILE;
    FOLDER_VARIABLES.forEach((name) => (process.env[name] = path.join(tempDir, 'home')));
    fs.mkdirSync(path.join(tempDir, 'home'));
    process.chdir(tempDir);
    everything = await compare({ dev1, uat }, ALL_PICKS);
  });

  beforeEach(() => process.chdir(tempDir));

  after(() => {
    process.chdir(previousDir);
    restoreEnv(previousVariables);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** Runs the command with its flags. Without dev1, the source is the project of the current folder */
  async function compare(orgs: { dev1?: Recording; uat: Recording }, metadata: string[], flags: { manifest?: string; group?: string[]; filter?: string; saveFilter?: string; includeSame?: boolean; skipReport?: boolean } = {}): Promise<CompareResult> {
    const replayed = Object.fromEntries(Object.entries(orgs).map(([label, recording]) => [label, new ReplayedOrg(recording, label)]));
    const neverAsked: any = () => Promise.reject(new Error('A question was asked'));
    const result = await compareOrgs(
      { sourceOrg: orgs.dev1 && 'dev1', targetOrg: 'uat', metadata, includeManaged: false, includeSame: true, skipReport: true, canPrompt: false, ...flags },
      { ux: { log: () => {}, table: () => {} } } as any,
      { compare: (options) => runOrgCompare({ ...options, dependencies: replayDependencies(replayed) }), ask: neverAsked, askOrg: neverAsked }
    );
    for (const [label, org] of Object.entries(replayed)) {
      expect(org.missingAnswers, `the comparison asked ${label} something that was not recorded`).to.deep.equal([]);
    }
    return result as CompareResult;
  }

  /** The current folder becomes the project of an admin who retrieved everything from an org */
  async function openProject(recording: Recording, options?: ProjectOptions): Promise<void> {
    const folder = path.join(fs.mkdtempSync(path.join(tempDir, 'work-')), 'project');
    await writeProjectFromRecording(recording, folder, options);
    process.chdir(folder);
  }

  function find(result: CompareResult, name: string): CompareItem {
    const item = result.items.find((candidate) => `${candidate.type}:${candidate.name}` === name);
    expect(item, `${name} is not in the results`).to.not.equal(undefined);
    return item as CompareItem;
  }

  const statusesOf = (result: CompareResult) => Object.fromEntries(result.items.map((item) => [`${item.type}:${item.name}`, item.status]));
  const sentencesOf = (item: CompareItem) => item.details.map((detail) => detail.description);

  describe('what an admin did', () => {
    for (const { did, item: name, status, sentence, details, opens } of USE_CASES) {
      it(`${did}: ${name} is ${status}`, () => {
        const item = find(everything, name);
        expect(item.status, item.description).to.equal(status);
        expect(item.description).to.contain(sentence);
        if (details) {
          expect(sentencesOf(item)).to.include.members(details);
        }
        if (opens) {
          expect(path.basename(item.sourceFile as string), 'the file of the source to open').to.equal(opens);
          expect(fs.readFileSync(item.sourceFile as string, 'utf8'), 'the two files to open must not be identical').to.not.equal(fs.readFileSync(item.targetFile as string, 'utf8'));
        }
      });
    }

    it('gives a result to every change, and to nothing else', () => {
      const expected = USE_CASES.filter(({ status }) => status !== 'same').map(({ item }) => item);
      // Two orgs of the same shape can give their standard profiles other standard apps, or the same ones
      const found = everything.items.filter((item) => ['added', 'changed', 'removed'].includes(item.status) && item.name !== 'Minimum Access - Salesforce').map((item) => `${item.type}:${item.name}`);
      expect(found).to.have.members(expected);
    });

    it('never tells an access that is refused in both orgs', () => {
      expect(sentencesOf(find(everything, 'Profile:Lc Rights')).join('\n')).to.not.contain('LcCalc');
    });

    it('names the types that no org can list in one warning, without any row', () => {
      expect(everything.warnings).to.include('Metadata types left out because they are not available: SharingTerritoryRule, WorkflowFlowAction');
      expect(everything.items.filter((item) => item.name === '*')).to.deep.equal([]);
      expect(everything.allPicksCompared, 'a type that no org has is not a pick left out').to.equal(true);
    });

    it('says that Salesforce lists an item and does not return it, instead of taking it for a missing one', async () => {
      const result = await compare({ dev1, uat }, ['ListView:Customer.*', 'ListView:DelegatedAccount.*', 'MatchingRules:Account']);
      for (const name of KNOWN_EXCEPTIONS.notCompared) {
        expect(find(result, name).status, name).to.equal('notCompared');
        expect(find(result, name).description).to.contain(LISTED_NOT_RETURNED);
      }
      expect(result.allPicksCompared).to.equal(false);
    });
  });

  describe('what an admin picks', () => {
    const PICKS: { did: string; picks: string[]; expected: Record<string, CompareStatus>; leavesOutStandardFields?: boolean }[] = [
      { did: 'one field', picks: ['CustomField:Account.Lc_Shared__c'], expected: { 'CustomField:Account.Lc_Shared__c': 'changed' } },
      { did: 'the fields of an object whose name starts the same', picks: ['CustomField:Lc_Thing__c.Lc_P*'], expected: { 'CustomField:Lc_Thing__c.Lc_Pick__c': 'changed' }, leavesOutStandardFields: true },
      { did: 'the classes whose name starts the same', picks: ['ApexClass:Lc*'], expected: { 'ApexClass:LcCalc': 'changed', 'ApexClass:LcCase': 'changed', 'ApexClass:LcLines': 'same', 'ApexClass:LcOnlyB': 'removed' } },
      { did: 'the reports of a folder', picks: ['Report:LcFolder/*'], expected: { 'Report:LcFolder/Lc_Report': 'changed' } },
      { did: 'a document with its extension', picks: ['Document:LcDocs/Lc_Doc.txt'], expected: { 'Document:LcDocs/Lc_Doc': 'same' } },
      { did: 'a document without its extension', picks: ['Document:LcDocs/Lc_Doc'], expected: { 'Document:LcDocs/Lc_Doc': 'same' } },
      { did: 'a class with the name that it has in dev1', picks: ['ApexClass:LcCase'], expected: { 'ApexClass:LcCase': 'changed' } },
      { did: 'a class with the name that it has in uat', picks: ['ApexClass:LCCASE'], expected: { 'ApexClass:LcCase': 'changed' } },
      { did: 'a layout with special characters', picks: ['Layout:Lc_Thing__c-Lc (50%) R&D Layout'], expected: { 'Layout:Lc_Thing__c-Lc (50%) R&D Layout': 'added' } },
    ];

    for (const { did, picks, expected, leavesOutStandardFields = false } of PICKS) {
      it(`${did}: ${picks.join(', ')}`, async () => {
        const result = await compare({ dev1, uat }, picks);
        expect(statusesOf(result)).to.deep.equal(expected);
        expect(result.warnings.filter((warning) => !warning.includes('also pick'))).to.deep.equal([]);
        expect(result.allPicksCompared).to.equal(!leavesOutStandardFields);
      });
    }

    it('a package.xml gives the same result as the same picks one by one', async () => {
      const manifest = path.join(tempDir, 'picked-package.xml');
      const types = [['ApexClass', 'LcCalc'], ['ApexClass', 'LcOnlyB'], ['Report', 'LcFolder/Lc_Report'], ['CustomField', 'Account.Lc_Shared__c']];
      const xml = types.map(([name, member]) => `<types><members>${member}</members><name>${name}</name></types>`).join('');
      fs.writeFileSync(manifest, `<?xml version="1.0" encoding="UTF-8"?><Package xmlns="http://soap.sforce.com/2006/04/metadata">${xml}<version>66.0</version></Package>`);
      const fromManifest = await compare({ dev1, uat }, [], { manifest });
      const fromPicks = await compare({ dev1, uat }, types.map((pick) => pick.join(':')));
      expect(statusesOf(fromManifest)).to.deep.equal({ 'ApexClass:LcCalc': 'changed', 'ApexClass:LcOnlyB': 'removed', 'CustomField:Account.Lc_Shared__c': 'changed', 'Report:LcFolder/Lc_Report': 'changed' });
      expect(statusesOf(fromPicks)).to.deep.equal(statusesOf(fromManifest));
    });

    it('a permission set with one class only: the access to what was not picked is counted, not told', async () => {
      const item = find(await compare({ dev1, uat }, ['PermissionSet:Lc_PS2', 'ApexClass:LcCalc']), 'PermissionSet:Lc_PS2');
      expect(sentencesOf(item)).to.have.members(['Label: Lc PS2 in dev1, Lc PS2 renamed in uat', 'Lc_PS2 has the custom permission Lc_Perm in uat, but not in dev1']);
      expect(item.unlistedEntries, 'the record type and the tab').to.equal(2);
      expect(item.description).to.contain('Also, 2 access differences concern items that you did not pick');
    });

    it('a type with a typing error stops the run and names it', async () => {
      const error = await compare({ dev1, uat }, ['ApexClas']).then(() => null, (reason: Error) => reason);
      expect(error?.message, 'the run did not stop').to.contain('ApexClas');
    });

    it('a name with a typing error is never "no difference"', async () => {
      const result = await compare({ dev1, uat }, ['ApexClass:LcCalcc']);
      expect(result.warnings.join('\n')).to.contain('ApexClass:LcCalcc');
      expect(result.allPicksCompared).to.equal(false);
    });

    it('the name of a folder gives the pick to use instead', async () => {
      const result = await compare({ dev1, uat }, ['Report:LcFolder']);
      expect(result.warnings.join('\n')).to.contain('pick what they hold: Report:LcFolder/*');
      expect(result.allPicksCompared).to.equal(false);
    });

    it('identical items are always counted, and only listed when asked for', async () => {
      const result = await compare({ dev1, uat }, ['ApexClass'], { includeSame: false });
      expect(result.summary).to.deep.equal({ added: 0, changed: 2, removed: 1, same: 1, notCompared: 0 });
      expect(Object.keys(statusesOf(result))).to.have.members(['ApexClass:LcCalc', 'ApexClass:LcCase', 'ApexClass:LcOnlyB']);
    });

    it('the package.xml has what is new or changed in dev1, and never what is only in uat', async () => {
      const result = await compare({ dev1, uat }, ['ApexClass', 'CustomLabel', 'CustomField'], { skipReport: false });
      const written = await parsePackageXmlFile(result.reportFiles.find((file) => file.endsWith('-package.xml')) as string);
      expect(written).to.deep.equal({
        ApexClass: ['LcCalc', 'LcCase'],
        CustomField: ['Account.Lc_OnlyA__c', 'Account.Lc_Shared__c', 'Lc_Thing__c.Lc_Pick__c'],
        CustomLabel: ['Lc_Entity', 'Lc_Lines', 'Lc_Long', 'Lc_Num', 'Lc_Space', 'Lc_Two', 'Lc_Zero'],
      });
    });
  });

  describe('what an admin picks with a group', () => {
    // Both recorded orgs have no role and no queue, which the recordings do not say
    const withNoRoleOrQueue = (recording: Recording): Recording => ({ ...recording, lists: { ...recording.lists, Role: { result: [] }, Queue: { result: [] } } });
    const orgs = { dev1: withNoRoleOrQueue(dev1), uat: withNoRoleOrQueue(uat) };
    const ACCESS_TYPES = ['Profile', 'PermissionSet', 'PermissionSetGroup', 'Role', 'Group', 'Queue', 'SharingRules'];

    it('the group of access gives the same result as its types one by one', async () => {
      const fromGroup = await compare(orgs, [], { group: ['access'] });
      const statuses = statusesOf(fromGroup);
      expect(statuses).to.include({ 'PermissionSet:Lc_PS': 'changed', 'PermissionSet:Lc_PSB': 'removed', 'PermissionSetGroup:Lc_PSG': 'changed', 'Profile:Lc Rights': 'changed', 'SharingCriteriaRule:Lc_Priv__c.Lc_Share': 'changed' });
      expect([...new Set(fromGroup.items.map((item) => item.group))], 'a row of another group').to.deep.equal(['access']);
      expect(statuses).to.deep.equal(statusesOf(await compare(orgs, ACCESS_TYPES)));
    });

    it('a saved filter with a group and a pick gives the same result each time it runs', async () => {
      const saved = await compare(orgs, ['ApexClass:LcCalc'], { group: ['access'], saveFilter: 'Before go-live' });
      expect(await getSavedFilter('Before go-live')).to.deep.equal({ name: 'Before go-live', groups: ['access'], picks: [{ type: 'ApexClass', pattern: 'LcCalc' }], includeManaged: false });
      const again = await compare(orgs, [], { filter: 'before GO-LIVE' });
      expect(statusesOf(again)).to.include({ 'ApexClass:LcCalc': 'changed', 'PermissionSet:Lc_PS': 'changed' });
      expect(statusesOf(again)).to.deep.equal(statusesOf(saved));
    });
  });

  describe('what the screen gets', () => {
    async function stepsOf(run: () => Promise<unknown>): Promise<string[][]> {
      const file = path.join(tempDir, 'progress.jsonl');
      fs.rmSync(file, { force: true });
      process.env.SFDX_HARDIS_PROGRESS_FILE = file;
      try {
        await run();
      } finally {
        delete process.env.SFDX_HARDIS_PROGRESS_FILE;
      }
      return fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line)).map(({ step, message }) => [step, message]);
    }

    it('the steps of a comparison of two orgs, up to the reports', async () => {
      expect(await stepsOf(() => compare({ dev1, uat }, ['ApexClass', 'PermissionSet'], { skipReport: false }))).to.deep.equal([
        ['connecting', 'Connecting to dev1 and uat'],
        ['listingSource', 'Listing the metadata in dev1'],
        ['listingTarget', 'Listing the metadata in uat'],
        ['itemsFoundSource', 'Items found in dev1: 5'],
        ['itemsFoundTarget', 'Items found in uat: 7'],
        ['readingAccess', 'Reading whole profiles and permission sets: 3'],
        ['comparing', 'Retrieving and comparing the items'],
        ['writingReports', 'Writing the reports'],
      ]);
    });

    it('no step about access or reports when there is none', async () => {
      await openProject(dev1);
      const steps = await stepsOf(() => compare({ uat }, ['ApexClass']));
      expect(steps.map(([step]) => step)).to.deep.equal(['connecting', 'listingSource', 'listingTarget', 'itemsFoundSource', 'itemsFoundTarget', 'comparing']);
      expect(steps[0][1]).to.equal('Connecting to uat');
    });

    it('the words, the group and the files of every row', () => {
      expect(checkScreenFields(everything)).to.deep.equal([]);
      const { typeLabel, group, statusLabel, detailCount } = find(everything, 'CustomField:Account.Lc_Shared__c');
      expect([typeLabel, group, statusLabel, detailCount]).to.deep.equal(['Field', 'objects', 'Different', 1]);
      expect(find(everything, 'ApexClass:LcOnlyB').statusLabel).to.equal('Only in uat');
    });

    it('a code and the full list of names with every warning', () => {
      const { warnings, warningDetails } = everything;
      expect(warningDetails.map(({ message }) => message)).to.include.members(warnings);
      expect(warningDetails.find(({ code }) => code === 'OrgCompareTypesNotAvailable')?.names).to.deep.equal(['SharingTerritoryRule', 'WorkflowFlowAction']);
    });
  });

  describe('the project of an admin against an org', () => {
    const LABELS = { added: 0, changed: 7, removed: 1, same: 2, notCompared: 0 };
    const withOption = (option: string): ProjectOptions => ({ settings: { sourceBehaviorOptions: [option] } });

    it('a project that was just retrieved from the org has no difference with it', async () => {
      await openProject(uat);
      const result = await compare({ uat }, ALL_PICKS);
      expect(checkIdenticalSides(result, KNOWN_EXCEPTIONS)).to.deep.equal([]);
    });

    it('a project retrieved from dev1 gives the same statuses as dev1 itself', async () => {
      await openProject(dev1);
      const codeAndSettings = ['CustomObject:Account', 'CustomObject:Lc_Thing__c', 'ApexClass', 'ApexTrigger', 'CustomLabel', 'Flow', 'Layout', 'Report', 'StaticResource', 'Document', 'CustomMetadata', 'PermissionSet', 'Workflow', 'SharingRules'];
      const fromProject = await compare({ uat }, codeAndSettings);
      expect(statusesOf(fromProject)).to.deep.equal(statusesOf(await compare({ dev1, uat }, codeAndSettings)));
      expect(find(fromProject, 'CustomField:Account.Lc_Shared__c').description).to.equal('Label: Tier in your project, Level in uat');
      expect(find(fromProject, 'Flow:Lc_Flow').description).to.contain('The version in your project is active, and the latest version in uat is a draft');
    });

    it('a trimmed profile only tells what it says itself, and an explicit false counts', async () => {
      await openProject(dev1, {
        edit: (files) => {
          const [profile, permissionSet] = ['profiles/Lc Shared Profile.profile', 'permissionsets/Lc_PS.permissionset'];
          const trimmed = ['Lc_Date__c', 'Lc_App', 'LcCalc', 'standard__'].reduce((xml, text) => withoutBlocks(xml, text), files[profile]);
          const field = 'Account.Lc_Shared__c';
          const refused = `<fieldPermissions><editable>false</editable><field>${field}</field><readable>false</readable></fieldPermissions>`;
          return {
            [profile]: withoutBlocks(trimmed, `<field>${field}<`).replace('</Profile>', `${refused}</Profile>`),
            [permissionSet]: withoutBlocks(files[permissionSet], 'Lc_Text__c'),
          };
        },
      });
      const result = await compare({ uat }, ['CustomObject:Account', 'CustomObject:Lc_Thing__c', 'ApexClass', 'CustomApplication', 'Layout', 'Profile:Lc Shared Profile', 'PermissionSet:Lc_PS']);
      const profile = find(result, 'Profile:Lc Shared Profile');
      expect(sentencesOf(profile)).to.have.members([
        'Lc Shared Profile has no access to Account.Lc_Shared__c in your project, but can read and edit it in uat',
        'Lc Shared Profile can read and edit Lc_Thing__c.Lc_Number__c in your project, but only read it in uat',
        'Lc Shared Profile uses the page layout Lc Thing Layout for Lc_Thing__c in your project, and Lc Other Layout in uat',
      ]);
      expect(profile.notInSource, 'the entries that the project does not have are only counted').to.be.at.least(3);
      expect(sentencesOf(find(result, 'PermissionSet:Lc_PS')), 'a permission set is always whole in a project').to.have.members([
        'Lc_PS has no access to Lc_Thing__c.Lc_Text__c in your project, but can read and edit it in uat',
        'Lc_PS has the Apex class LcCalc in uat, but not in your project',
      ]);
    });

    it('a class of .forceignore is left out, and never said to be only in the org', async () => {
      await openProject(dev1, { forceIgnore: '**/classes/LcLines.cls*\n' });
      const result = await compare({ uat }, ['ApexClass']);
      expect(statusesOf(result)).to.deep.equal({ 'ApexClass:LcCalc': 'changed', 'ApexClass:LcCase': 'changed', 'ApexClass:LcOnlyB': 'removed' });
      expect(result.ignoredCount).to.equal(1);
      expect(result.allPicksCompared).to.equal(false);
    });

    it('a class in an ignored folder of the project is left out too', async () => {
      await openProject(dev1, { forceIgnore: 'force-app/legacy\n' });
      fs.mkdirSync('force-app/legacy/classes', { recursive: true });
      ['LcLines.cls', 'LcLines.cls-meta.xml'].forEach((file) => fs.renameSync(`force-app/main/default/classes/${file}`, `force-app/legacy/classes/${file}`));
      const result = await compare({ uat }, ['ApexClass']);
      expect(Object.keys(statusesOf(result))).to.not.include('ApexClass:LcLines');
      expect(result.ignoredCount).to.equal(1);
    });

    it('a broken file is named, and is never taken for a missing item', async () => {
      await openProject(dev1);
      const file = 'Lc_Rule.validationRule-meta.xml';
      const [found] = fs.readdirSync('force-app', { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith(file));
      const broken = path.join('force-app', found);
      fs.writeFileSync(broken, fs.readFileSync(broken, 'utf8').replace('</errorMessage>', '</errorMessag'));
      const result = await compare({ uat }, ['ValidationRule', 'ApexClass']);
      expect(find(result, 'ValidationRule:Lc_Thing__c.Lc_Rule').status).to.equal('notCompared');
      expect(find(result, 'ValidationRule:Lc_Thing__c.Lc_Rule').description).to.contain(file);
      expect(find(result, 'ApexClass:LcCalc').status, 'the other types are still compared').to.equal('changed');
    });

    it('labels in one file each give the same result as labels in one file', async () => {
      await openProject(dev1, withOption('decomposeCustomLabelsBeta2'));
      const result = await compare({ uat }, ['CustomLabel']);
      expect(fs.readdirSync('force-app', { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.label-meta.xml'))).to.have.lengthOf(9);
      expect(result.summary).to.deep.equal(LABELS);
    });

    it('labels that the project takes as one item give one row with every difference', async () => {
      await openProject(dev1, withOption('decomposeCustomLabelsBeta'));
      const result = await compare({ uat }, ['CustomLabels']);
      expect(statusesOf(result)).to.deep.equal({ 'CustomLabels:CustomLabels': 'changed' });
    });

    for (const option of ['decomposeCustomLabelsBeta', 'decomposeCustomLabelsBeta2']) {
      it(`two orgs keep their label differences when the command runs in a project with ${option}`, async () => {
        await openProject(dev1, withOption(option));
        const result = await compare({ dev1, uat }, ['CustomLabels']);
        expect(result.summary).to.deep.equal(LABELS);
      });
    }

    for (const option of ['decomposePermissionSetBeta', 'decomposePermissionSetBeta2']) {
      it(`permission sets split by ${option} give the same result, from the project and between two orgs`, async () => {
        await openProject(dev1, withOption(option));
        const expected = { 'PermissionSet:Lc_PS': 'changed', 'PermissionSet:Lc_PS2': 'changed', 'PermissionSet:Lc_PSB': 'removed' };
        const fromProject = await compare({ uat }, ['PermissionSet']);
        const permissionSets = fromProject.items.filter((item) => item.type === 'PermissionSet');
        expect(statusesOf({ ...fromProject, items: permissionSets }), 'the project against uat').to.deep.equal(expected);
        expect(statusesOf(await compare({ dev1, uat }, ['PermissionSet'])), 'dev1 against uat').to.deep.equal(expected);
      });
    }
  });

  // With this option the parts of a permission set have the names of real types, such as CustomPermission
  it('a project that splits its permission sets gets no other type than the one that was picked', async () => {
    await openProject(dev1, { settings: { sourceBehaviorOptions: ['decomposePermissionSetBeta'] } });
    const result = await compare({ uat }, ['PermissionSet']);
    expect([...new Set(result.items.map((item) => item.type))]).to.deep.equal(['PermissionSet']);
  });

  describe('one change in a copy of the recorded org', () => {
    interface Change {
      did: string;
      pick: string;
      file: string;
      from: string;
      to: string;
      status: CompareStatus;
      sentence?: string;
    }
    const CHANGES: Change[] = [
      {
        did: 'shared the records of partners in place of those of all internal users',
        pick: 'SharingOwnerRule:Lc_Priv__c.Lc_Owner',
        file: 'sharingRules/Lc_Priv__c.sharingRules',
        from: '<sharedFrom>\n            <allInternalUsers></allInternalUsers>',
        to: '<sharedFrom>\n            <allPartnerUsers></allPartnerUsers>',
        status: 'changed',
      },
      {
        did: 'shared with all customer portal users in place of all internal users',
        pick: 'SharingCriteriaRule:Lc_Priv__c.Lc_Share',
        file: 'sharingRules/Lc_Priv__c.sharingRules',
        from: '<sharedTo>\n            <allInternalUsers></allInternalUsers>',
        to: '<sharedTo>\n            <allCustomerPortalUsers></allCustomerPortalUsers>',
        status: 'changed',
      },
      { did: 'changed the text of a document', pick: 'Document:LcDocs/Lc_Doc', file: 'documents/LcDocs/Lc_Doc.txt', from: '', to: 'Another text ', status: 'changed', sentence: 'Content differs' },
      { did: 'has an empty tag that Salesforce sometimes leaves out', pick: 'CustomObject:Lc_Thing__c', file: 'objects/Lc_Thing__c.object', from: '<label>Lc Thing</label>', to: '<label>Lc Thing</label>\n    <description></description>', status: 'same' },
    ];

    for (const { did, pick, file, from, to, status, sentence } of CHANGES) {
      it(`${did}: ${pick} is ${status}`, async () => {
        const text = String(dev1.files[file]);
        expect(text, 'the recording has no such text to change').to.contain(from);
        const changed = { ...dev1, files: { ...dev1.files, [file]: text.replace(from, to) } };
        const item = find(await compare({ dev1, uat: changed }, [pick]), pick);
        expect(item.status, item.description).to.equal(status);
        expect(item.description).to.contain(sentence ?? '');
      });
    }

    /** A copy of a recording where an admin changed a list of a profile */
    const withProfile = (recording: Recording, name: string, tag: string, edit: (entry: any) => object): Recording => {
      const profile = recording.reads[name] as Record<string, object[]>;
      return { ...recording, reads: { ...recording.reads, [name]: { ...profile, [tag]: profile[tag].map(edit) } } };
    };

    it('chose another layout for one record type: the profile names the record type', async () => {
      const changed = withProfile(dev1, 'Profile:Lc Shared Profile', 'layoutAssignments', (entry) => (entry.recordType ? { ...entry, layout: 'acme__Lc_Thing__c-acme__Lc Other Layout' } : entry));
      const result = await compare({ dev1, uat: changed }, ['Profile:Lc Shared Profile', 'Layout', 'CustomObject:Lc_Thing__c']);
      expect(sentencesOf(find(result, 'Profile:Lc Shared Profile'))).to.deep.equal(['Lc Shared Profile uses the page layout Lc Both 100% Layout for Lc_Thing__c.Lc_Main in dev1, and Lc Other Layout in uat']);
    });

    it('gave a profile the class that has other capital letters in uat: the same access is no difference, and one side only is', async () => {
      const isCase = (entry: any) => entry.apexClass.toLowerCase() === 'acme__lccase';
      const give = (recording: Recording) => withProfile(recording, 'Profile:Lc Rights', 'classAccesses', (entry) => (isCase(entry) ? { ...entry, enabled: true } : entry));
      const about = async (orgs: { dev1: Recording; uat: Recording }) => sentencesOf(find(await compare(orgs, ['Profile:Lc Rights', 'ApexClass']), 'Profile:Lc Rights')).filter((sentence) => /lccase/i.test(String(sentence)));
      expect(await about({ dev1: give(dev1), uat: give(uat) })).to.deep.equal([]);
      expect(await about({ dev1: give(dev1), uat })).to.deep.equal(['Lc Rights has the Apex class LcCase in dev1, but not in uat']);
      expect(await about({ dev1, uat: give(uat) })).to.have.lengthOf(1);
    });

    it('moved every field of a layout to the second column: the empty column counts', async () => {
      const file = 'layouts/Lc_Thing__c-Lc Thing Layout.layout';
      const moved = String(dev1.files[file]).replace(/(<layoutColumns>[\s\S]*?<\/layoutColumns>)(\s*)(<layoutColumns\/>)/, '$3$2$1');
      expect(moved, 'the recording has no empty column').to.not.equal(dev1.files[file]);
      const result = await compare({ dev1, uat: { ...dev1, files: { ...dev1.files, [file]: moved } } }, ['Layout']);
      expect(find(result, 'Layout:Lc_Thing__c-Lc Thing Layout').description).to.contain('Sections:');
      expect(result.summary.changed, 'another layout changed').to.equal(1);
    });

    it('added a field set in an org where neither side can list them: the object names it, and is never "the same"', async () => {
      const refused = { ...dev1.lists.WorkflowFlowAction, error: { errorCode: 'sf:INVALID_TYPE', message: 'INVALID_TYPE: Cannot use: FieldSet in this organization' } };
      const withoutFieldSets = (recording: Recording): Recording => ({ ...recording, lists: { ...recording.lists, FieldSet: refused } });
      const result = await compare({ dev1: withoutFieldSets(dev1), uat: withoutFieldSets(uat) }, ['CustomObject:Lc_Thing__c']);
      const item = find(result, 'CustomObject:Lc_Thing__c');
      expect(item.status).to.equal('notCompared');
      expect(item.description).to.contain('the items inside this one were not compared: FieldSet:Lc_Thing__c.Lc_Set');
      expect(result.allPicksCompared).to.equal(false);
    });

    it('a class that uat lists and does not return is not compared, and never said to be only in dev1', async () => {
      const { 'classes/LcCalc.cls': _code, 'classes/LcCalc.cls-meta.xml': _settings, ...files } = uat.files;
      const messages = [...uat.messages, { fileName: 'unpackaged/package.xml', problem: "Entity of type 'ApexClass' named 'LcCalc' cannot be found" }];
      const item = find(await compare({ dev1, uat: { ...uat, files, messages } }, ['ApexClass']), 'ApexClass:LcCalc');
      expect(item.status).to.equal('notCompared');
      expect(item.description).to.contain(`uat: ${LISTED_NOT_RETURNED}`);
    });

    it('added a value to a picklist and renamed the field: the sentence says that there is more than the name', async () => {
      const file = 'objects/Lc_Thing__c.object';
      const text = String(dev1.files[file]);
      const changed = text.replace('<label>Lc Pick</label>', '<label>Lc Colour</label>').replace(/<value>\s*<fullName>/, '<value>\n<fullName>Zero</fullName><default>false</default><label>Zero</label></value><value><fullName>');
      const result = await compare({ dev1, uat: { ...dev1, files: { ...dev1.files, [file]: changed } } }, ['CustomField:Lc_Thing__c.Lc_Pick__c']);
      const item = find(result, 'CustomField:Lc_Thing__c.Lc_Pick__c');
      expect(item.description).to.equal('Label: Lc Pick in dev1, Lc Colour in uat (and 1 more difference)');
      expect(sentencesOf(item)).to.include('Picklist values: not the same in dev1 and uat');
    });
  });

  describe('rules for any pair of orgs', () => {
    for (const name of ['source', 'target']) {
      it(`an org has no difference with a copy of itself (${name})`, async () => {
        const recording = readRecording(name);
        const result = await compare({ dev1: recording, uat: recording }, ALL_PICKS);
        expect(checkIdenticalSides(result, KNOWN_EXCEPTIONS)).to.deep.equal([]);
      });
    }

    it('swapping the sides swaps the result, and changes nothing else', async () => {
      expect(checkSwappedSides(everything, await compare({ dev1: uat, uat: dev1 }, ALL_PICKS))).to.deep.equal([]);
    });

    it('every difference between the files of the two orgs has a row, and every row a difference', () => {
      expect(checkRawDifferences(dev1, uat, everything, KNOWN_EXCEPTIONS)).to.deep.equal([]);
    });

    it('the rules notice a lost row, a hidden difference and an invented one', async () => {
      const without = (name: string): CompareResult => ({ ...everything, items: everything.items.filter((item) => item.name !== name) });
      const withStatus = (name: string, status: CompareStatus): CompareResult => ({ ...everything, items: everything.items.map((item) => (item.name === name ? { ...item, status } : item)) });
      const withoutDetails = { ...everything, items: everything.items.map((item) => (item.name === 'Lc Rights' ? { ...item, details: item.details.slice(1) } : item)) };
      const brokenBy = (result: CompareResult) => checkRawDifferences(dev1, uat, result, KNOWN_EXCEPTIONS);
      expect(brokenBy(without('Lc_Two')).join('\n')).to.contain('CustomLabel:Lc_Two');
      expect(brokenBy(withStatus('LcCalc', 'same')).join('\n')).to.contain('ApexClass:LcCalc');
      expect(brokenBy(withStatus('LcLines', 'changed')).join('\n')).to.contain('ApexClass:LcLines');
      expect(brokenBy(withoutDetails).join('\n')).to.contain('Profile:Lc Rights');
      expect(brokenBy(without('LcDocs/Lc_Doc')).join('\n'), 'an identical document that is lost').to.contain('Document:LcDocs/Lc_Doc is the same');
      expect(brokenBy(without('LcLines')).join('\n'), 'an identical item that is lost').to.contain('ApexClass:LcLines');
      expect(checkSwappedSides(everything, everything).join('\n')).to.contain('ApexClass:LcOnlyB');
      expect(checkIdenticalSides(everything, KNOWN_EXCEPTIONS).join('\n')).to.contain('ApexClass:LcCalc');
    });
  });

  describe('what the rules notice in a difference', () => {
    const edited = (edit: (item: CompareItem) => CompareItem): CompareResult => ({ ...everything, items: everything.items.map((item) => (item.status === 'changed' ? edit(item) : item)) });
    const problemsOf = (result: CompareResult) => checkRawDifferences(dev1, uat, result, KNOWN_EXCEPTIONS).join('\n');
    const withDetails = (edit: (detail: CompareDetail) => CompareDetail) => problemsOf(edited((item) => ({ ...item, details: item.details.map(edit) })));

    it('the values of the two sides exchanged, in every row that has some', () => {
      const problems = withDetails((detail) => ({ ...detail, source: detail.target, target: detail.source }));
      const withValues = everything.items.filter((item) => item.status === 'changed' && item.details.some((detail) => detail.source !== null || detail.target !== null));
      expect(withValues).to.have.lengthOf.at.least(20);
      expect(withValues.map((item) => `${item.type}:${item.name}`).filter((name) => !problems.includes(name)), 'rows whose exchanged values pass').to.deep.equal([]);
    });

    it('a difference that says "only in" about the wrong side', () => {
      const problems = withDetails((detail) => ({ ...detail, status: detail.status === 'added' ? 'removed' : detail.status === 'removed' ? 'added' : detail.status }));
      ['Profile:Lc Rights says on / off (removed) for Lc_App', 'PermissionSet:Lc_PS says none / on (added) for LcCalc', 'CustomField:Account.Phone'].forEach((text) => expect(problems).to.contain(text));
    });

    it('a value that no side has, and a setting that is the same in both', () => {
      expect(withDetails((detail) => (detail.key === 'label' ? { ...detail, target: 'Invented' } : detail))).to.contain('CustomField:Account.Lc_Shared__c').and.to.contain('PermissionSet:Lc_PS2');
      expect(withDetails((detail) => (detail.key === 'active' ? { ...detail, key: 'errorMessage' } : detail))).to.contain('says that errorMessage differs, and both files have the same');
    });

    it('a changed item without a word on what differs', () => {
      expect(problemsOf(edited((item) => (item.name === 'Lc_Gvs' ? { ...item, details: [] } : item)))).to.contain('GlobalValueSet:Lc_Gvs is changed, and nothing says what differs');
    });
  });

  describe('the recordings', () => {
    it('hold nothing that identifies an org or a person', () => {
      expect([dev1, uat].flatMap(findIdentifiersInRecording)).to.deep.equal([]);
    });

    // Written in parts, so that a search for secrets does not stop on this file
    const orgId = ['00D', '5g00000Ab1Cd'].join('');
    const email = ['someone', 'example.com'].join('@');
    const SECRETS: Record<string, string> = {
      'an email address': email,
      'an email address encoded for a URL': email.replace('@', '%40'),
      'the address of a scratch org': 'https://some-org.my.salesforce.com/setup',
      'the address of an instance': 'na123.salesforce.com',
      'the address of a sandbox instance': 'https://cs12.salesforce.com/home',
      'the address of a public site': 'mycompany.my.salesforce-sites.com',
      'an old address of a site': 'mycompany.force.com',
      'the address of a file': 'mycompany.file.force.com',
      'the address of a hosted page': 'mycompany.cloudforce.com',
      'the address of an experience site': 'mycompany.my.site.com',
      'an email address escaped in a script': email.replace('@', '\\u0040'),
      'an email address escaped in XML': email.replace('@', '&#0064;'),
      'the address of a chat server': 'mycompany.my.salesforce-scrt.com',
      'the address of user content': 'mycompany.file.force-user-content.com',
      'the address of a live agent': 'd.la1-c1-ia4.salesforceliveagent.com',
      'the address of a government org': 'mycompany.my.salesforce.mil',
      'the address of an org in China': 'mycompany.my.sfcrmproducts.cn',
      'the id of an org': `${orgId}EAK`,
      'the id of an org with two digits only': ['00D', 'AbCdEfGhIjKl'].join(''),
      'the id of an org after an underscore': `cache_${orgId}`,
      'a session token': `${orgId}!AQEAQabc.def_123`,
      'a refresh token': ['5Aep', '861TSESvWeug_xvFHRBTTbf_YrTWgEyjBJrfiN'].join(''),
      'a signed token': ['eyJhbGciOiJSUzI1NiJ9', 'eyJpc3MiOiIzTVZHOSJ9', 'c2lnbmF0dXJl'].join('.'),
      'the id of a record': ['001', '5g00000Ab1CdQAF'].join(''),
      'the id of a record without lower-case letters': ['005', '5G00000AB1CD'].join(''),
      'the long id of a record without lower-case letters': ['a0B', '5G00000AB1CDQA1'].join(''),
      'a date with a time': '2026-12-29T16:01:02.000Z',
      'a date without a time': '2026-12-29',
      'a date in words': 'Mon Dec 28 10:11:12 GMT 2026',
      'a date in words, the day first': 'Mon, 28 Dec 2026 10:11:12 GMT',
    };
    const withFile = (content: Recording['files'][string]): Recording => ({ ...dev1, files: { 'classes/Any.cls': content } });

    for (const [what, secret] of Object.entries(SECRETS)) {
      it(`would not pass with ${what}, and are cleaned of it`, () => {
        for (const text of [`// ${secret}`, `// ${Buffer.from(`user: ${secret}`).toString('base64')}`]) {
          const recording = withFile(text);
          expect(findIdentifiersInRecording(recording), text).to.not.deep.equal([]);
          expect(findIdentifiersInRecording(cleanRecording(recording, new Map())), `${text} is still there after the cleaning`).to.deep.equal([]);
        }
      });

      it(`would not pass with ${what} in an archive or in UTF-16`, () => {
        const archive = zipFiles({ 'a.txt': Buffer.from(`${'long text '.repeat(50)} ${secret}`) });
        expect(archive.toString('latin1'), 'the archive is not compressed').to.not.contain(secret);
        const contents = { archive, 'archive in an archive': zipFiles({ 'b.zip': archive }), 'UTF-16': Buffer.from(`\ufeff ${secret}`, 'utf16le') };
        for (const [where, content] of Object.entries(contents)) {
          expect(findIdentifiersInRecording(withFile({ base64: content.toString('base64') })), where).to.not.deep.equal([]);
        }
      });
    }

    it('are refused with a name that the org gives, whatever its case and what separates its words', () => {
      const planted: [string, string][] = [
        ['Jane Roe', 'class of jane_roe'],
        ['Roe', '<lastName>Roe</lastName>'],
        ['Example Widgets Inc.', 'examplewidgetsinc'],
        ['brave-otter-123', 'https://brave-otter-123.example'],
        ['secretns', 'secretns__Field__c'],
      ];
      for (const [name, text] of planted) {
        expect(() => refuseIdentifiers([dev1, withFile(text)], [name]), name).to.throw(`a name of the org: ${name}`);
        expect(() => refuseIdentifiers([withFile({ base64: zipFiles({ 'a.txt': Buffer.from(text) }).toString('base64') })], [name]), `${name} in an archive`).to.throw(name);
      }
      expect(() => refuseIdentifiers([withFile(email)], [])).to.throw('an email address');
      expect(() => refuseIdentifiers([dev1, uat], ['Jane Roe', 'Roe', 'Example Widgets Inc.', 'brave-otter-123', 'secretns'])).to.not.throw();
      expect(() => refuseIdentifiers([withFile('a heroes list')], ['Roe']), 'a part of an ordinary word').to.not.throw();
    });

    it('are cleaned of the names of the org, and refused with them, also when XML escapes some of their characters', () => {
      const planted: [string, string[]][] = [
        ['Smith & Sons', ['Smith & Sons', 'Smith &amp; Sons', 'Smith &#38; Sons', 'Smith &#x26; Sons', 'Smith &amp;amp; Sons', 'SMITH \\u0026 SONS']],
        ["O'Brien", ["O'Brien", 'O&apos;Brien', 'O&#39;Brien', 'O&#x0027;Brien', 'O%27Brien']],
        ['Müller', ['Müller', 'M&#252;ller', 'M&#xFC;ller']],
      ];
      for (const [name, texts] of planted) {
        for (const text of texts) {
          const recording = withFile(`<label>${text}</label>`);
          expect(() => refuseIdentifiers([recording], [name]), `${text} is not refused`).to.throw(`a name of the org: ${name}`);
          expect(cleanRecording(recording, new Map([[name, 'removed']])).files, `${text} is not cleaned`).to.deep.equal({ 'classes/Any.cls': '<label>removed</label>' });
        }
      }
    });

    it('get the same neutral name everywhere, whatever its case', () => {
      const recording: Recording = { ...dev1, namespace: 'Secret', reads: { 'PermissionSet:secret__A': { fullName: 'SECRET__A' } }, files: { 'a/secret__A.txt': 'Secret.A' } };
      const cleaned = cleanRecording(recording, new Map([['secret', 'neutral']]));
      expect(cleaned.namespace).to.equal('neutral');
      expect(cleaned.reads).to.deep.equal({ 'PermissionSet:neutral__A': { fullName: 'neutral__A' } });
      expect(cleaned.files).to.deep.equal({ 'a/neutral__A.txt': 'neutral.A' });
    });

    it('leave ordinary text as it is', () => {
      expect(findIdentifiers('Address_Geo_Clean_Rule_for_AddressOutputMapping Lc_Thing__c.Lc_Number__c 66.0 http://soap.sforce.com/2006/04/metadata')).to.deep.equal([]);
    });
  });
});

/** Without the entries of a profile or a permission set that hold a text */
function withoutBlocks(xml: string, text: string): string {
  return xml.replace(/^ {2,4}<(\w+)>\s*\n[\s\S]*?^ {2,4}<\/\1>\n/gm, (block) => (block.includes(text) ? '' : block));
}
