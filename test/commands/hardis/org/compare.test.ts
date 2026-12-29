import { TestContext } from '@salesforce/core/testSetup';
import { stubSfCommandUx } from '@salesforce/sf-plugins-core';
import { MetadataResolver } from '@salesforce/source-deploy-retrieve';
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { stripVTControlCharacters } from 'util';
import OrgCompare from '../../../../src/commands/hardis/org/compare.js';
import { compareOrgs, type CompareCommandDependencies, type CompareCommandOptions } from '../../../../src/common/orgCompare/compareCommand.js';
import { COMPARE_GROUPS } from '../../../../src/common/orgCompare/picks.js';
import { runOrgCompare, type OrgCompareOptions } from '../../../../src/common/orgCompare/runOrgCompare.js';
import { getSavedFilter, listSavedFilters, saveFilter } from '../../../../src/common/orgCompare/savedFilters.js';
import type { CompareItem, CompareResult, MetadataPick } from '../../../../src/common/orgCompare/types.js';
import { isGitRepo } from '../../../../src/common/utils/index.js';
import { normalizeKey } from '../../../../src/common/utils/orgCompareUtils.js';
import { inLanguage } from '../../../common/orgCompare/inLanguage.js';
import { typesOfGroup } from '../../../common/orgCompare/standardRegistry.js';

const HOME_VARIABLES = ['HOME', 'USERPROFILE'];
const CHANGED_VARIABLES = [...HOME_VARIABLES, 'SFDX_HARDIS_PROGRESS_FILE'];
const FLOW_PICK: MetadataPick = { type: 'Flow', pattern: '*' };
const NOTHING_LEFT_TO_ASK = 'a question was asked without an answer prepared for it';

function item(type: string, name: string, status: CompareItem['status'], description: string, fields: Partial<CompareItem> = {}): CompareItem {
  return { type, name, status, description, sourceFile: null, targetFile: null, details: [], ...fields };
}

function resultWith(items: CompareItem[], fields: Partial<CompareResult> = {}): CompareResult {
  const summary = { added: 0, changed: 0, removed: 0, same: 0, notCompared: 0 };
  items.forEach((found) => summary[found.status]++);
  return { source: { kind: 'org', label: 'dev1' }, target: { kind: 'org', label: 'uat' }, apiVersion: '62.0', summary, items, ignoredCount: 0, managedCount: 0, allPicksCompared: true, warnings: [], warningDetails: [], reportFiles: [], ...fields };
}

const DIFFERENCES = [
  item('CustomField', 'Account.Tier__c', 'added', 'Only in dev1'),
  item('Flow', 'Onboarding', 'changed', 'Label: Tier in dev1, Level in uat'),
  item('Flow', 'Old', 'removed', 'Only in uat'),
];

async function failureOf(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return { message: 'the command did not stop with an error' };
}

const messageOf = async (promise: Promise<unknown>): Promise<string> => (await failureOf(promise)).message;

