import { MetadataConverter, MetadataResolver, RegistryAccess } from '@salesforce/source-deploy-retrieve';
import { expect } from 'chai';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { promisify } from 'util';
import { compareOrgs } from '../../../src/common/orgCompare/compareCommand.js';
import { createOrgReader } from '../../../src/common/orgCompare/compareItems.js';
import { runOrgCompare, type ConnectedOrg, type OrgCompareDependencies } from '../../../src/common/orgCompare/runOrgCompare.js';
import type { CompareItem, CompareResult } from '../../../src/common/orgCompare/types.js';
import { parsePackageXmlFile } from '../../../src/common/utils/xmlUtils.js';

type Files = Record<string, string>;

interface FakeOrg {
  // Names by type, as Salesforce lists them
  listed: Record<string, string[]>;
  // In the format of the Metadata API
  files: Files;
  permissions?: Record<string, Record<string, unknown>>;
  listingErrors?: Record<string, string>;
  // Names that come from a managed package
  managed?: string[];
  // Besides DESCRIBED_TYPES
  describedTypes?: string[];
}

const TEMP_VARIABLES = ['TMPDIR', 'TMP', 'TEMP'];
const DESCRIBED_TYPES = ['CustomLabels', 'PermissionSet', 'Profile', 'ApexClass', 'Document', 'Workflow'];
const xml = (root: string, body = '') => `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="http://soap.sforce.com/2006/04/metadata">${body}</${root}>\n`;
const label = (name: string, value: string) => `<labels><fullName>${name}</fullName><language>en_US</language><protected>false</protected><shortDescription>${name}</shortDescription><value>${value}</value></labels>`;
const statusesOf = (result: CompareResult) => Object.fromEntries(result.items.map((item) => [`${item.type}:${item.name}`, item.status]));

function labelsOrg(labels: Record<string, string>): FakeOrg {
  const body = Object.entries(labels).map(([name, value]) => label(name, value)).join('');
  return { listed: { CustomLabels: ['CustomLabels'], CustomLabel: Object.keys(labels) }, files: { 'labels/CustomLabels.labels': xml('CustomLabels', body) } };
}

function classOrg(classes: Record<string, string>, permissions: FakeOrg['permissions'] = {}): FakeOrg {
  const files = Object.entries(classes).flatMap(([name, code]) => [
    [`classes/${name}.cls`, code],
    [`classes/${name}.cls-meta.xml`, xml('ApexClass', '<apiVersion>66.0</apiVersion>')],
  ]);
  const profiles = Object.keys(permissions).map((key) => key.split(':'));
  const namesOf = (type: string) => profiles.filter(([profileType]) => profileType === type).map(([, name]) => name);
  return { listed: { ApexClass: Object.keys(classes), Profile: namesOf('Profile'), PermissionSet: namesOf('PermissionSet') }, files: Object.fromEntries(files), permissions };
}

function documentsOrg(documents: Record<string, string>): FakeOrg {
  const files = Object.entries(documents).flatMap(([name, content]) => [
    [`documents/${name}`, content],
    [`documents/${name}-meta.xml`, xml('Document', `<name>${path.basename(name)}</name>`)],
  ]);
  return { listed: { DocumentFolder: ['Docs'], Document: Object.keys(documents) }, files: { 'documents/Docs-meta.xml': xml('DocumentFolder', '<name>Docs</name>'), ...Object.fromEntries(files) } };
}

