import { MetadataResolver, RegistryAccess, type SourceComponent } from '@salesforce/source-deploy-retrieve';
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { compareContent } from '../../../src/common/orgCompare/compareContent.js';
import fsUtils from '../../../src/common/utils/fsUtils.js';
import { groupByKey, normalizeKey } from '../../../src/common/utils/orgCompareUtils.js';

type Files = Record<string, string>;

const FIELD_FILE = 'objects/Account/fields/Tier__c.field-meta.xml';
const OBJECT_FILE = 'objects/Account/Account.object-meta.xml';
const LABELS_FILE = 'labels/CustomLabels.labels-meta.xml';

function xml(root: string, body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="http://soap.sforce.com/2006/04/metadata" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">${body}</${root}>\n`;
}

function field(body: string): Files {
  return { [FIELD_FILE]: xml('CustomField', `<fullName>Tier__c</fullName>${body}`) };
}

function lwc(files: Files = {}): Files {
  const all = { 'hello.js': 'export default 1;\n', 'hello.js-meta.xml': xml('LightningComponentBundle', '<apiVersion>62.0</apiVersion>'), ...files };
  return Object.fromEntries(Object.entries(all).map(([name, content]) => [`lwc/hello/${name}`, content]));
}

describe('org compare two-way content comparison', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'org-compare-content-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function componentsOf(side: string, files: Files, type: string, name: string, registry?: RegistryAccess): SourceComponent[] {
    const root = path.join(tempDir, side);
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
    const found = groupByKey(new MetadataResolver(registry).getComponentsFromPath(root)).get(normalizeKey(type, name));
    expect(found, `the test files of the ${side} do not hold ${type} ${name}`).to.not.equal(undefined);
    return found!;
  }

  async function compare(source: Files, target: Files, type: string, name: string, targetName = name) {
    return compareContent(componentsOf('source', source, type, name), componentsOf('target', target, type, targetName), new Map());
  }

  const filesOf = (file: string) => ({ source: path.join(tempDir, 'source', file), target: path.join(tempDir, 'target', file) });
  const compareFields = (source: string, target: string) => compare(field(source), field(target), 'CustomField', 'Account.Tier__c');

  it('sees no difference in indentation, comments, line endings and empty tags', async () => {
    const result = await compareFields(
      '<label>Tier</label><description>a\nb</description>',
      '\r\n    <!-- a comment -->\r\n    <label>Tier</label>\r\n  <description>a\r\nb</description><inlineHelpText xsi:nil="true"/>\r\n'
    );
    expect(result).to.deep.equal({ same: true, apiVersionOnly: false, details: [], detailCount: 0, differentFiles: [], contentDiffers: false });
  });

  it('reports a tag that only one side has, in both directions', async () => {
    const without = '<label>Tier</label>';
    const withTag = `${without}<required>true</required>`;
    const onlyInTarget = await compareFields(without, withTag);
    expect(onlyInTarget.same, 'a tag only in the target was missed').to.equal(false);
    expect(onlyInTarget.details).to.deep.equal([{ kind: 'property', key: 'required', status: 'removed', source: null, target: 'true' }]);
    const onlyInSource = await compareFields(withTag, without);
    expect(onlyInSource.same, 'a tag only in the source was missed').to.equal(false);
    expect(onlyInSource.details).to.deep.equal([{ kind: 'property', key: 'required', status: 'added', source: 'true', target: null }]);
  });

  it('gives both values of a changed label', async () => {
    const result = await compareFields('<label>Tier</label>', '<label>Level</label>');
    expect(result).to.deep.equal({
      same: false,
      apiVersionOnly: false,
      detailCount: 1,
      details: [{ kind: 'property', key: 'label', status: 'changed', source: 'Tier', target: 'Level' }],
      differentFiles: [filesOf('objects/Account/fields/Tier__c.field-meta.xml')],
      contentDiffers: false,
    });
  });

  describe('settings that are not plain text', () => {
    const PICKLIST_VALUES = 'valueSet.valueSetDefinition.value';
    const valueSet = (...names: string[]) =>
      `<valueSet><valueSetDefinition>${names.map((name) => `<value><fullName>${name}</fullName></value>`).join('')}</valueSetDefinition></valueSet>`;
    const withoutValue = (key: string, status: string) => ({ kind: 'property', key, status, source: null, target: null });

    it('tells picklist values in another order from other picklist values', async () => {
      const inAnotherOrder = await compareFields(valueSet('Gold', 'Silver'), valueSet('Silver', 'Gold'));
      expect(inAnotherOrder.same).to.equal(false);
      expect(inAnotherOrder.details).to.deep.equal([{ ...withoutValue(PICKLIST_VALUES, 'changed'), otherOrderOnly: true }]);
      expect((await compareFields(valueSet('Gold', 'Silver'), valueSet('Gold'))).details, 'a missing value was not told').to.deep.equal([withoutValue(PICKLIST_VALUES, 'changed')]);
      expect((await compareFields(valueSet('Gold', 'Gold', 'Silver'), valueSet('Gold', 'Silver', 'Silver'))).details, 'other values were taken for another order').to.deep.equal([
        withoutValue(PICKLIST_VALUES, 'changed'),
      ]);
    });

    it('counts them after the settings that have a value to show', async () => {
      const { details } = await compareFields(`${valueSet('Gold', 'Silver')}<label>Tier</label>`, `${valueSet('Gold')}<label>Level</label>`);
      expect(details.map((detail) => detail.key)).to.deep.equal(['label', PICKLIST_VALUES]);
    });

    it('does not blame the picklist values when another setting of the picklist differs', async () => {
      const picklist = (restricted: boolean) => valueSet('Gold').replace('<valueSet>', `<valueSet><restricted>${restricted}</restricted>`);
      expect((await compareFields(picklist(true), picklist(false))).details).to.deep.equal([{ kind: 'property', key: 'valueSet.restricted', status: 'changed', source: 'true', target: 'false' }]);
    });

    it('says which side has a setting that the other side does not have', async () => {
      const lookup = '<lookupFilter><active>true</active></lookupFilter>';
      expect((await compareFields(lookup, '')).details).to.deep.equal([withoutValue('lookupFilter', 'added')]);
      expect((await compareFields('', lookup)).details).to.deep.equal([withoutValue('lookupFilter', 'removed')]);
    });

    it('names every kind of flow step that differs, and none that is the same', async () => {
      const flow = (value: string, label: string) => ({
        'flows/Mine.flow-meta.xml': xml('Flow', `<assignments><name>Set</name><value>${value}</value></assignments><loops><name>Each</name></loops><screens><label>${label}</label></screens><status>Active</status>`),
      });
      const { details } = await compare(flow('a', 'One'), flow('b', 'Two'), 'Flow', 'Mine');
      expect(details).to.deep.equal([withoutValue('assignments', 'changed'), withoutValue('screens', 'changed')]);
    });

    it('tells the order of the entries from the order of what they hold', async () => {
      const filters = (...entries: string[]) => entries.map((entry) => `<filters>${entry}</filters>`).join('');
      const orderOf = async (source: string, target: string) => {
        const { details } = await compareFields(source, target);
        return details.map(({ otherOrderOnly, otherOrderInside }) => ({ otherOrderOnly, otherOrderInside }));
      };
      const [a, b] = ['<field>A</field><value>1</value>', '<field>B</field><value>1</value><value>2</value>'];
      const [aWithOtherTagOrder, bWithOtherValueOrder] = ['<value>1</value><field>A</field>', '<field>B</field><value>2</value><value>1</value>'];
      expect(await orderOf(filters(a, b), filters(b, a))).to.deep.equal([{ otherOrderOnly: true, otherOrderInside: undefined }]);
      expect(await orderOf(filters(a, b), filters(b, aWithOtherTagOrder)), 'the order of the tags of an entry means nothing').to.deep.equal([{ otherOrderOnly: true, otherOrderInside: undefined }]);
      expect(await orderOf(filters(a, b), filters(a, bWithOtherValueOrder))).to.deep.equal([{ otherOrderOnly: true, otherOrderInside: true }]);
      expect(await orderOf(filters(a, b), filters(bWithOtherValueOrder, a)), 'the entries moved too, not only what is inside').to.deep.equal([{ otherOrderOnly: true, otherOrderInside: undefined }]);
    });

    it('gives the status of a flow first', async () => {
      const flow = (label: string, status: string) => ({ 'flows/Mine.flow-meta.xml': xml('Flow', `<description>${label}</description><label>${label}</label><status>${status}</status>`) });
      const { details } = await compare(flow('One', 'Active'), flow('Two', 'Draft'), 'Flow', 'Mine');
      expect(details.map((detail) => detail.key)).to.deep.equal(['status', 'description', 'label']);
    });

    it('sees that entries inside a list are in another order', async () => {
      const layout = (...fields: string[]) => ({
        'layouts/Account-Main.layout-meta.xml': xml('Layout', `<layoutSections><layoutColumns>${fields.map((name) => `<layoutItems><field>${name}</field></layoutItems>`).join('')}</layoutColumns></layoutSections>`),
      });
      const compareLayouts = async (source: string[], target: string[]) => (await compare(layout(...source), layout(...target), 'Layout', 'Account-Main')).details;
      expect(await compareLayouts(['A', 'B'], ['B', 'A'])).to.deep.equal([{ ...withoutValue('layoutSections', 'changed'), otherOrderOnly: true, otherOrderInside: true }]);
      expect(await compareLayouts(['A', 'B'], ['B', 'C'])).to.deep.equal([withoutValue('layoutSections', 'changed')]);
    });
  });

  it('tells apart the files that are not XML, so that a changed setting does not hide them', async () => {
    const meta = (label: string) => xml('LightningComponentBundle', `<masterLabel>${label}</masterLabel>`);
    const result = await compare(lwc({ 'hello.js-meta.xml': meta('One') }), lwc({ 'hello.js-meta.xml': meta('Two'), 'hello.js': 'export default 2;\n' }), 'LightningComponentBundle', 'hello');
    expect(result.details.map((detail) => detail.key)).to.deep.equal(['masterLabel']);
    expect(result.contentDiffers).to.equal(true);
  });

  it('sees no difference in the order of clean rules, and still sees a changed one', async () => {
    const rules = (...names: string[]) => ({
      'cleanDataServices/Geo.cleanDataService-meta.xml': xml('CleanDataService', names.map((name) => `<cleanRules><developerName>${name}</developerName></cleanRules>`).join('')),
    });
    expect((await compare(rules('Lead', 'Contact'), rules('Contact', 'Lead'), 'CleanDataService', 'Geo')).same).to.equal(true);
    expect((await compare(rules('Lead', 'Contact'), rules('Contact', 'Account'), 'CleanDataService', 'Geo')).same, 'another rule was missed').to.equal(false);
  });

  it('sees no difference in the order of the mappings of a clean rule', async () => {
    const rule = (...mappings: string[]) => ({
      'cleanDataServices/Geo.cleanDataService-meta.xml': xml(
        'CleanDataService',
        `<cleanRules><developerName>Lead</developerName>${mappings.map((name) => `<fieldMappings><developerName>${name}</developerName></fieldMappings>`).join('')}</cleanRules>`
      ),
    });
    expect((await compare(rule('Input', 'Output'), rule('Output', 'Input'), 'CleanDataService', 'Geo')).same).to.equal(true);
    expect((await compare(rule('Input', 'Output'), rule('Output', 'Other'), 'CleanDataService', 'Geo')).same, 'another mapping was missed').to.equal(false);
  });

  describe('empty elements', () => {
    const areSameFields = async (source: string, target: string) => {
      const inBothDirections = [(await compareFields(source, target)).same, (await compareFields(target, source)).same];
      expect(inBothDirections[0], 'the answer depends on the side').to.equal(inBothDirections[1]);
      return inBothDirections[0];
    };

    it('are no difference when one side leaves them out directly under the item', async () => {
      expect(await areSameFields('<label>Tier</label><searchLayouts/>', '<label>Tier</label>')).to.equal(true);
      expect(await areSameFields('<label>Tier</label><searchLayouts></searchLayouts>', '<label>Tier</label>')).to.equal(true);
    });

    it('are a difference inside another element, where nothing tells what they mean', async () => {
      expect(await areSameFields('<lookupFilter><active>true</active><errorMessage/></lookupFilter>', '<lookupFilter><active>true</active></lookupFilter>')).to.equal(false);
      expect(await areSameFields('<lookupFilter><errorMessage/></lookupFilter>', ''), 'an element that only holds empty ones').to.equal(false);
      expect(await areSameFields('<filters><field>A</field><value/></filters><filters><field>B</field></filters>', '<filters><field>A</field></filters><filters><field>B</field></filters>')).to.equal(false);
    });

    it('tell apart who a sharing rule shares from and shares with', async () => {
      const rule = (sharedFrom: string, sharedTo: string) => `<label>Tier</label><sharedFrom>${sharedFrom}</sharedFrom><sharedTo>${sharedTo}</sharedTo>`;
      const [internal, partners] = ['<allInternalUsers/>', '<allPartnerUsers/>'];
      expect(await areSameFields(rule(internal, internal), rule(partners, internal)), 'another sharedFrom was hidden').to.equal(false);
      expect(await areSameFields(rule(internal, internal), rule(internal, partners)), 'another sharedTo was hidden').to.equal(false);
      expect(await areSameFields(rule(internal, partners), rule(internal, partners))).to.equal(true);
    });

    it('are a difference when the other side has a value', async () => {
      expect((await compareFields('<description/>', '<description>Mine</description>')).details).to.deep.equal([{ kind: 'property', key: 'description', status: 'removed', source: null, target: 'Mine' }]);
    });

    it('are a difference when they are an entry of a list, or have an attribute', async () => {
      expect(await areSameFields('<entries>A</entries><entries/>', '<entries>A</entries>')).to.equal(false);
      expect(await areSameFields('<value xsi:type="xsd:string"></value>', '')).to.equal(false);
    });

    it('are a difference when their presence alone means something', async () => {
      const meaningful = {
        'a list view shared with everybody': '<sharedTo><allInternalUsers></allInternalUsers></sharedTo>',
        'a layout with its own empty list of actions': '<quickActionList/>',
        'a layout with its own empty list of cards': '<relatedContent/>',
        'a layout with a feed view': '<feedLayout/>',
        'a layout with its own empty mini view': '<miniLayout/>',
        'a list view shared with nobody': '<sharedTo/>',
        'a sharing rule without any owner': '<sharedFrom/>',
        'an assignment rule entry that takes every record': '<ruleEntry/>',
        'an empty column of a form': '<formColumns/>',
        'an empty column of a layout': '<layoutSections><label>Main</label><layoutColumns/></layoutSections>',
        'an empty text in a flow': '<assignmentItems><value><stringValue></stringValue></value></assignmentItems>',
        'an emptied property of a page component': '<componentInstanceProperties><name>title</name><value></value></componentInstanceProperties>',
      };
      for (const [meaning, xmlText] of Object.entries(meaningful)) {
        const innerTag = xmlText.match(/<(\w+)(><\/\w+>|\/>)/)![0];
        const without = xmlText.replace(innerTag, '');
        expect(await areSameFields(`<label>Tier</label>${xmlText}`, `<label>Tier</label>${without}`), `${meaning} was hidden`).to.equal(false);
      }
    });
  });

  it('matches translations and permissions by key, whatever their order', async () => {
    const translations = (...entries: string[]) => ({
      'translations/fr.translation-meta.xml': xml('Translations', entries.map((entry) => `<customLabels><label>${entry}</label><name>${entry[0]}</name></customLabels>`).join('')),
    });
    const permissions = (...entries: [string, boolean][]) => ({
      'permissionsets/Sales.permissionset-meta.xml': xml(
        'PermissionSet',
        entries.map(([name, readable]) => `<fieldPermissions><editable>false</editable><field>${name}</field><readable>${readable}</readable></fieldPermissions>`).join('')
      ),
    });
    expect((await compare(translations('Avant', 'Bon'), translations('Bon', 'Avant'), 'Translations', 'fr')).same).to.equal(true);
    expect((await compare(translations('Avant', 'Bon'), translations('Beau', 'Avant'), 'Translations', 'fr')).same, 'a changed translation was missed').to.equal(false);
    expect((await compare(permissions(['A.x', true], ['A.y', true]), permissions(['A.y', true], ['A.x', true]), 'PermissionSet', 'Sales')).same).to.equal(true);
    expect((await compare(permissions(['A.x', true], ['A.y', true]), permissions(['A.y', false], ['A.x', true]), 'PermissionSet', 'Sales')).same, 'a changed permission was missed').to.equal(false);
  });

  it('tells a difference of API version alone from other differences', async () => {
    const apexClass = (version: string, status = 'Active', body = 'class Hello {}') => ({
      'classes/Hello.cls': body,
      'classes/Hello.cls-meta.xml': xml('ApexClass', `<apiVersion>${version}</apiVersion><status>${status}</status>`),
    });
    const compareClasses = (source: Files, target: Files) => compare(source, target, 'ApexClass', 'Hello');
    const apiVersionDetail = { kind: 'property', key: 'apiVersion', status: 'changed', source: '61.0', target: '62.0' };
    expect(await compareClasses(apexClass('61.0'), apexClass('62.0'))).to.deep.equal({ same: false, apiVersionOnly: true, details: [apiVersionDetail], detailCount: 1, differentFiles: [filesOf('classes/Hello.cls-meta.xml')], contentDiffers: false });
    expect((await compareClasses(apexClass('62.0'), apexClass('61.0'))).apiVersionOnly).to.equal(true);
    expect((await compareClasses(apexClass('61.0'), apexClass('62.0', 'Deleted'))).apiVersionOnly, 'the status differs too').to.equal(false);
    expect((await compareClasses(apexClass('61.0'), apexClass('62.0', 'Active', 'class Hello { }'))).apiVersionOnly, 'the code differs too').to.equal(false);
  });

  it('compares every file of a Lightning component, on both sides', async () => {
    const extra = lwc({ 'hello.css': 'p {}' });
    expect((await compare(lwc(), extra, 'LightningComponentBundle', 'hello')).same, 'a file only in the target was missed').to.equal(false);
    fs.rmSync(tempDir, { recursive: true });
    expect((await compare(extra, lwc(), 'LightningComponentBundle', 'hello')).same, 'a file only in the source was missed').to.equal(false);
    fs.rmSync(tempDir, { recursive: true });
    expect((await compare(lwc(), lwc({ 'hello.js': 'export default 2;\n' }), 'LightningComponentBundle', 'hello')).same, 'changed code was missed').to.equal(false);
    expect((await compare(lwc(), lwc(), 'LightningComponentBundle', 'hello')).same).to.equal(true);
  });

  it('matches names whose special characters are encoded on one side', async () => {
    const layout = (name: string) => ({ [`layouts/${name}.layout-meta.xml`]: xml('Layout', '<showEmailCheckbox>false</showEmailCheckbox>') });
    for (const [index, [encoded, plain]] of [
      ['Account-Sales %28EU%29', 'Account-Sales (EU)'],
      ['Account-Partner%27s', "Account-Partner's"],
    ].entries()) {
      expect(normalizeKey('Layout', encoded)).to.equal(normalizeKey('Layout', plain));
      const result = await compareContent(
        componentsOf(`source${index}`, layout(encoded), 'Layout', encoded),
        componentsOf(`target${index}`, layout(plain), 'Layout', plain),
        new Map()
      );
      expect(result.same, `${encoded} and ${plain} were not matched`).to.equal(true);
    }
  });

  it('leaves the children of an object out of the comparison of the object', async () => {
    const account = (sharingModel: string, fieldLabel: string) => ({
      [OBJECT_FILE]: xml('CustomObject', `<sharingModel>${sharingModel}</sharingModel>`),
      ...field(`<label>${fieldLabel}</label>`),
    });
    expect((await compare(account('Read', 'Tier'), account('Read', 'Level'), 'CustomObject', 'Account')).same).to.equal(true);
    expect((await compare(account('Read', 'Tier'), account('Private', 'Tier'), 'CustomObject', 'Account')).same, 'a changed object was missed').to.equal(false);
  });

  it('compares one label at a time when all are in the same file', async () => {
    const labels = (first: string, second: string) => ({
      [LABELS_FILE]: xml('CustomLabels', `<labels><fullName>First</fullName><value>${first}</value></labels><labels><fullName>Second</fullName><value>${second}</value></labels>`),
    });
    const [source, target] = [labels('a', 'b'), labels('a', 'c')];
    expect((await compare(source, target, 'CustomLabel', 'First')).same).to.equal(true);
    expect((await compare(source, target, 'CustomLabels', 'CustomLabels')).same).to.equal(true);
    expect((await compare(source, target, 'CustomLabel', 'Second')).details).to.deep.equal([{ kind: 'property', key: 'value', status: 'changed', source: 'b', target: 'c' }]);
  });

  it('compares field translations with their object translation, as they are never listed alone', async () => {
    const translation = (label: string) => ({
      'objectTranslations/Account-fr/Account-fr.objectTranslation-meta.xml': xml('CustomObjectTranslation', '<nameFieldLabel>Nom</nameFieldLabel>'),
      'objectTranslations/Account-fr/Tier__c.fieldTranslation-meta.xml': xml('CustomFieldTranslation', `<label>${label}</label><name>Tier__c</name>`),
    });
    const result = await compare(translation('Niveau'), translation('Rang'), 'CustomObjectTranslation', 'Account-fr');
    expect(result.same).to.equal(false);
    expect(result.details).to.deep.equal([{ kind: 'property', key: 'Tier__c.label', status: 'changed', source: 'Niveau', target: 'Rang' }]);
  });

  it('reports the status of a user access policy, which a deployment never changes', async () => {
    const policy = (status: string) => ({
      'useraccesspolicies/Sales.useraccesspolicy-meta.xml': xml('UserAccessPolicy', `<masterLabel>Sales</masterLabel><status>${status}</status>`),
    });
    const result = await compare(policy('Active'), policy('Design'), 'UserAccessPolicy', 'Sales');
    expect(result.same).to.equal(false);
    expect(result.details).to.deep.equal([{ kind: 'property', key: 'status', status: 'changed', source: 'Active', target: 'Design' }]);
  });

  it('never shows the value of a secret, and still says that it changed', async () => {
    const credential = (password: string) => ({
      'namedCredentials/Erp.namedCredential-meta.xml': xml('NamedCredential', `<label>Erp</label><password>${password}</password>`),
    });
    const result = await compare(credential('hunter-one'), credential('hunter-two'), 'NamedCredential', 'Erp');
    expect(result.same).to.equal(false);
    expect(result.details).to.deep.equal([{ kind: 'property', key: 'password', status: 'changed', source: '***', target: '***' }]);
  });

  it('cuts long texts, and keeps at most 20 details', async () => {
    const long = await compareFields(`<description>${'a'.repeat(200)}</description>`, `<description>${'b'.repeat(201)}</description>`);
    expect(long.details[0].source, 'a text of 200 characters is shown whole').to.equal('a'.repeat(200));
    expect(long.details[0].target).to.equal(`${'b'.repeat(200)}...`);
    const many = await compareFields(Array.from({ length: 25 }, (_, index) => `<tag${index}>x</tag${index}>`).join(''), '');
    expect(many.details).to.have.length(20);
  });

  for (const preset of ['decomposePermissionSetBeta', 'decomposePermissionSetBeta2']) {
    it(`compares every file of a permission set split by ${preset}`, async () => {
      const projectDir = path.join(tempDir, 'project');
      fs.mkdirSync(path.join(projectDir, 'force-app'), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, 'sfdx-project.json'),
        JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceBehaviorOptions: [preset] })
      );
      const registry = new RegistryAccess(undefined, projectDir);
      const classAccess = (name: string, enabled: boolean) => `<classAccesses><apexClass>${name}</apexClass><enabled>${enabled}</enabled></classAccesses>`;
      const permissionSet = (classAccesses: string) => ({
        'permissionsets/Sales/Sales.permissionset-meta.xml': xml('PermissionSet', '<label>Sales</label>'),
        'permissionsets/Sales/Sales.classAccess-meta.xml': xml('PermissionSet', classAccesses),
        'permissionsets/Sales/Sales.userPermission-meta.xml': xml('PermissionSet', '<userPermissions><enabled>true</enabled><name>ApiEnabled</name></userPermissions>'),
      });
      const compareAccesses = (source: string, target: string) =>
        compareContent(
          componentsOf('source', permissionSet(source), 'PermissionSet', 'Sales', registry),
          componentsOf('target', permissionSet(target), 'PermissionSet', 'Sales', registry),
          new Map()
        );
      expect((await compareAccesses(classAccess('Hello', true), classAccess('Hello', true))).same).to.equal(true);
      expect((await compareAccesses(classAccess('Hello', true), classAccess('Hello', false))).same, 'a changed class access was missed').to.equal(false);
      const sameNameAsPermissionSet = classAccess('Sales', true);
      expect(
        (await compareAccesses(sameNameAsPermissionSet + classAccess('Hello', true), sameNameAsPermissionSet + classAccess('Hello', false))).same,
        'a changed class access was missed next to a class named like the permission set'
      ).to.equal(false);
    });
  }

  it('reads a file again neither for each label nor for each comparison', async () => {
    const names = ['First', 'Second', 'Third'];
    const labels = { [LABELS_FILE]: xml('CustomLabels', names.map((name) => `<labels><fullName>${name}</fullName><value>x</value></labels>`).join('')) };
    const parsedFiles = new Map();
    const source = componentsOf('source', labels, 'CustomLabels', 'CustomLabels');
    const target = componentsOf('target', labels, 'CustomLabels', 'CustomLabels');
    const readFiles: string[] = [];
    const originalReadFile = fsUtils.readFile;
    fsUtils.readFile = ((file: string, ...options: any[]) => {
      readFiles.push(file);
      return (originalReadFile as any)(file, ...options);
    }) as any;
    try {
      await compareContent(source, target, parsedFiles);
      const readsOfParent = readFiles.length;
      expect(readsOfParent, 'each file is read once to be checked and once to be parsed').to.equal(4);
      await Promise.all(source[0].getChildren().map((label, index) => compareContent([label], [target[0].getChildren()[index]], parsedFiles)));
      expect(readFiles.length, 'a file was read again for a label').to.equal(readsOfParent);
    } finally {
      fsUtils.readFile = originalReadFile;
    }
  });

  it('shows where two long texts differ', async () => {
    const start = 'a'.repeat(500);
    const { details } = await compareFields(`<description>${start}X${'b'.repeat(300)}</description>`, `<description>${start}Y</description>`);
    expect(details[0].source).to.match(/^\.\.\.a+Xb+\.\.\.$/);
    expect(details[0].source).to.have.length(206);
    expect(details[0].target, 'the end of the text is not cut').to.match(/^\.\.\.a+Y$/);
  });

  it('fails with the path of a file it can not parse, even when both sides hold the same broken file', async () => {
    for (const broken of [xml('CustomField', '<label>Tier').replace('</CustomField>', ''), '']) {
      const error = await compare({ [FIELD_FILE]: broken }, { [FIELD_FILE]: broken }, 'CustomField', 'Account.Tier__c').then(
        () => null,
        (thrown: Error) => thrown
      );
      expect(error?.message, 'a broken file was compared as if it could be read').to.contain(path.join(tempDir, 'source', FIELD_FILE));
    }
  });
});
