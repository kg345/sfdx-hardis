/**
 * Integration test for hardis:org:compare: the project of an admin against a real scratch org.
 *
 * The project is deployed first, so nothing differs. Then local files are changed one by one,
 * and each change must give the row that an admin expects. The unit tests replay the recorded
 * answers of two orgs (test/common/orgCompare/recordedOrgs.test.ts): this scenario proves that
 * Salesforce still answers the same way.
 *
 * It works in its own copy of the fixture project, and removes from the org what it deployed.
 * Its file name starts with "z" so that it runs after the other scenarios.
 *
 * Runs only via `yarn test:nuts:org`.
 */
import { expect } from 'chai';
import * as path from 'path';
import fs from '../../src/common/utils/fsUtils.js';
import type { CompareItem, CompareResult } from '../../src/common/orgCompare/types.js';
import { FIXTURE_PROJECT_DIR, getSharedNutOrgSessionOrSkip, NutOrgContext, runHardis, runSf } from './helpers/nutOrgProject.js';

const XMLNS = 'xmlns="http://soap.sforce.com/2006/04/metadata"';
const API_VERSION = '65.0';
const CLASS_FILE = 'classes/HardisNutCompare.cls';
const FIELD_FILE = 'objects/Account/fields/HardisNutCompareLevel__c.field-meta.xml';
const LABELS_FILE = 'labels/CustomLabels.labels-meta.xml';
const PERMISSION_SET_FILE = 'permissionsets/HardisNutComparePermSet.permissionset-meta.xml';

const xml = (root: string, body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<${root} ${XMLNS}>\n${body}\n</${root}>\n`;
const label = (name: string, value: string) =>
  `<labels><fullName>${name}</fullName><language>en_US</language><protected>false</protected><shortDescription>${name}</shortDescription><value>${value}</value></labels>`;
const classFiles = (name: string) => ({
  [`classes/${name}.cls`]: `public with sharing class ${name} {\n    // Compared with the org\n}\n`,
  [`classes/${name}.cls-meta.xml`]: xml('ApexClass', `<apiVersion>${API_VERSION}</apiVersion><status>Active</status>`),
});

const DEPLOYED_FILES: Record<string, string> = {
  ...classFiles('HardisNutCompare'),
  ...classFiles('HardisNutCompareOld'),
  [LABELS_FILE]: xml('CustomLabels', label('HardisNutCompareOne', 'One') + label('HardisNutCompareTwo', 'Two') + label('HardisNutCompareThree', 'Three')),
  [FIELD_FILE]: xml(
    'CustomField',
    '<fullName>HardisNutCompareLevel__c</fullName><externalId>false</externalId><label>Level</label><length>20</length><required>false</required><type>Text</type><unique>false</unique>'
  ),
  [PERMISSION_SET_FILE]: xml(
    'PermissionSet',
    '<classAccesses><apexClass>HardisNutCompare</apexClass><enabled>true</enabled></classAccesses>' +
      '<fieldPermissions><editable>true</editable><field>Account.HardisNutCompareLevel__c</field><readable>true</readable></fieldPermissions>' +
      '<hasActivationRequired>false</hasActivationRequired><label>Hardis NUT Compare</label>'
  ),
};
const DEPLOYED_ITEMS = [
  'ApexClass:HardisNutCompare',
  'ApexClass:HardisNutCompareOld',
  'CustomField:Account.HardisNutCompareLevel__c',
  'CustomLabel:HardisNutCompareOne',
  'CustomLabel:HardisNutCompareThree',
  'CustomLabel:HardisNutCompareTwo',
  'PermissionSet:HardisNutComparePermSet',
];
// How the testkit finds the Dev Hub that gives the scratch org
const DEV_HUB_VARIABLES = ['TESTKIT_AUTH_URL', 'TESTKIT_HUB_USERNAME', 'TESTKIT_JWT_KEY'];
const PICKS = ['ApexClass:HardisNutCompare*', 'CustomField:Account.HardisNutCompare*', 'CustomLabel:HardisNutCompare*', 'PermissionSet:HardisNutCompare*'];