describe('hardis:org:compare', () => {
  const previousDir = process.cwd();
  const previousValues = CHANGED_VARIABLES.map((name) => process.env[name]);
  let tempDir: string;
  let lines: string[];
  let compared: OrgCompareOptions[];
  let questions: any[];

  // Its first answer is kept for the whole process: asked from the temporary folder, it would be wrong for the tests of other files
  before(() => isGitRepo());

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'org-compare-command-')));
    // The saved filters of the person running the tests must stay out of reach
    HOME_VARIABLES.forEach((name) => (process.env[name] = path.join(tempDir, 'home')));
    delete process.env.SFDX_HARDIS_PROGRESS_FILE;
    fs.mkdirSync(path.join(tempDir, 'work'));
    process.chdir(path.join(tempDir, 'work'));
    [lines, compared, questions] = [[], [], []];
  });

  afterEach(() => {
    process.chdir(previousDir);
    CHANGED_VARIABLES.forEach((name, index) => {
      if (previousValues[index] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previousValues[index];
      }
    });
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const openProject = () => fs.writeFileSync('sfdx-project.json', JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }));
  const output = () => stripVTControlCharacters(lines.join('\n'));
  const comparedPicks = () => compared.map((options) => options.picks);

  /** Runs without any org. Each answer is given to the next question, and may be computed from it */
  async function compare(options: Partial<CompareCommandOptions> = {}, answers: unknown[] = [], result = resultWith([])): Promise<CompareResult> {
    const remaining = [...answers];
    const nextAnswer = (question: any) => {
      questions.push({ ...question, message: stripVTControlCharacters(question.message) });
      expect(remaining, `${NOTHING_LEFT_TO_ASK}: ${question.message}`).to.not.have.lengthOf(0);
      const answer = remaining.shift();
      return typeof answer === 'function' ? answer(question) : answer;
    };
    const dependencies: CompareCommandDependencies = {
      compare: async (compareOptions) => {
        compared.push(compareOptions);
        return result;
      },
      ask: async (question) => ({ value: nextAnswer(question) }),
      askOrg: async (_command, { promptMessage }) => nextAnswer({ message: promptMessage }),
    };
    const commandThis: any = { id: 'hardis:org:compare', ux: { log: (line: string) => lines.push(line) } };
    const given = { metadata: [], includeManaged: false, includeSame: false, skipReport: true, canPrompt: true, ...options };
    const compareResult = await compareOrgs(given, commandThis, dependencies) as CompareResult;
    expect(remaining, 'some prepared answers were never asked for').to.deep.equal([]);
    return compareResult;
  }

  const twoOrgs = { sourceOrg: 'dev1', targetOrg: 'uat' };
  const choose = (title: string) => (question: any) => question.choices.find((choice: any) => choice.title === title).value;
  const tick = (...titles: string[]) => (question: any) => question.choices.filter((choice: any) => titles.includes(choice.title)).map((choice: any) => choice.value);

  describe('flags', () => {
    const $$ = new TestContext();

    beforeEach(() => {
      stubSfCommandUx($$.SANDBOX);
    });

    it('lists the saved filters and the groups, with their names in the language of the user', async () => {
      const filter = { name: 'Go-live', picks: [FLOW_PICK], includeManaged: true };
      await saveFilter(filter);
      const { filters, groups } = (await inLanguage('fr', () => OrgCompare.run(['--list-filters', '--json']))) as any;
      expect(filters).to.deep.equal([filter]);
      expect(groups.map((group: any) => group.id)).to.deep.equal(['objects', 'screens', 'automation', 'access', 'code', 'reports', 'other']);
      expect(groups[0].label).to.equal('Objets et champs');
      expect(groups[5].types).to.deep.equal(['Report', 'Dashboard', 'ReportType']);
      expect(groups[6].types).to.deep.equal(typesOfGroup('other'));
      expect(groups.every((group: any) => group.description), 'a group has no description').to.equal(true);
    });

    it('still lists the groups when the file of the filters is damaged, and never overwrites that file', async () => {
      const file = path.join(tempDir, 'home', '.sfdx', 'sfdx-hardis-compare-filters.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{broken');
      const { filters, groups, warnings, warningDetails } = (await OrgCompare.run(['--list-filters', '--json'])) as any;
      const message = `The saved filters file is damaged, fix or delete it: ${file}`;
      expect([filters, groups.length, warnings]).to.deep.equal([[], 7, [message]]);
      expect(warningDetails).to.deep.equal([{ code: 'OrgCompareFiltersDamaged', message, names: [file] }]);
      const refused = await failureOf(OrgCompare.run(['--metadata', 'Flow', '--save-filter', 'Mine', '--json']));
      expect([refused.message, refused.name]).to.deep.equal([message, 'OrgCompareFiltersDamaged']);
      expect(fs.readFileSync(file, 'utf8'), 'the damaged file was modified').to.equal('{broken');
    });

    it('takes the ids of the groups, and saves them with a filter', async () => {
      const args = ['--group', 'reports', '--group', 'access', '--metadata', 'Flow', '--save-filter', 'Mine', '--json'];
      const savedFilter = { name: 'Mine', groups: ['reports', 'access'], picks: [FLOW_PICK], includeManaged: false };
      expect(await OrgCompare.run(args)).to.deep.equal({ savedFilter });
      expect(((await OrgCompare.run(['--list-filters', '--json'])) as any).filters).to.deep.equal([savedFilter]);
    });

    it('deletes a saved filter, and names the others when it does not exist', async () => {
      await saveFilter({ name: 'Go-live', picks: [FLOW_PICK], includeManaged: false });
      await saveFilter({ name: 'Other', picks: [FLOW_PICK], includeManaged: false });
      expect(await OrgCompare.run(['--delete-filter', 'go-LIVE', '--json'])).to.deep.equal({ deletedFilter: 'Go-live' });
      expect((await listSavedFilters()).map((filter) => filter.name)).to.deep.equal(['Other']);
      expect(await messageOf(OrgCompare.run(['--delete-filter', 'Go-live']))).to.equal('There is no saved filter named Go-live. Saved filters: Other');
    });

    for (const flag of ['--agent', '--json']) {
      it(`asks nothing with ${flag}, and names the flags that say what to compare`, async () => {
        const message = await messageOf(OrgCompare.run([flag, '--source-org', 'dev1', '--target-org', 'uat']));
        expect(message).to.contain('--metadata').and.to.contain('--manifest').and.to.contain('--filter');
      });
    }

    it('saves a filter without any org when only the picks are given', async () => {
      const savedFilter = { name: 'Go-live', picks: [FLOW_PICK, { type: 'Profile', pattern: 'Sales' }], includeManaged: true };
      const args = ['--metadata', 'Flow', '--metadata', 'Profile:Sales', '--include-managed', '--save-filter', ' Go-live '];
      expect(await OrgCompare.run([...args, '--json'])).to.deep.equal({ savedFilter });
      expect(await listSavedFilters()).to.deep.equal([savedFilter]);
    });

    it('refuses --delete-filter with a flag that picks, compares or saves, which it would ignore', async () => {
      await saveFilter({ name: 'Go-live', picks: [FLOW_PICK], includeManaged: false });
      for (const flag of ['source-org', 'target-org', 'group', 'metadata', 'manifest', 'filter', 'save-filter']) {
        expect(await messageOf(OrgCompare.run(['--delete-filter', 'Go-live', `--${flag}`, 'Flow'])), flag).to.contain(`--${flag}`).and.to.contain('--delete-filter');
      }
      expect(await listSavedFilters(), 'the filter was deleted').to.have.lengthOf(1);
    });

    it('refuses a filter without a name before anything else', async () => {
      expect(await messageOf(OrgCompare.run(['--agent', '--save-filter', ' ']))).to.equal('A saved filter needs a name');
    });

    it('names the flag of a missing org when it can not ask', async () => {
      expect(await messageOf(OrgCompare.run(['--agent', '--metadata', 'Flow', '--source-org', 'dev1']))).to.contain('--target-org');
      expect(await messageOf(OrgCompare.run(['--agent', '--metadata', 'Flow', '--target-org', 'uat']))).to.contain('--source-org');
    });
  });

  describe('picks given by flags', () => {
    it('compares the picks of the filter, the manifest and the flag together, each once', async () => {
      await saveFilter({ name: 'Go-live', picks: [FLOW_PICK], includeManaged: true });
      fs.writeFileSync('package.xml', '<Package><types><members>Hello</members><name>ApexClass</name></types><types><members>*</members><name>Flow</name></types></Package>');
      await compare({ ...twoOrgs, filter: 'go-live', manifest: 'package.xml', metadata: ['Profile:Sales', 'ApexClass:Hello'], saveFilter: 'Everything' });
      const picks = [FLOW_PICK, { type: 'ApexClass', pattern: 'Hello' }, { type: 'Profile', pattern: 'Sales' }];
      expect(comparedPicks()).to.deep.equal([picks]);
      expect(compared[0].includeManaged, 'the choice about managed items of the filter was lost').to.equal(true);
      expect(await getSavedFilter('Everything')).to.deep.equal({ name: 'Everything', picks, includeManaged: true });
    });

    it('picks the same types for a group as ticking it does, each once', async () => {
      await compare(twoOrgs, [tick('Automation', 'Reports and dashboards'), '']);
      await compare({ ...twoOrgs, group: ['automation', 'reports', 'automation'], metadata: ['Flow'] });
      expect(comparedPicks()[1]).to.deep.equal(comparedPicks()[0]);
    });

    it('refuses an unknown group before anything is saved or compared, and gives the ids', async () => {
      const validIds = ['objects', 'screens', 'automation', 'access', 'code', 'reports', 'other'];
      for (const group of ['Automation', 'nope', '']) {
        const { name, data, message } = await failureOf(compare({ ...twoOrgs, group: ['objects', group], saveFilter: 'Mine' }));
        expect([name, data]).to.deep.equal(['OrgCompareUnknownGroup', { group, validIds }]);
        expect(message).to.contain(validIds.join(', '));
      }
      expect([await listSavedFilters(), compared]).to.deep.equal([[], []]);
    });

    it('uses the types that a saved group has when the filter runs', async () => {
      await compare({ group: ['reports'], saveFilter: 'Reports' });
      const reports = COMPARE_GROUPS.find(({ id }) => id === 'reports')!;
      const previousTypes = reports.types;
      reports.types = ['Report', 'ReportType'];
      try {
        await compare({ ...twoOrgs, filter: 'Reports', metadata: ['Flow'] });
      } finally {
        reports.types = previousTypes;
      }
      expect(comparedPicks()).to.deep.equal([['Report', 'ReportType', 'Flow'].map((type) => ({ type, pattern: '*' }))]);
    });

    it('keeps the groups of a filter that is saved again under another name', async () => {
      await compare({ group: ['reports'], metadata: ['Flow'], saveFilter: 'First' });
      await compare({ filter: 'First', group: ['code'], metadata: ['Profile'], saveFilter: 'Second' });
      expect(await getSavedFilter('Second')).to.deep.equal({ name: 'Second', groups: ['reports', 'code'], picks: [FLOW_PICK, { type: 'Profile', pattern: '*' }], includeManaged: false });
    });

    it('gives a stable code to each error that the screen explains', async () => {
      fs.writeFileSync('broken.xml', '<Package><types>');
      fs.writeFileSync('typo.xml', '<Package><types><members>*</members><name>Flowww</name></types></Package>');
      const silent = { canPrompt: false };
      const failures: [Partial<CompareCommandOptions>, string, unknown][] = [
        [{ ...twoOrgs, metadata: ['CustomFeild'] }, 'OrgCompareUnknownType', { type: 'CustomFeild' }],
        [{ ...twoOrgs, metadata: ['Flow:'] }, 'OrgComparePickWithoutName', { pick: 'Flow:' }],
        [{ ...twoOrgs, filter: 'Nope' }, 'OrgCompareUnknownFilter', { name: 'Nope', savedFilters: [] }],
        [{ ...twoOrgs, manifest: 'missing.xml' }, 'OrgCompareManifestNotRead', { file: 'missing.xml' }],
        [{ ...twoOrgs, manifest: 'broken.xml' }, 'OrgCompareManifestNotRead', { file: 'broken.xml' }],
        [{ ...twoOrgs, manifest: 'typo.xml' }, 'OrgCompareUnknownType', { type: 'Flowww', file: 'typo.xml' }],
        [{ ...silent, ...twoOrgs }, 'OrgCompareNothingPicked', undefined],
        [{ ...silent, sourceOrg: 'dev1', metadata: ['Flow'] }, 'OrgCompareTargetMissing', undefined],
        [{ ...silent, sourceOrg: 'dev1', targetOrg: ' ', metadata: ['Flow'] }, 'OrgCompareTargetMissing', undefined],
        [{ ...silent, targetOrg: 'uat', metadata: ['Flow'] }, 'OrgCompareSourceMissing', undefined],
        [{ saveFilter: ' ' }, 'OrgCompareFilterWithoutName', undefined],
      ];
      for (const [options, code, data] of failures) {
        const failure = await failureOf(compare(options));
        expect([failure.name, failure.data], failure.message).to.deep.equal([code, data]);
      }
      expect((await failureOf(compare({ ...twoOrgs, manifest: 'typo.xml' }))).message).to.equal('Could not read typo.xml: Unknown metadata type: Flowww');
    });

    it('warns about the types of a package.xml that have no member, as nothing is compared for them', async () => {
      fs.writeFileSync('package.xml', '<Package><types><name>Flow</name></types><types><members></members><name>Report</name></types><types><name>Layout</name></types><types><members>Hello</members><name>ApexClass</name></types></Package>');
      await compare({ ...twoOrgs, manifest: 'package.xml', metadata: ['Layout'] });
      expect(comparedPicks()).to.deep.equal([[{ type: 'ApexClass', pattern: 'Hello' }, { type: 'Layout', pattern: '*' }]]);
      expect(compared[0].typesWithoutMembers, 'a type that another flag picks is compared').to.deep.equal(['Flow', 'Report']);
      await compare({ manifest: 'package.xml', saveFilter: 'Mine' });
      expect(output()).to.contain('Nothing is picked for these types of the package.xml, which list no member: Flow, Report, Layout');
      expect(await getSavedFilter('Mine')).to.deep.equal({ name: 'Mine', picks: [{ type: 'ApexClass', pattern: 'Hello' }], includeManaged: false });
    });

    it('only saves the filter when no org is given', async () => {
      await compare({ metadata: ['Flow'], saveFilter: 'Flows' });
      expect(compared, 'a comparison was run').to.deep.equal([]);
      expect((await getSavedFilter('Flows')).picks).to.deep.equal([FLOW_PICK]);
      expect(output()).to.contain('Filter saved: Flows');
    });

    it('does not take a forgotten target org for a filter to save only', async () => {
      const forgotten = { sourceOrg: 'dev1', metadata: ['Flow'], saveFilter: 'Flows' };
      expect(await messageOf(compare({ ...forgotten, canPrompt: false }))).to.equal('Give the org to compare with in --target-org');
      expect(await listSavedFilters(), 'the filter was saved although the command stopped').to.deep.equal([]);
      await compare(forgotten, [{ alias: 'uat' }]);
      expect([compared[0].sourceOrg, compared[0].targetOrg]).to.deep.equal(['dev1', 'uat']);
    });

    it('refuses an empty org name, and names its flag', async () => {
      openProject();
      const picked = { metadata: ['Flow'], saveFilter: 'Flows' };
      expect(await messageOf(compare({ ...picked, targetOrg: '' }))).to.equal('The name of the org is missing in --target-org');
      expect(await messageOf(compare({ ...picked, sourceOrg: ' ', targetOrg: 'uat' }))).to.equal('The name of the org is missing in --source-org');
      expect(await listSavedFilters()).to.deep.equal([]);
      expect(compared).to.deep.equal([]);
    });

    it('refuses a blank filter name before any question', async () => {
      expect(await messageOf(compare({ saveFilter: '  ' }))).to.equal('A saved filter needs a name');
      expect(questions).to.deep.equal([]);
    });

    it('stops with one message on a wrong pick, filter or manifest, before anything is compared', async () => {
      fs.writeFileSync('broken.xml', '<Package><types>');
      fs.writeFileSync('empty.xml', '<Package></Package>');
      expect(await messageOf(compare({ ...twoOrgs, metadata: ['CustomFeild'] }))).to.equal('Unknown metadata type: CustomFeild');
      expect(await messageOf(compare({ ...twoOrgs, filter: 'Nope' }))).to.equal('There is no saved filter named Nope. No filter is saved yet');
      expect(await messageOf(compare({ ...twoOrgs, manifest: 'missing.xml' }))).to.equal('File not found: missing.xml');
      expect(await messageOf(compare({ ...twoOrgs, manifest: 'broken.xml' }))).to.match(/^Could not read broken.xml: [^\n]+$/);
      expect(await messageOf(compare({ ...twoOrgs, manifest: 'empty.xml' }))).to.equal('Pick at least one metadata type to compare');
      expect(compared).to.deep.equal([]);
    });

    it('warns that comparing everything takes long, but not a few types', async () => {
      await compare({ ...twoOrgs, metadata: ['Flow'] });
      expect(output()).to.not.contain('long time');
      await compare({ ...twoOrgs, metadata: ['*'] });
      expect(output()).to.contain('long time');
    });

    it('compares the project of the folder when no source org is given', async () => {
      openProject();
      await compare({ targetOrg: 'uat', metadata: ['Flow'] });
      expect([compared[0].sourceOrg, compared[0].targetOrg]).to.deep.equal([null, 'uat']);
    });
  });

  describe('questions', () => {
    it('asks for the orgs first, then for groups, and saves nothing when enter is pressed', async () => {
      await compare({}, [{ alias: 'dev1', username: 'a@example.com' }, { username: 'b@example.com' }, tick('Automation', 'Reports and dashboards'), '']);
      expect(questions.map((question) => question.message)).to.deep.equal([
        'Which org do the changes come from?',
        'Which org do you want to compare it with?',
        'What do you want to compare?',
        'Save this choice as a filter? Type a name, or press enter to skip. A filter with the same name is replaced',
      ]);
      expect([compared[0].sourceOrg, compared[0].targetOrg]).to.deep.equal(['dev1', 'b@example.com']);
      const types = [...typesOfGroup('automation'), ...typesOfGroup('reports')];
      expect(comparedPicks()).to.deep.equal([types.map((type) => ({ type, pattern: '*' }))]);
      expect(await listSavedFilters()).to.deep.equal([]);
    });

    it('offers the project of the folder as the source', async () => {
      openProject();
      await compare({ targetOrg: 'uat' }, [choose('The project in this folder'), tick('Automation'), '']);
      expect(compared[0].sourceOrg).to.equal(null);
      await compare({ targetOrg: 'uat' }, [choose('An org'), { alias: 'dev1' }, tick('Automation'), '']);
      expect(compared[1].sourceOrg).to.equal('dev1');
    });

    it('explains every group, and asks for no type when all of them are ticked', async () => {
      await compare(twoOrgs, [(question: any) => question.choices.map((choice: any) => choice.value), '']);
      const [{ choices, type }] = questions;
      expect(type).to.equal('multiselect');
      expect(choices.filter((choice: any) => !choice.description)).to.deep.equal([]);
      expect(choices.find((choice: any) => choice.title === 'Everything else').description).to.contain('longer');
      expect(comparedPicks()[0]).to.have.lengthOf(new Set(comparedPicks()[0].map((pick) => pick.type)).size);
      expect(output()).to.contain('long time');
    });

    it('asks for the metadata types when the groups are not precise enough', async () => {
      await compare(twoOrgs, [tick('Choose metadata types'), tick('Layout', 'CustomField'), '']);
      expect(comparedPicks()).to.deep.equal([[{ type: 'CustomField', pattern: '*' }, { type: 'Layout', pattern: '*' }]]);
    });

    it('refuses an empty choice', async () => {
      expect(await messageOf(compare(twoOrgs, [[]]))).to.equal('Pick at least one metadata type to compare');
      expect(questions[0].validate([])).to.equal('Pick at least one metadata type to compare');
      expect(questions[0].validate(['objects'])).to.equal(true);
    });

    it('saves the choice under the name typed', async () => {
      await compare({ ...twoOrgs, includeManaged: true }, [tick('Reports and dashboards'), ' Reports ']);
      expect(await getSavedFilter('Reports')).to.deep.equal({ name: 'Reports', groups: ['reports'], picks: [], includeManaged: true });
      expect(output()).to.contain('Filter saved: Reports');
    });

    it('stops when the saved filter that was chosen names an unknown type, as with --filter', async () => {
      await saveFilter({ name: 'Old', picks: [FLOW_PICK, { type: 'Flowww', pattern: '*' }], includeManaged: false });
      expect(await messageOf(compare(twoOrgs, [choose('Old')]))).to.equal('Unknown metadata type: Flowww');
      expect(await messageOf(compare({ ...twoOrgs, filter: 'Old' }))).to.equal('Unknown metadata type: Flowww');
      expect(comparedPicks()).to.deep.equal([]);
    });

    it('offers the saved filters first, without asking to save one again', async () => {
      await saveFilter({ name: 'Go-live', groups: ['reports'], picks: [FLOW_PICK, { type: 'Profile', pattern: 'Sales' }], includeManaged: true });
      await compare(twoOrgs, [choose('Go-live')]);
      expect(questions[0].choices.map((choice: any) => [choice.title, choice.description])).to.deep.equal([
        ['Go-live', 'Reports and dashboards, Flow, Profile:Sales'],
        ['Something else', 'Choose groups or types of metadata'],
      ]);
      expect([comparedPicks()[0].length, compared[0].includeManaged]).to.deep.equal([5, true]);
      await compare({ ...twoOrgs, saveFilter: 'Mine' }, [choose('Something else'), tick('Automation')]);
      expect((await getSavedFilter('Mine')).groups).to.deep.equal(['automation']);
    });
  });

  describe('output', () => {
    const metadata = ['Flow'];

    it('gives the counts in plain words, then what differs, then the warnings', async () => {
      const result = resultWith(DIFFERENCES, { warnings: ['Standard fields were not compared'] });
      result.summary.same = 40;
      await compare({ ...twoOrgs, metadata }, [], result);
      const expected = ['Only in dev1: 1', 'Different: 1', 'Only in uat: 1', 'The same: 40', 'What differs', 'Label: Tier in dev1, Level in uat', 'Standard fields were not compared'];
      const positions = expected.map((text) => output().indexOf(text));
      expect(positions, `something is missing or out of order in: ${output()}`).to.deep.equal([...positions].filter((position) => position >= 0).sort((a, b) => a - b));
      expect(output()).to.match(/Type +\| Name +\| Result +\| What differs/);
      expect(output()).to.match(/Flow +\| Old +\| Only in uat/);
      expect(output()).to.not.contain('No difference').and.not.to.contain('Not compared');
    });

    it('says plainly that there is no difference', async () => {
      const result = resultWith([]);
      result.summary.same = 40;
      await compare({ ...twoOrgs, metadata }, [], result);
      expect(output()).to.contain('No difference in what was compared between dev1 and uat. Items compared: 40');
    });

    it('does not announce a success when some picks were left out', async () => {
      const result = resultWith([], { allPicksCompared: false, warnings: ['Nothing was found for these picks. Check their names: Flow:Typo'] });
      result.summary.same = 1;
      await compare({ ...twoOrgs, metadata }, [], result);
      expect(output()).to.not.contain('No difference');
      expect(output()).to.contain('The items that were compared are the same. Some of what you picked was not compared, see the warnings').and.to.contain('Flow:Typo');
    });

    it('does not announce a success when the org gives more access than the project', async () => {
      const warning = 'In uat, some profiles have access or settings that are not in your project: 12. Profiles to check: Sales';
      const project = { source: { kind: 'local' as const, label: 'your project' } };
      const result = resultWith([], { ...project, warnings: [warning], warningDetails: [{ code: 'OrgCompareAccessNotInProject', message: warning, names: ['Sales'] }] });
      result.summary.same = 40;
      await compare({ ...twoOrgs, metadata }, [], result);
      expect(output()).to.not.contain('No difference');
      expect(output()).to.contain('What was compared from your project is the same in uat, but some profiles have more in uat, see the warnings. Items compared: 40').and.to.contain(warning);
      const success = lines.filter((line) => line.includes('\u001b[32m'));
      expect(success, 'a green line reads as a success').to.deep.equal([]);
    });

    it('says how many items .forceignore left out, only when there are some', async () => {
      await compare({ ...twoOrgs, metadata }, [], resultWith(DIFFERENCES));
      expect(output()).to.not.contain('.forceignore');
      await compare({ ...twoOrgs, metadata }, [], resultWith(DIFFERENCES, { ignoredCount: 3 }));
      expect(output()).to.contain('Items left out because of the .forceignore file: 3');
    });

    it('never says that there is no difference when some items could not be compared', async () => {
      const result = resultWith([item('Flow', 'Old', 'notCompared', 'Could not be compared: uat: Session expired')]);
      result.summary.same = 40;
      await compare({ ...twoOrgs, metadata }, [], result);
      expect(output()).to.not.contain('No difference');
      expect(output()).to.contain('Some items could not be compared: 1').and.to.contain('uat: Session expired');
    });

    it('gives one line to many items of a type that were not compared for the same reason', async () => {
      const notCompared = (type: string, name: string, reason: string) => item(type, name, 'notCompared', `Could not be compared: ${reason}`, { reason });
      const layouts = ['A', 'B', 'C', 'D'].map((name) => notCompared('Layout', `Layout${name}`, 'uat: not returned'));
      const flows = ['A', 'B', 'C'].map((name) => notCompared('Flow', `Flow${name}`, 'uat: not returned'));
      const result = await compare({ ...twoOrgs, metadata }, [], resultWith([...layouts, notCompared('Layout', 'LayoutE', 'uat: malformed'), ...flows, ...DIFFERENCES]));
      expect(output()).to.match(/Layout +\| 4 items +\| Not compared +\| Could not be compared: uat: not returned/);
      expect(output()).to.not.contain('LayoutA').and.not.to.contain('LayoutD');
      expect(output(), 'another reason has its own line').to.contain('LayoutE');
      expect(output(), 'three items keep their own lines').to.contain('FlowA').and.to.contain('FlowB').and.to.contain('FlowC');
      expect(output()).to.contain('Some items could not be compared: 8');
      expect(result.items, 'the JSON keeps every item').to.have.lengthOf(11);
    });

    it('does not take an empty comparison for an absence of differences', async () => {
      await compare({ ...twoOrgs, metadata });
      expect(output()).to.contain('Nothing was found to compare').and.not.to.contain('No difference');
    });

    it('says how many items of installed packages were left out, only when there are some', async () => {
      await compare({ ...twoOrgs, metadata }, [], resultWith(DIFFERENCES));
      expect(output()).to.not.contain('--include-managed');
      await compare({ ...twoOrgs, metadata }, [], resultWith(DIFFERENCES, { managedCount: 12 }));
      expect(output()).to.contain('Items of installed packages left out: 12. To compare them, add --include-managed');
    });

    it('writes the reports and returns their paths, unless told not to', async () => {
      const progressFile = path.join(tempDir, 'progress.jsonl');
      const written = await compare({ ...twoOrgs, metadata, skipReport: false }, [], resultWith(DIFFERENCES));
      expect(written.reportFiles.map((file) => path.extname(file))).to.deep.equal(['.csv', '.xlsx', '.xml']);
      expect(written.reportFiles.filter((file) => !fs.existsSync(file))).to.deep.equal([]);
      const { file: prefix } = OrgCompare.reports[0];
      const writtenFiles = written.reportFiles.map((file) => path.relative('hardis-report', file).replace(/\\/g, '/'));
      expect(writtenFiles.map((file) => file.slice(0, file.lastIndexOf('/') + 1)), 'the help page names other folders than the ones written').to.deep.equal(['', 'xls/', '']);
      expect(writtenFiles.every((file) => path.basename(file).startsWith(`${prefix}-dev1-vs-uat-`)), writtenFiles.join(', ')).to.equal(true);
      expect(fs.existsSync(progressFile), 'a progress file was written without being asked for').to.equal(false);
      process.env.SFDX_HARDIS_PROGRESS_FILE = progressFile;
      await compare({ ...twoOrgs, metadata, skipReport: false }, [], resultWith(DIFFERENCES));
      const { step, message } = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
      expect([step, message]).to.deep.equal(['writingReports', 'Writing the reports']);
      fs.rmSync(progressFile);
      fs.rmSync('hardis-report', { recursive: true });
      const skipped = await compare({ ...twoOrgs, metadata }, [], resultWith(DIFFERENCES));
      expect(skipped.reportFiles).to.deep.equal([]);
      expect(fs.existsSync(progressFile), 'a step was announced although no report is written').to.equal(false);
      expect(fs.existsSync('hardis-report')).to.equal(false);
    });

    it('explains in the help the differences that detailCount leaves out', () => {
      for (const field of ['detailCount', 'unlistedEntries', 'notInSource']) {
        expect(OrgCompare.description).to.contain(`\`${field}\``);
      }
    });

    it('returns the JSON that the VS Code screen reads', async () => {
      const flow = (label: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<Flow xmlns="http://soap.sforce.com/2006/04/metadata"><label>${label}</label></Flow>\n`;
      const flows: Record<string, Record<string, string>> = { dev1: { Changed: flow('Tier'), New: flow('New') }, uat: { Changed: flow('Level') } };
      const fileOf = (org: string, name: string) => path.join(tempDir, org, 'flows', `${name}.flow-meta.xml`);
      for (const [org, files] of Object.entries(flows)) {
        fs.mkdirSync(path.join(tempDir, org, 'flows'), { recursive: true });
        Object.entries(files).forEach(([name, content]) => fs.writeFileSync(fileOf(org, name), content));
      }
      const options: OrgCompareOptions = {
        ...twoOrgs,
        picks: [FLOW_PICK, { type: 'Queue', pattern: '*' }],
        includeManaged: false,
        includeSame: false,
        commandThis: {},
        dependencies: {
          connect: async (org) => ({ username: org, orgId: org, namespace: null, maxApiVersion: '68.0', connection: { org, setApiVersion: () => undefined } as any }),
          createLister: (connection: any) => ({
            describe: async () => ['Flow', 'Queue'],
            list: async ([{ type }]) => {
              if (type === 'Queue') {
                throw new Error('Listing refused');
              }
              return Object.keys(flows[connection.org]).map((fullName) => ({ fullName })) as any;
            },
            standardValueSets: async () => [],
          }),
          createReader: ({ label }) => ({
            label,
            read: async ({ Flow: names }) => ({
              components: new MetadataResolver().getComponentsFromPath(path.join(tempDir, label)),
              notFound: new Set(names.filter((name) => !flows[label][name]).map((name) => normalizeKey('Flow', name))),
              problem: null,
            }),
          }),
        },
      };
      const result = await compare({ ...twoOrgs, metadata }, [], await runOrgCompare(options));
      expect(result).to.deep.equal({
        source: { kind: 'org', label: 'dev1' },
        target: { kind: 'org', label: 'uat' },
        apiVersion: '68.0',
        summary: { added: 1, changed: 1, removed: 0, same: 0, notCompared: 1 },
        items: [
          {
            type: 'Flow',
            name: 'Changed',
            status: 'changed',
            typeLabel: 'Flow',
            group: 'automation',
            statusLabel: 'Different',
            description: 'Label: Tier in dev1, Level in uat',
            sourceFile: fileOf('dev1', 'Changed'),
            targetFile: fileOf('uat', 'Changed'),
            files: [{ source: fileOf('dev1', 'Changed'), target: fileOf('uat', 'Changed') }],
            detailCount: 1,
            details: [{ kind: 'property', key: 'label', status: 'changed', source: 'Tier', target: 'Level', sourceText: 'Tier', targetText: 'Level', description: 'Label: Tier in dev1, Level in uat' }],
          },
          {
            type: 'Flow',
            name: 'New',
            status: 'added',
            typeLabel: 'Flow',
            group: 'automation',
            statusLabel: 'Only in dev1',
            description: 'Only in dev1',
            sourceFile: fileOf('dev1', 'New'),
            targetFile: null,
            files: [{ source: fileOf('dev1', 'New'), target: null }],
            detailCount: 0,
            details: [],
          },
          {
            type: 'Queue',
            name: '*',
            status: 'notCompared',
            typeLabel: 'Queue',
            group: 'access',
            statusLabel: 'Not compared',
            description: 'Could not be compared: dev1: Listing refused; uat: Listing refused',
            sourceFile: null,
            targetFile: null,
            files: [],
            detailCount: 0,
            details: [],
            reason: 'dev1: Listing refused\nuat: Listing refused',
          },
        ],
        ignoredCount: 0,
        managedCount: 0,
        allPicksCompared: false,
        warnings: [],
        warningDetails: [],
        reportFiles: [],
      });
    });
  });
});