describe('org compare run with the files of real retrieves', () => {
  const previousDir = process.cwd();
  const previousTemp = TEMP_VARIABLES.map((name) => process.env[name]);
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'org-compare-files-')));
    fs.mkdirSync(path.join(tempDir, 'tmp'));
    TEMP_VARIABLES.forEach((name) => (process.env[name] = path.join(tempDir, 'tmp')));
    openProject({});
  });

  afterEach(() => {
    process.chdir(previousDir);
    TEMP_VARIABLES.forEach((name, index) => {
      if (previousTemp[index] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previousTemp[index];
      }
    });
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeFiles(root: string, files: Files): void {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
  }

  /** The current folder becomes a project with these options. Each call opens another one */
  function openProject(options: Record<string, unknown>, files: Files = {}): void {
    const root = fs.mkdtempSync(path.join(tempDir, 'project-'));
    const project = { packageDirectories: [{ path: 'force-app', default: true }], ...options };
    fs.mkdirSync(path.join(root, 'force-app'));
    writeFiles(root, { 'sfdx-project.json': JSON.stringify(project) });
    writeFiles(path.join(root, 'force-app', 'main', 'default'), files);
    process.chdir(root);
  }

  /** Converts the files of the org with the options of the temporary project, as the Salesforce CLI does */
  async function retrieve(org: FakeOrg, projectDir: string): Promise<any> {
    const asked: Record<string, string[]> = await parsePackageXmlFile(path.join(projectDir, '..', 'retrieve-package.xml'));
    const mdDir = fs.mkdtempSync(path.join(tempDir, 'mdapi-'));
    writeFiles(mdDir, org.files);
    const registry = new RegistryAccess(undefined, projectDir);
    const components = new MetadataResolver(registry).getComponentsFromPath(mdDir);
    if (components.length > 0) {
      await new MetadataConverter(registry).convert(components, 'source', { type: 'merge', mergeWith: [], defaultDirectory: path.join(projectDir, 'force-app') });
    }
    const withoutExtension = (type: string, name: string) => (type === 'Document' ? name.replace(/\.[^/]*$/, '') : name);
    const messages = Object.entries(asked).flatMap(([type, names]) => {
      const existing = (org.listed[type] ?? []).map((name) => withoutExtension(type, name));
      return names.filter((name) => !existing.includes(withoutExtension(type, name))).map((name) => ({ problem: `Entity of type '${type}' named '${name}' cannot be found` }));
    });
    return { status: 0, result: { files: [], messages } };
  }

  function dependenciesFor(orgs: Record<string, FakeOrg>): Partial<OrgCompareDependencies> {
    const orgOf = new Map<unknown, FakeOrg>();
    return {
      connect: async (alias): Promise<ConnectedOrg> => {
        const read = async (type: string, names: string[]) =>
          names.map((name) => {
            const found = orgs[alias].permissions?.[`${type}:${decodeURIComponent(name)}`];
            return found ? { fullName: name, ...found } : {};
          });
        const connection: any = { setApiVersion: () => {}, metadata: { read } };
        orgOf.set(connection, orgs[alias]);
        return { username: alias, orgId: alias, namespace: null, maxApiVersion: '66.0', connection };
      },
      createLister: (connection) => {
        const org = orgOf.get(connection) as FakeOrg;
        return {
          describe: async () => [...DESCRIBED_TYPES, ...(org.describedTypes ?? [])],
          list: async ([{ type, folder }]) => {
            if (org.listingErrors?.[type]) {
              throw new Error(org.listingErrors[type]);
            }
            return (org.listed[type] ?? []).filter((name) => !folder || name.startsWith(`${folder}/`)).map((fullName) => ({ fullName, ...(org.managed?.includes(fullName) ? { namespacePrefix: 'other' } : {}) }));
          },
          standardValueSets: async () => [],
        };
      },
      createReader: (options) => createOrgReader({ ...options, runners: { retrieve: (_command, projectDir) => retrieve(orgs[options.label], projectDir) } }),
    };
  }

  /** Goes through the command, where the picks are read */
  async function compare(orgs: { dev1?: FakeOrg; uat: FakeOrg }, metadata: string[]): Promise<CompareResult> {
    const options = { sourceOrg: orgs.dev1 && 'dev1', targetOrg: 'uat', metadata, includeManaged: false, includeSame: true, skipReport: true, canPrompt: false };
    const commandThis: any = { ux: { log: () => {} } };
    const neverAsked: any = () => Promise.reject(new Error('a question was asked'));
    return (await compareOrgs(options, commandThis, {
      compare: (runOptions) => runOrgCompare({ ...runOptions, dependencies: dependenciesFor(orgs as Record<string, FakeOrg>) }),
      ask: neverAsked,
      askOrg: neverAsked,
    })) as CompareResult;
  }

  const find = (result: CompareResult, name: string) => result.items.find((item) => item.name === name) as CompareItem;

  describe('projects that split files', () => {
    const SPLIT_LABELS = ['decomposeCustomLabelsBeta', 'decomposeCustomLabelsBeta2'];
    const dev1 = labelsOrg({ One: 'One', Two: 'Two' });
    const uat = labelsOrg({ One: 'One', Two: 'Deux', Extra: 'Extra' });
    const permissionSet = (editable: boolean): FakeOrg['permissions'] => ({
      'PermissionSet:Sales': { label: 'Sales', fieldPermissions: [{ field: 'Account.Rating', readable: 'true', editable: String(editable) }], objectPermissions: [{ object: 'Account', allowRead: 'true' }] },
    });

    for (const option of SPLIT_LABELS) {
      for (const pick of ['CustomLabels', 'CustomLabel', '*']) {
        it(`compares the labels of two orgs one by one, whatever the project of the current folder (${option}, ${pick})`, async () => {
          openProject({ sourceBehaviorOptions: [option] });
          const result = await compare({ dev1, uat }, [pick]);
          expect(statusesOf(result)).to.deep.equal({ 'CustomLabel:One': 'same', 'CustomLabel:Two': 'changed', 'CustomLabel:Extra': 'removed' });
        });
      }
    }

    it('compares two orgs from a project with an option that does not exist', async () => {
      openProject({ sourceBehaviorOptions: ['someOptionOfTheFuture'] });
      expect(statusesOf(await compare({ dev1, uat }, ['CustomLabel']))['CustomLabel:Two']).to.equal('changed');
    });

    it('loads its code without reading the project of the current folder', async () => {
      openProject({ sourceBehaviorOptions: ['someOptionOfTheFuture'] });
      const command = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../src/common/orgCompare/compareCommand.ts');
      const load = `import(${JSON.stringify(pathToFileURL(command).href)}).then(() => console.log('loaded'))`;
      // The other tests start in the folder of this repository: only a new process loads the code from the project
      const { stdout } = await promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx/esm'), '-e', load]);
      expect(stdout).to.contain('loaded');
    });

    for (const pick of ['CustomLabels', 'CustomLabel', 'CustomLabel:Two']) {
      it(`compares a project with one file per label (${pick})`, async () => {
        const labelFile = (name: string, value: string) => ({ [`labels/${name}.label-meta.xml`]: label(name, value).replace('<labels>', xml('CustomLabel').split('</')[0]).replace('</labels>', '</CustomLabel>') });
        openProject({ sourceBehaviorOptions: ['decomposeCustomLabelsBeta2'] }, { ...labelFile('One', 'One'), ...labelFile('Two', 'Two') });
        const expected = { 'CustomLabel:One': 'same', 'CustomLabel:Two': 'changed', 'CustomLabel:Extra': 'removed' };
        const result = await compare({ uat }, [pick]);
        expect(statusesOf(result)).to.deep.equal(pick === 'CustomLabel:Two' ? { 'CustomLabel:Two': 'changed' } : expected);
        expect(find(result, 'Two').details[0]).to.include({ key: 'value', source: 'Two', target: 'Deux' });
      });
    }

    it('does not take the labels of a file that is not split yet for missing ones', async () => {
      openProject({ sourceBehaviorOptions: ['decomposeCustomLabelsBeta2'] }, { 'labels/CustomLabels.labels-meta.xml': dev1.files['labels/CustomLabels.labels'] });
      const result = await compare({ uat }, ['CustomLabel']);
      expect(statusesOf(result)).to.deep.equal({ 'CustomLabel:*': 'notCompared' });
      expect(result.items[0].reason).to.contain('CustomLabels.labels-meta.xml');
    });

    it('compares a project with one folder per list of labels', async () => {
      const files = { 'labels/CustomLabels/CustomLabels.labels-meta.xml': xml('CustomLabels'), 'labels/CustomLabels/Two.label-meta.xml': xml('CustomLabel', '<fullName>Two</fullName><value>Two</value>') };
      openProject({ sourceBehaviorOptions: ['decomposeCustomLabelsBeta'] }, files);
      expect(statusesOf(await compare({ uat }, ['CustomLabels']))).to.deep.equal({ 'CustomLabels:CustomLabels': 'changed' });
    });

    for (const option of ['decomposePermissionSetBeta', 'decomposePermissionSetBeta2']) {
      it(`compares the permission sets of two orgs from a project that splits them (${option})`, async () => {
        openProject({ sourceBehaviorOptions: [option] });
        const result = await compare({ dev1: classOrg({}, permissionSet(true)), uat: classOrg({}, permissionSet(false)) }, ['PermissionSet']);
        expect(find(result, 'Sales').details).to.have.lengthOf(1);
        expect(find(result, 'Sales').details[0]).to.include({ kind: 'fieldPermissions', key: 'Account.Rating', source: 'read, edit', target: 'read' });
      });

      it(`compares the permission sets of a project that splits them (${option})`, async () => {
        const wholeFile = xml(
          'PermissionSet',
          '<label>Sales</label><fieldPermissions><editable>true</editable><field>Account.Rating</field><readable>true</readable></fieldPermissions><objectPermissions><allowRead>true</allowRead><object>Account</object></objectPermissions>'
        );
        openProject({ sourceBehaviorOptions: [option] });
        const mdDir = path.join(tempDir, 'split');
        writeFiles(mdDir, { 'permissionsets/Sales.permissionset': wholeFile });
        const registry = new RegistryAccess(undefined, process.cwd());
        await new MetadataConverter(registry).convert(new MetadataResolver(registry).getComponentsFromPath(mdDir), 'source', { type: 'merge', mergeWith: [], defaultDirectory: path.resolve('force-app') });
        const result = await compare({ uat: classOrg({}, permissionSet(false)) }, ['PermissionSet']);
        expect(find(result, 'Sales').details).to.have.lengthOf(1);
        expect(find(result, 'Sales').details[0]).to.include({ kind: 'fieldPermissions', key: 'Account.Rating', source: 'read, edit', target: 'read' });
      });
    }
  });

  describe('names that differ only in case', () => {
    const access = (className: string) => ({ 'Profile:Sales': { custom: 'true', classAccesses: [{ apexClass: className, enabled: 'true' }] }, 'Profile:Other': { custom: 'true' } });
    const dev1 = classOrg({ LcCase: 'public class LcCase { }' }, access('LcCase'));
    const uat = classOrg({ LCCASE: 'public class LCCASE { }' }, access('LCCASE'));

    for (const pick of ['ApexClass', 'ApexClass:LcCase', 'ApexClass:LCCASE', 'ApexClass:Lc*']) {
      it(`gives one changed item, named as in the source (${pick})`, async () => {
        const result = await compare({ dev1, uat }, [pick]);
        expect(statusesOf(result)).to.deep.equal({ 'ApexClass:LcCase': 'changed' });
        const [item] = result.items;
        expect(item.details).to.deep.equal([{ kind: 'name', key: 'fullName', status: 'changed', source: 'LcCase', target: 'LCCASE', sourceText: 'LcCase', targetText: 'LCCASE', description: item.details[0].description }]);
        expect(item.description).to.equal('The name is written LcCase in dev1, LCCASE in uat, and the content differs');
        expect(path.basename(item.sourceFile as string)).to.equal('LcCase.cls');
        expect(path.basename(item.targetFile as string)).to.equal('LCCASE.cls');
        expect(result.allPicksCompared, 'the pick follows the item, whatever its spelling').to.equal(true);
      });
    }

    it('says only that the name differs when the content is the same', async () => {
      const { files } = dev1;
      const sameCode = { ...uat, files: { 'classes/LCCASE.cls': files['classes/LcCase.cls'], 'classes/LCCASE.cls-meta.xml': files['classes/LcCase.cls-meta.xml'] } };
      const [item] = (await compare({ dev1, uat: sameCode }, ['ApexClass'])).items;
      expect(item.description).to.equal('The name is written LcCase in dev1, LCCASE in uat');
    });

    it('counts the name among the differences, and lists 20 of them at most', async () => {
      const orgWith = (name: string, count: number, value: string): FakeOrg => {
        const settings = Array.from({ length: count }, (_value, index) => `<setting${index}>${value}</setting${index}>`).join('');
        return { ...classOrg({ [name]: 'public class LcCase { }' }), files: { [`classes/${name}.cls`]: 'public class LcCase { }', [`classes/${name}.cls-meta.xml`]: xml('ApexClass', settings) } };
      };
      for (const [settingCount, listedCount] of [[2, 3], [19, 20], [20, 20], [25, 20]]) {
        const [item] = (await compare({ dev1: orgWith('LcCase', settingCount, 'a'), uat: orgWith('LCCASE', settingCount, 'b') }, ['ApexClass'])).items;
        expect([item.details[0].kind, item.details.length, item.detailCount], `${settingCount} settings differ`).to.deep.equal(['name', listedCount, settingCount + 1]);
      }
    });

    it('sees no difference in a profile that gives access to the item in both orgs', async () => {
      const result = await compare({ dev1, uat }, ['ApexClass', 'Profile']);
      expect(statusesOf(result)).to.deep.equal({ 'ApexClass:LcCase': 'changed', 'Profile:Other': 'same', 'Profile:Sales': 'same' });
      expect(find(result, 'LcCase').accessChanges).to.equal(undefined);
      expect(statusesOf(await compare({ dev1, uat }, ['Profile']))).to.deep.equal({ 'Profile:Other': 'same', 'Profile:Sales': 'same' });
    });

    it('tells on the profile that only the target gives access to the item', async () => {
      const withoutAccess = classOrg({ LcCase: 'public class LcCase { }' }, { 'Profile:Sales': { custom: 'true' } });
      const result = await compare({ dev1: withoutAccess, uat }, ['ApexClass:LcCase', 'Profile:Sales']);
      expect(find(result, 'LcCase').accessChanges).to.equal(undefined);
      expect(find(result, 'Sales').details.map(({ key, status }) => `${key} ${status}`)).to.deep.equal(['LCCASE removed']);
    });

    describe('picked with the spelling of the target', () => {
      const objectOrg = (name: string, fields: string[], permissions: FakeOrg['permissions'] = {}): FakeOrg => ({
        ...classOrg({}, permissions),
        describedTypes: ['CustomObject'],
        listed: { CustomObject: [name], CustomField: fields.map((field) => `${name}.${field}`), Profile: ['Sales'] },
        files: { [`objects/${name}.object`]: xml('CustomObject', `<label>Lc</label>${fields.map((field) => `<fields><fullName>${field}</fullName><label>${field}</label></fields>`).join('')}`) },
      });
      const noAccess = { 'Profile:Sales': { custom: 'true' } };
      const shownIn = (result: CompareResult) => ({ details: find(result, 'Sales').details.map(({ key, status }) => `${key} ${status}`), unlisted: find(result, 'Sales').unlistedEntries });

      it('shows the access that only the source gives to a class', async () => {
        const target = classOrg({ LCCASE: 'public class LCCASE { }' }, noAccess);
        const result = await compare({ dev1, uat: target }, ['ApexClass:LCCASE', 'Profile:Sales']);
        expect(shownIn(result)).to.deep.equal({ details: ['LcCase added'], unlisted: 0 });
      });

      for (const pick of ['CustomObject:LCT__c', 'CustomField:LCT__c.A__c']) {
        it(`shows the access that only the source gives to a field (${pick})`, async () => {
          const access = { 'Profile:Sales': { custom: 'true', fieldPermissions: [{ field: 'LcT__c.A__c', readable: 'true', editable: 'true' }] } };
          const result = await compare({ dev1: objectOrg('LcT__c', ['A__c'], access), uat: objectOrg('LCT__c', ['A__c'], noAccess) }, [pick, 'Profile:Sales']);
          expect(shownIn(result)).to.deep.equal({ details: ['LcT__c.A__c added'], unlisted: 0 });
        });
      }

      it('follows an item that could not be compared', async () => {
        const unread = { ...classOrg({ LCCASE: '' }, noAccess), files: {} };
        const result = await compare({ dev1, uat: unread }, ['ApexClass:LCCASE', 'Profile:Sales']);
        expect(find(result, 'LcCase')).to.include({ status: 'notCompared', targetName: 'LCCASE' });
        expect(shownIn(result)).to.deep.equal({ details: ['LcCase added'], unlisted: 0 });
      });

      it('brings the fields of the object that only the other side has', async () => {
        const result = await compare({ dev1: objectOrg('LcT__c', ['A__c']), uat: objectOrg('LCT__c', ['A__c', 'B__c']) }, ['CustomObject:LcT__c']);
        expect(statusesOf(result)).to.deep.equal({ 'CustomObject:LcT__c': 'changed', 'CustomField:LcT__c.A__c': 'changed', 'CustomField:LCT__c.B__c': 'removed' });
      });
    });

    it('sees no difference in a layout that two profiles assign', async () => {
      const layoutOrg = (name: string): FakeOrg => ({
        ...classOrg({}, { 'Profile:Sales': { custom: 'true', layoutAssignments: [{ layout: name }] } }),
        describedTypes: ['Layout'],
        listed: { Layout: [name], Profile: ['Sales'] },
        files: { [`layouts/${name}.layout`]: xml('Layout', '<showEmailCheckbox>false</showEmailCheckbox>') },
      });
      const result = await compare({ dev1: layoutOrg('Account-Sales Layout'), uat: layoutOrg('Account-SALES Layout') }, ['Layout', 'Profile']);
      expect(statusesOf(result)).to.deep.equal({ 'Layout:Account-Sales Layout': 'changed', 'Profile:Sales': 'same' });
    });

    it('does not change the extension of a file when the name is a part of it', async () => {
      const classFiles = (name: string) => ({ ...classOrg({ [name]: 'same code' }) });
      const [item] = (await compare({ dev1: classFiles('C'), uat: classFiles('c') }, ['ApexClass'])).items;
      expect(item).to.include({ name: 'C', targetName: 'c', nameCaseOnly: true });
    });

    it('matches the controller of a renamed Aura component', async () => {
      const aura = (name: string): FakeOrg => ({
        describedTypes: ['AuraDefinitionBundle'],
        listed: { AuraDefinitionBundle: [name] },
        files: { [`aura/${name}/${name}.cmp`]: '<aura:component/>', [`aura/${name}/${name}Controller.js`]: '({})', [`aura/${name}/${name}.cmp-meta.xml`]: xml('AuraDefinitionBundle', '<description>x</description>') },
      });
      expect((await compare({ dev1: aura('LcAura'), uat: aura('LCAURA') }, ['AuraDefinitionBundle'])).items[0].nameCaseOnly).to.equal(true);
    });

    it('pairs profiles too', async () => {
      const profile = (name: string) => classOrg({}, { [`Profile:${name}`]: { custom: 'true' } });
      const result = await compare({ dev1: profile('Sales Team'), uat: profile('Sales team') }, ['Profile:Sales Team']);
      expect(result.items.map(({ name, status, description }) => [name, status, description])).to.deep.equal([['Sales Team', 'changed', 'The name is written Sales Team in dev1, Sales team in uat']]);
    });

    it('compares a class of the project with the one that a deployment would replace', async () => {
      openProject({}, dev1.files);
      expect(statusesOf(await compare({ uat }, ['ApexClass']))).to.deep.equal({ 'ApexClass:LcCase': 'changed' });
    });

    it('leaves the names apart when a side has several of them', async () => {
      const several = classOrg({ LCCASE: 'one', lccase: 'two' });
      const listedOnly = { ...several, files: {} };
      const statuses = statusesOf(await compare({ dev1, uat: listedOnly }, ['ApexClass']));
      expect(statuses['ApexClass:LcCase'], 'nothing tells which one is the same class').to.equal('added');
      expect(Object.keys(statuses)).to.have.lengthOf(3);
    });
  });

  describe('documents', () => {
    const dev1 = documentsOrg({ 'Docs/Terms.txt': 'one', 'Docs/Price.pdf': 'same', 'Docs/Mine.txt': 'mine' });
    const uat = documentsOrg({ 'Docs/Terms.txt': 'two', 'Docs/Price.pdf': 'same' });
    const expected = { 'Document:Docs/Terms': 'changed', 'Document:Docs/Price': 'same', 'Document:Docs/Mine': 'added' };
    const inProject = (files: Files) => Object.fromEntries(Object.entries(files).map(([file, content]) => [file.replace(/\.[^.]+-meta\.xml$/, '.document-meta.xml').replace(/Docs-meta\.xml$/, 'Docs.documentFolder-meta.xml'), content]));

    it('compares the documents of two orgs', async () => {
      const result = await compare({ dev1, uat }, ['Document']);
      expect(statusesOf(result)).to.deep.equal(expected);
      expect(path.basename(find(result, 'Docs/Terms').sourceFile as string)).to.equal('Terms.txt');
    });

    it('compares the documents of a project, in one row each', async () => {
      openProject({}, inProject(dev1.files));
      expect(statusesOf(await compare({ uat }, ['Document']))).to.deep.equal(expected);
    });

    for (const pick of ['Document:Docs/Terms.txt', 'Document:Docs/Terms', 'Document:Docs/Ter*']) {
      it(`finds a document with or without its extension (${pick})`, async () => {
        const result = await compare({ dev1, uat }, [pick]);
        expect(statusesOf(result)).to.deep.equal({ 'Document:Docs/Terms': 'changed' });
        expect(result.warnings).to.deep.equal([]);
      });
    }

    it('does not compare two documents that only their extension tells apart', async () => {
      const both = documentsOrg({ 'Docs/Terms.txt': 'one', 'Docs/Terms.pdf': 'other' });
      const result = await compare({ dev1: both, uat }, ['Document:Docs/Terms']);
      expect(statusesOf(result)).to.deep.equal({ 'Document:Docs/Terms': 'notCompared' });
      expect(result.items[0].reason).to.contain('dev1').and.to.contain('Terms.txt').and.to.contain('Terms.pdf').and.not.to.contain('uat');
      openProject({}, { ...inProject(uat.files), 'documents/Docs/Terms.pdf': 'other' });
      expect(statusesOf(await compare({ uat }, ['Document:Docs/Terms'])), 'the project has the two documents').to.deep.equal({ 'Document:Docs/Terms': 'notCompared' });
    });
  });

  describe('types that no side supports', () => {
    const REFUSED = 'INVALID_TYPE: Cannot use: WorkflowFlowAction in this organization';
    const withWorkflow = (listingErrors: FakeOrg['listingErrors']): FakeOrg => ({
      listed: { ApexClass: ['Hello'] },
      files: classOrg({ Hello: 'public class Hello { }' }).files,
      listingErrors,
    });

    it('gives one warning, no row, and still compares everything that was picked', async () => {
      const org = withWorkflow({ WorkflowFlowAction: REFUSED });
      const result = await compare({ dev1: org, uat: org }, ['ApexClass', 'Workflow', 'Bot:Helper']);
      expect(statusesOf(result)).to.deep.equal({ 'ApexClass:Hello': 'same' });
      expect(result.warnings.slice(1)).to.deep.equal(['Metadata types left out because they are not available: Bot, BotVersion, WorkflowFlowAction']);
      expect(result.allPicksCompared).to.equal(true);
    });

    it('gives the same warning for a type whose folders both orgs refuse to list', async () => {
      const org = (listingErrors: FakeOrg['listingErrors']): FakeOrg => ({ ...withWorkflow(listingErrors), describedTypes: ['Report', 'EmailTemplate'] });
      const refused = org({ ReportFolder: 'INVALID_TYPE: Cannot use: ReportFolder in this organization', EmailFolder: 'INVALID_TYPE: Cannot use: EmailFolder in this organization' });
      const result = await compare({ dev1: refused, uat: refused }, ['Report', 'EmailTemplate']);
      expect(statusesOf(result), 'email templates also have folders of another type, which could hold some').to.deep.equal({ 'EmailTemplate:*': 'notCompared' });
      expect(result.warnings).to.deep.equal(['Metadata types left out because they are not available: Report']);
      const failing = org({ ReportFolder: 'Service unavailable' });
      expect(statusesOf(await compare({ dev1: failing, uat: failing }, ['Report']))).to.deep.equal({ 'Report:*': 'notCompared' });
    });

    it('counts the types when there are more than five', async () => {
      const org = withWorkflow({});
      const result = await compare({ dev1: org, uat: org }, ['ApexClass', 'Bot', 'Flow', 'Layout', 'Report', 'Role']);
      expect(result.warnings.slice(1)).to.deep.equal(['Metadata types left out because they are not available: 6']);
    });

    it('still reports a type that one side refuses', async () => {
      const result = await compare({ dev1: withWorkflow({}), uat: withWorkflow({ WorkflowFlowAction: REFUSED }) }, ['Workflow']);
      expect(statusesOf(result)).to.deep.equal({ 'WorkflowFlowAction:*': 'notCompared' });
      expect(result.allPicksCompared).to.equal(false);
    });

    it('still reports a type that both sides failed to list for another reason', async () => {
      const org = withWorkflow({ WorkflowFlowAction: 'Service unavailable' });
      expect(statusesOf(await compare({ dev1: org, uat: org }, ['Workflow']))).to.deep.equal({ 'WorkflowFlowAction:*': 'notCompared' });
    });
  });

  describe('items inside another item', () => {
    const REFUSED = 'INVALID_TYPE: Cannot use: WorkflowFlowAction in this organization';
    const flowAction = (label: string) => `<flowActions><fullName>Run</fullName><flow>Mine</flow><label>${label}</label></flowActions>`;
    const alert = (name: string, description: string) => `<alerts><fullName>${name}</fullName><description>${description}</description><protected>false</protected></alerts>`;
    const workflowOrg = (body: string, alerts: string[] = [], fields: Partial<FakeOrg> = {}): FakeOrg => ({
      listed: { Workflow: ['Account'], WorkflowAlert: alerts.map((name) => `Account.${name}`) },
      files: { 'workflows/Account.workflow': xml('Workflow', body) },
      ...fields,
    });

    it('does not take a workflow for the same when its flow actions differ and both orgs refuse to list them', async () => {
      const refused = { listingErrors: { WorkflowFlowAction: REFUSED } };
      const result = await compare({ dev1: workflowOrg(flowAction('One'), [], refused), uat: workflowOrg(flowAction('Two'), [], refused) }, ['Workflow']);
      expect(statusesOf(result)).to.deep.equal({ 'Workflow:Account': 'notCompared' });
      expect(result.items[0].reason).to.equal('the items inside this one were not compared: WorkflowFlowAction:Account.Run');
      expect(result.allPicksCompared).to.equal(false);
    });

    it('takes a workflow for the same when the flow actions that both orgs refuse to list are equal', async () => {
      const org = workflowOrg(flowAction('One'), [], { listingErrors: { WorkflowFlowAction: REFUSED } });
      const result = await compare({ dev1: org, uat: org }, ['Workflow']);
      expect(statusesOf(result)).to.deep.equal({ 'Workflow:Account': 'same' });
      expect(result.allPicksCompared).to.equal(true);
    });

    it('names the different items that the listings left out, and only them', async () => {
      const source = workflowOrg(alert('Changed', 'one') + alert('Equal', 'x') + alert('Mine', 'x'));
      const target = workflowOrg(alert('Changed', 'two') + alert('Equal', 'x') + alert('Theirs', 'x'));
      const [item] = (await compare({ dev1: source, uat: target }, ['Workflow'])).items;
      expect(item.status).to.equal('notCompared');
      expect(item.reason).to.equal('the items inside this one were not compared: WorkflowAlert:Account.Changed, WorkflowAlert:Account.Mine, WorkflowAlert:Account.Theirs');
    });

    it('does not hide them behind a difference of the item itself', async () => {
      const object = (label: string, setHelp: string): FakeOrg => ({
        describedTypes: ['CustomObject'],
        listed: { CustomObject: ['Lc__c'] },
        files: { 'objects/Lc__c.object': xml('CustomObject', `<label>${label}</label><fieldSets><fullName>Set</fullName><description>${setHelp}</description><label>Set</label></fieldSets>`) },
      });
      const result = await compare({ dev1: object('One', 'a'), uat: object('Two', 'b') }, ['CustomObject']);
      const [item] = result.items;
      expect(item.status).to.equal('changed');
      expect(item.details.map((detail) => detail.key)).to.deep.equal(['label']);
      expect(item.childrenNotCompared).to.deep.equal(['FieldSet:Lc__c.Set']);
      expect(item.description).to.equal('Label: One in dev1, Two in uat. These items inside it were not compared: FieldSet:Lc__c.Set');
      expect(result.allPicksCompared, 'the field set was not compared').to.equal(false);
    });

    it('does not say that only the case of the name differs when an item inside was not compared', async () => {
      const refused = { listingErrors: { WorkflowFlowAction: REFUSED } };
      const lowerCase = { ...workflowOrg('', [], refused), listed: { Workflow: ['account'] }, files: { 'workflows/account.workflow': xml('Workflow', flowAction('Two')) } };
      const [item] = (await compare({ dev1: workflowOrg(flowAction('One'), [], refused), uat: lowerCase }, ['Workflow'])).items;
      expect(item.status).to.equal('changed');
      expect(item.nameCaseOnly).to.equal(undefined);
      expect(item.childrenNotCompared).to.deep.equal(['WorkflowFlowAction:Account.Run']);
    });

    it('leaves the workflow alone when its different items have results of their own', async () => {
      const result = await compare({ dev1: workflowOrg(alert('Mine', 'one'), ['Mine']), uat: workflowOrg(alert('Mine', 'two'), ['Mine']) }, ['Workflow']);
      expect(statusesOf(result)).to.deep.equal({ 'Workflow:Account': 'same', 'WorkflowAlert:Account.Mine': 'changed' });
    });

    it('leaves the workflow alone when a package or .forceignore explains why an item was left out', async () => {
      const managed = { managed: ['Account.Mine'] };
      const fromPackage = await compare({ dev1: workflowOrg(alert('Mine', 'one'), ['Mine'], managed), uat: workflowOrg(alert('Mine', 'two'), ['Mine'], managed) }, ['Workflow']);
      expect(statusesOf(fromPackage)).to.deep.equal({ 'Workflow:Account': 'same' });
      const object = (label: string): FakeOrg => ({
        describedTypes: ['CustomObject'],
        listed: { CustomObject: ['Lc__c'], CustomField: ['Lc__c.Mine__c'] },
        files: { 'objects/Lc__c.object': xml('CustomObject', `<label>Lc</label><fields><fullName>Mine__c</fullName><label>${label}</label></fields>`) },
      });
      openProject({}, { 'objects/Lc__c/Lc__c.object-meta.xml': xml('CustomObject', '<label>Lc</label>'), 'objects/Lc__c/fields/Mine__c.field-meta.xml': xml('CustomField', '<fullName>Mine__c</fullName><label>one</label>') });
      fs.writeFileSync('.forceignore', '**/Mine__c.field-meta.xml\n');
      const ignored = await compare({ uat: object('two') }, ['CustomObject']);
      expect(statusesOf(ignored)).to.deep.equal({ 'CustomObject:Lc__c': 'same' });
    });

    it('leaves the workflow alone when a type that could not be listed has its own row', async () => {
      const failing = { listingErrors: { WorkflowAlert: 'Service unavailable' } };
      const result = await compare({ dev1: workflowOrg(alert('Mine', 'one'), [], failing), uat: workflowOrg(alert('Mine', 'two'), [], failing) }, ['Workflow']);
      expect(statusesOf(result)).to.deep.equal({ 'Workflow:Account': 'same', 'WorkflowAlert:*': 'notCompared' });
    });
  });

  describe('run folders', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const org = classOrg({ Hello: 'public class Hello { }' });
    const temp = (name: string) => path.join(tempDir, 'tmp', name);
    const age = (folder: string, days: number) => fs.lutimesSync(folder, new Date(Date.now() - days * DAY), new Date(Date.now() - days * DAY));

    it('deletes its own folders older than two days, and nothing else', async () => {
      const kept = path.join(tempDir, 'kept');
      writeFiles(kept, { 'file.txt': 'kept' });
      writeFiles(temp(''), { 'sfdx-hardis-org-compare-old/file.txt': '', 'sfdx-hardis-org-compare-new/file.txt': '', 'other-old/file.txt': '', 'other-old/sfdx-hardis-org-compare-inside/file.txt': '', 'sfdx-hardis-org-compare-file': '' });
      fs.symlinkSync(kept, temp('sfdx-hardis-org-compare-old/link'));
      fs.symlinkSync(kept, temp('sfdx-hardis-org-compare-link'));
      age(temp('sfdx-hardis-org-compare-new'), 1.9);
      ['sfdx-hardis-org-compare-old', 'other-old/sfdx-hardis-org-compare-inside', 'other-old', 'sfdx-hardis-org-compare-file', 'sfdx-hardis-org-compare-link'].forEach((name) => age(temp(name), 2.1));
      age(kept, 2.1);
      await compare({ dev1: org, uat: org }, ['ApexClass']);
      expect(fs.existsSync(temp('sfdx-hardis-org-compare-old')), 'the old folder is still there').to.equal(false);
      for (const name of ['sfdx-hardis-org-compare-new', 'other-old/sfdx-hardis-org-compare-inside', 'sfdx-hardis-org-compare-file', 'sfdx-hardis-org-compare-link']) {
        expect(fs.existsSync(temp(name)), `${name} was deleted`).to.equal(true);
      }
      expect(fs.readdirSync(kept), 'files behind a link were deleted').to.deep.equal(['file.txt']);
    });

    it('compares even when an old folder can not be deleted', async function () {
      if (process.platform === 'win32' || process.getuid?.() === 0) {
        this.skip();
      }
      writeFiles(temp(''), { 'sfdx-hardis-org-compare-locked/inside/file.txt': '' });
      age(temp('sfdx-hardis-org-compare-locked'), 3);
      fs.chmodSync(temp('sfdx-hardis-org-compare-locked/inside'), 0o500);
      try {
        expect(statusesOf(await compare({ dev1: org, uat: org }, ['ApexClass']))).to.deep.equal({ 'ApexClass:Hello': 'same' });
      } finally {
        fs.chmodSync(temp('sfdx-hardis-org-compare-locked/inside'), 0o700);
      }
    });
  });
});