describe('hardis:org:compare of a project with a real scratch org', () => {
  let ctx: NutOrgContext;
  let projectDir: string;
  let isDeployed = false;

  const pathOf = (file: string) => path.join(projectDir, 'force-app', 'main', 'default', file);
  const edit = async (file: string, from: string, to: string) => {
    const content = await fs.readFile(pathOf(file), 'utf8');
    expect(content, `${file} has no such text to change`).to.include(from);
    await fs.writeFile(pathOf(file), content.replace(from, to), 'utf8');
  };

  function compare(): CompareResult {
    const flags = PICKS.map((pick) => `--metadata "${pick}"`).join(' ');
    const { jsonOutput, shellOutput } = runHardis<CompareResult>({ ...ctx, projectDir }, `hardis:org:compare --target-org ${ctx.orgAlias} ${flags} --include-same --skip-report --agent --json`, { ensureExitCode: 0 });
    expect(jsonOutput?.result?.items, `the command gave no result:\n${shellOutput.stdout.slice(-2000)}`).to.be.an('array');
    return jsonOutput?.result as CompareResult;
  }

  before(async function () {
    this.timeout(1800000); // may create the scratch org when running this file alone
    if (!DEV_HUB_VARIABLES.some((name) => process.env[name])) {
      // eslint-disable-next-line no-console
      console.log(`[nuts-org] No Dev Hub to create an org (${DEV_HUB_VARIABLES.join(', ')} are not set): hardis:org:compare is not tested`);
      this.skip();
    }
    ctx = await getSharedNutOrgSessionOrSkip(this);
    projectDir = path.join(path.dirname(ctx.projectDir), 'org-compare-project');
    await fs.remove(projectDir);
    await fs.copy(path.join(FIXTURE_PROJECT_DIR, 'sfdx-project.json'), path.join(projectDir, 'sfdx-project.json'));
    for (const [file, content] of Object.entries(DEPLOYED_FILES)) {
      await fs.ensureDir(path.dirname(pathOf(file)));
      await fs.writeFile(pathOf(file), content, 'utf8');
    }
    // Set first: a deployment that fails half way can still have created something
    isDeployed = true;
    runSf(`project deploy start --source-dir force-app --ignore-conflicts --wait 30 --target-org ${ctx.orgAlias} --json`, { cwd: projectDir, devHubUsername: ctx.devHubUsername });
    // The org adds settings to a field, such as trackFeedHistory, that depend on its features
    runSf(`project retrieve start --metadata "CustomField:Account.HardisNutCompareLevel__c" --ignore-conflicts --wait 30 --target-org ${ctx.orgAlias} --json`, { cwd: projectDir, devHubUsername: ctx.devHubUsername });
  });

  after(async function () {
    this.timeout(1800000);
    if (isDeployed) {
      const members = DEPLOYED_ITEMS.map((item) => `--metadata "${item}"`).join(' ');
      const res = runSf(`project delete source ${members} --no-prompt --wait 30 --target-org ${ctx.orgAlias} --json`, { cwd: projectDir, devHubUsername: ctx.devHubUsername, tolerateFailure: true });
      expect(res.status, `what this scenario deployed is still in the org: ${res.output.slice(0, 1000)}`).to.equal(0);
    }
  });

  it('finds no difference right after the deployment', () => {
    const result = compare();
    const different = result.items.filter((item) => item.status !== 'same').map((item) => `${item.type}:${item.name} ${item.status}: ${item.description}`);
    expect(different, 'something differs from what was just deployed').to.deep.equal([]);
    expect(result.items.map((item) => `${item.type}:${item.name}`)).to.have.members(DEPLOYED_ITEMS);
    expect(result.summary.notCompared).to.equal(0);
  });

  it('tells each local change', async () => {
    for (const [file, content] of Object.entries(classFiles('HardisNutCompareNew'))) {
      await fs.writeFile(pathOf(file), content, 'utf8');
    }
    await edit(CLASS_FILE, 'Compared with the org', 'Changed in the project');
    await edit('classes/HardisNutCompareOld.cls-meta.xml', API_VERSION, '64.0');
    await edit(LABELS_FILE, '<value>Two</value>', '<value>Deux</value>');
    await edit(LABELS_FILE, label('HardisNutCompareThree', 'Three'), '');
    await edit(FIELD_FILE, '<label>Level</label>', '<label>Tier</label>');
    await edit(PERMISSION_SET_FILE, '<editable>true</editable>', '<editable>false</editable>');

    const result = compare();
    const items = new Map<string, CompareItem>(result.items.map((item) => [`${item.type}:${item.name}`, item]));
    const expected: Record<string, [string, string]> = {
      'ApexClass:HardisNutCompare': ['changed', 'Content differs'],
      'ApexClass:HardisNutCompareNew': ['added', 'Only in your project'],
      'ApexClass:HardisNutCompareOld': ['changed', `Only the API version differs: 64.0 in your project, ${API_VERSION} in`],
      'CustomField:Account.HardisNutCompareLevel__c': ['changed', 'Label: Tier in your project, Level in'],
      'CustomLabel:HardisNutCompareOne': ['same', 'The same'],
      'CustomLabel:HardisNutCompareThree': ['removed', 'Only in'],
      'CustomLabel:HardisNutCompareTwo': ['changed', 'Value: Deux in your project, Two in'],
      'PermissionSet:HardisNutComparePermSet': ['changed', 'HardisNutComparePermSet can only read Account.HardisNutCompareLevel__c in your project, but read and edit it in'],
    };
    expect([...items.keys()]).to.have.members(Object.keys(expected));
    for (const [name, [status, sentence]] of Object.entries(expected)) {
      expect(items.get(name)?.status, `${name}: ${items.get(name)?.description}`).to.equal(status);
      expect(items.get(name)?.description).to.include(sentence);
    }
  });
});
