import { MetadataResolver, type SourceComponent } from '@salesforce/source-deploy-retrieve';
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as engine from '../../../src/common/orgCompare/compareItems.js';
import { createOrgReader, type SideReader } from '../../../src/common/orgCompare/compareItems.js';
import { createRegistry, STANDARD_REGISTRY } from '../../../src/common/orgCompare/metadataRegistry.js';
import type { CompareItem, ItemListing } from '../../../src/common/orgCompare/types.js';
import { normalizeKey } from '../../../src/common/utils/orgCompareUtils.js';

type Files = Record<string, string>;
type Content = Record<string, string[]>;
type Answer = Awaited<ReturnType<SideReader['read']>>;

const compareItems = (source: ItemListing, target: ItemListing, sourceReader: SideReader, targetReader: SideReader, sourceIsLocal: boolean) =>
  engine.compareItems(source, target, sourceReader, targetReader, { sourceIsLocal, registry: STANDARD_REGISTRY });
const createLocalReader = (projectDir: string) => engine.createLocalReader(projectDir, createRegistry(projectDir));

const ACCOUNT = 'objects/Account/Account.object-meta.xml';
const INDUSTRY = 'objects/Account/fields/Industry.field-meta.xml';
const TIER = 'objects/Account/fields/Tier__c.field-meta.xml';
const LABELS = 'labels/CustomLabels.labels-meta.xml';
const xml = (root: string, body = '') => `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="http://soap.sforce.com/2006/04/metadata">${body}</${root}>\n`;
const field = (name: string, label = name) => xml('CustomField', `<fullName>${name}</fullName><label>${label}</label>`);
const flow = (name: string, label = name): Files => ({ [`flows/${name}.flow-meta.xml`]: xml('Flow', `<label>${label}</label>`) });
const labels = (...names: string[]) => xml('CustomLabels', names.map((name) => `<labels><fullName>${name}</fullName><value>${name}</value></labels>`).join(''));

function listing(...keys: string[]): ItemListing {
  const items = keys.map((key) => ({ type: key.slice(0, key.indexOf(':')), name: key.slice(key.indexOf(':') + 1), managed: false }));
  return { items, failedTypes: new Map(), ignoredCount: 0 };
}

function statusesOf(items: CompareItem[]): Record<string, string> {
  return Object.fromEntries(items.map((item) => [`${item.type}:${item.name}`, item.status]));
}

describe('org compare status of each item', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'org-compare-items-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeFiles(folder: string, files: Files): string {
    const root = path.join(tempDir, folder);
    fs.mkdirSync(root, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
    return root;
  }

  function componentsOf(folder: string, files: Files): SourceComponent[] {
    const root = writeFiles(folder, files);
    return Object.keys(files).length > 0 ? new MetadataResolver().getComponentsFromPath(root) : [];
  }

  // Gives all its files to every read, and says that the keys in notFound do not exist
  function fakeReader(label: string, files: Files, options: { notFound?: string[]; problem?: string } = {}): SideReader {
    const components = componentsOf(label, files);
    const notFound = new Set((options.notFound ?? []).map((key) => normalizeKey(...(key.split(':') as [string, string]))));
    return { label, read: async () => ({ components, notFound, problem: options.problem ?? null }) };
  }

  function readerOf(label: string, answer: (content: Content) => Partial<Answer>): SideReader {
    return { label, read: async (content) => ({ components: [], notFound: new Set<string>(), problem: null, ...answer(content) }) };
  }

  it('reports an item on one side only when the other side says it does not have it', async () => {
    const source = fakeReader('dev1', flow('Mine'), { notFound: ['Flow:Theirs'] });
    const target = fakeReader('uat', flow('Theirs'), { notFound: ['Flow:Mine'] });
    const items = await compareItems(listing('Flow:Mine'), listing('Flow:Theirs'), source, target, false);
    const [mine, theirs] = ['dev1/flows/Mine.flow-meta.xml', 'uat/flows/Theirs.flow-meta.xml'].map((file) => path.join(tempDir, file));
    expect(items).to.deep.equal([
      { type: 'Flow', name: 'Mine', status: 'added', description: '', details: [], sourceFile: mine, targetFile: null, files: [{ source: mine, target: null }] },
      { type: 'Flow', name: 'Theirs', status: 'removed', description: '', details: [], sourceFile: null, targetFile: theirs, files: [{ source: null, target: theirs }] },
    ]);
  });

  it('does not compare an item when the other side answers nothing about it', async () => {
    const [refused] = await compareItems(listing('Flow:Mine'), listing(), fakeReader('dev1', flow('Mine')), fakeReader('uat', {}, { problem: 'Session expired' }), false);
    expect(refused.status).to.equal('notCompared');
    expect(refused.reason).to.contain('uat').and.to.contain('Session expired');
    const [silent] = await compareItems(listing('Flow:Mine'), listing(), fakeReader('dev1', flow('Mine')), fakeReader('uat', {}), false);
    expect(silent.status).to.equal('notCompared');
    expect(silent.reason).to.contain('uat');
  });

  it('gives an item only the problems that name it, when some do', async () => {
    const both = listing('Flow:Mine', 'Flow:Other');
    const target = fakeReader('uat', {}, { problem: "No access to 'Mine'\nNo access to 'Unrelated'" });
    const items = await compareItems(both, both, fakeReader('dev1', { ...flow('Mine'), ...flow('Other') }), target, false);
    expect(items[0].reason).to.equal("uat: No access to 'Mine'");
    expect(items[1].reason).to.contain('Unrelated');
  });

  it('does not compare an item when a side stops with an error', async () => {
    const target: SideReader = {
      label: 'uat',
      read: async () => {
        throw new Error('No network');
      },
    };
    const [item] = await compareItems(listing('Flow:Mine'), listing('Flow:Mine'), fakeReader('dev1', flow('Mine')), target, false);
    expect(item.status).to.equal('notCompared');
    expect(item.reason).to.contain('No network');
  });

  it('compares an item the other side returns although it did not list it', async () => {
    const [same] = await compareItems(listing('Flow:Mine'), listing(), fakeReader('dev1', flow('Mine')), fakeReader('uat', flow('Mine')), false);
    expect(same.status).to.equal('same');
    const [changed] = await compareItems(listing('Flow:Mine'), listing(), fakeReader('dev1', flow('Mine')), fakeReader('sit', flow('Mine', 'Other')), false);
    expect(changed.status).to.equal('changed');
    expect(changed.details).to.deep.equal([{ kind: 'property', key: 'label', status: 'changed', source: 'Mine', target: 'Other' }]);
  });

  it('tells when only the API version of an item differs', async () => {
    const apexClass = (apiVersion: string, code: string): Files => ({
      'classes/Hello.cls': code,
      'classes/Hello.cls-meta.xml': xml('ApexClass', `<apiVersion>${apiVersion}</apiVersion>`),
    });
    const both = listing('ApexClass:Hello');
    const source = fakeReader('dev1', apexClass('61.0', 'class Hello {}'));
    const [versionOnly] = await compareItems(both, both, source, fakeReader('uat', apexClass('62.0', 'class Hello {}')), false);
    expect(versionOnly.apiVersionOnly).to.equal(true);
    const [codeToo] = await compareItems(both, both, source, fakeReader('sit', apexClass('62.0', 'class Hello { Integer i; }')), false);
    expect(codeToo).to.not.have.property('apiVersionOnly');
  });

  it('hides the secrets of a read that failed', async () => {
    const target = fakeReader('uat', {}, { problem: 'Refused force://client:secret:token@acme.my.salesforce.com' });
    const [mine] = await compareItems(listing('Flow:Mine'), listing('Flow:Mine'), fakeReader('dev1', flow('Mine')), target, false);
    expect(mine.reason).to.contain('Refused').and.not.to.contain('secret');
  });

  it('does not compare an item that a side listed and then did not return, even when it says it does not exist', async () => {
    const both = listing('Flow:Mine');
    const [silent] = await compareItems(both, both, fakeReader('dev1', flow('Mine')), fakeReader('uat', {}), false);
    expect(silent.status).to.equal('notCompared');
    expect(silent.reason).to.equal('uat: Salesforce lists this item, but did not return it: compare it by hand, in Setup if it has a page there');
    const [denied] = await compareItems(both, both, fakeReader('dev1', flow('Mine')), fakeReader('uat', {}, { notFound: ['Flow:Mine'] }), false);
    expect(denied.status, 'the listing and the answer of the org contradict each other').to.equal('notCompared');
    expect(denied.reason).to.contain('uat').and.to.contain('Salesforce lists this item');
  });

  it('gives one item for a type that could not be listed, and leaves out profiles and permission sets', async () => {
    const source = listing('Flow:Mine', 'ApexClass:Hello', 'Profile:Admin', 'PermissionSet:Sales');
    const target = listing();
    source.failedTypes.set('Flow', 'Flows refused').set('Layout', 'Layouts refused');
    target.failedTypes.set('Flow', 'Flows too slow');
    const files = { 'classes/Hello.cls': 'class Hello {}', 'classes/Hello.cls-meta.xml': xml('ApexClass') };
    const items = await compareItems(source, target, fakeReader('dev1', files), fakeReader('uat', files), false);
    expect(statusesOf(items)).to.deep.equal({ 'Flow:*': 'notCompared', 'Layout:*': 'notCompared', 'ApexClass:Hello': 'same' });
    expect(items).to.have.length(3);
    const reason = items.find((item) => item.type === 'Flow')!.reason;
    expect(reason).to.contain('dev1: Flows refused').and.to.contain('uat: Flows too slow');
  });

  it('compares the standard fields found inside an object both sides have', async () => {
    const object = { [ACCOUNT]: xml('CustomObject') };
    const picked = listing('CustomObject:Account');
    const help = (text: string) => ({ ...object, [INDUSTRY]: xml('CustomField', `<fullName>Industry</fullName><inlineHelpText>${text}</inlineHelpText>`) });
    const changed = await compareItems(picked, picked, fakeReader('dev1', help('A')), fakeReader('uat', help('B')), false);
    expect(statusesOf(changed)).to.deep.equal({ 'CustomObject:Account': 'same', 'CustomField:Account.Industry': 'changed' });
    const removed = await compareItems(picked, picked, fakeReader('dev2', object), fakeReader('uat', help('B')), false);
    expect(statusesOf(removed)).to.deep.equal({ 'CustomObject:Account': 'same', 'CustomField:Account.Industry': 'removed' });
    const local = await compareItems(picked, picked, fakeReader('project', object), fakeReader('uat', help('B')), true);
    expect(statusesOf(local), 'a project does not have to track standard fields').to.deep.equal({ 'CustomObject:Account': 'same' });
  });

  it('gives no result to a custom field that was not listed, and names it on its object', async () => {
    const picked = listing('CustomObject:Account');
    const source = fakeReader('dev1', { [ACCOUNT]: xml('CustomObject'), [TIER]: field('Tier__c') });
    const items = await compareItems(picked, picked, source, fakeReader('uat', { [ACCOUNT]: xml('CustomObject') }), false);
    expect(statusesOf(items)).to.deep.equal({ 'CustomObject:Account': 'notCompared' });
    expect(items[0].reason).to.equal('the items inside this one were not compared: CustomField:Account.Tier__c');
  });

  it('takes a child as absent when its whole parent came back without it', async () => {
    const source = fakeReader('dev1', { [ACCOUNT]: xml('CustomObject'), [TIER]: field('Tier__c') });
    const withoutField = { [ACCOUNT]: xml('CustomObject') };
    const [added] = await compareItems(listing('CustomField:Account.Tier__c'), listing(), source, fakeReader('uat', withoutField), false);
    expect(added.status).to.equal('added');
    const incomplete = fakeReader('uat', withoutField, { problem: 'Some files were not returned' });
    const [unproven] = await compareItems(listing('CustomField:Account.Tier__c'), listing(), source, incomplete, false);
    expect(unproven.status, 'an incomplete answer proves nothing').to.equal('notCompared');
  });

  it('does not take a child as absent when only a part of its parent was asked', async () => {
    const source = fakeReader('dev1', { [LABELS]: labels('Mine', 'Shared') });
    const target = fakeReader('uat', { [LABELS]: labels('Shared') });
    const items = await compareItems(listing('CustomLabel:Mine', 'CustomLabel:Shared'), listing('CustomLabel:Shared'), source, target, false);
    expect(statusesOf(items)).to.deep.equal({ 'CustomLabel:Mine': 'notCompared', 'CustomLabel:Shared': 'same' });
  });

  it('does not use the partial file of an object the org did not return', async () => {
    const files = { [ACCOUNT]: xml('CustomObject'), [TIER]: field('Tier__c') };
    const picked = listing('CustomObject:Account', 'CustomField:Account.Tier__c');
    const target = fakeReader('uat', files, { notFound: ['CustomObject:Account'] });
    const items = await compareItems(picked, picked, fakeReader('dev1', files), target, false);
    expect(statusesOf(items)).to.deep.equal({ 'CustomObject:Account': 'notCompared', 'CustomField:Account.Tier__c': 'same' });
  });

  it('does not compare the items of a broken file, names the file, and compares the others', async () => {
    const picked = listing('CustomLabel:Welcome', 'CustomField:Account.Tier__c', 'Flow:Mine');
    const good = { [LABELS]: labels('Welcome'), [ACCOUNT]: xml('CustomObject'), [TIER]: field('Tier__c'), ...flow('Mine') };
    const broken = { ...good, [LABELS]: '<CustomLabels><labels><fullName>Welcome</fullName></lab', [TIER]: '<CustomField><label>Tier</lab' };
    const items = await compareItems(picked, picked, fakeReader('dev1', good), fakeReader('uat', broken), false);
    expect(statusesOf(items)).to.deep.equal({ 'CustomLabel:Welcome': 'notCompared', 'CustomField:Account.Tier__c': 'notCompared', 'Flow:Mine': 'same' });
    expect(items.find((item) => item.type === 'CustomLabel')!.reason).to.contain('CustomLabels.labels-meta.xml');
    expect(items.find((item) => item.type === 'CustomField')!.reason).to.contain('Tier__c.field-meta.xml');
  });

  it('gives the file to open in a diff: the code when there is some, the metadata otherwise', async () => {
    const files = {
      'classes/Hello.cls': 'class Hello {}',
      'classes/Hello.cls-meta.xml': xml('ApexClass'),
      'lwc/card/card.html': '<template></template>',
      'lwc/card/card.js': 'export default 1;',
      'lwc/card/card.js-meta.xml': xml('LightningComponentBundle'),
      'staticresources/logo.png': 'image',
      'staticresources/logo.resource-meta.xml': xml('StaticResource'),
      [ACCOUNT]: xml('CustomObject'),
    };
    const picked = listing('ApexClass:Hello', 'LightningComponentBundle:card', 'StaticResource:logo', 'CustomObject:Account');
    const items = await compareItems(picked, picked, fakeReader('dev1', files), fakeReader('uat', files), false);
    const expected = ['classes/Hello.cls', 'lwc/card/card.js', 'staticresources/logo.resource-meta.xml', ACCOUNT];
    expect(items.map((item) => item.sourceFile)).to.deep.equal(expected.map((file) => path.join(tempDir, 'dev1', file)));
    expect(items.map((item) => item.targetFile)).to.deep.equal(expected.map((file) => path.join(tempDir, 'uat', file)));
  });

  describe('files to open when an item differs', () => {
    const cls = (version: string, body = 'class Hello {}'): Files => ({ 'classes/Hello.cls': body, 'classes/Hello.cls-meta.xml': xml('ApexClass', `<apiVersion>${version}</apiVersion>`) });
    const lwc = (files: Files = {}): Files =>
      Object.fromEntries(Object.entries({ 'hello.js': 'export {}', 'hello.html': '<p></p>', 'hello.css': 'p {}', 'hello.js-meta.xml': xml('LightningComponentBundle'), ...files }).map(([name, content]) => [`lwc/hello/${name}`, content]));

    async function filesToOpen(key: string, source: Files, target: Files): Promise<(string | null)[]> {
      const [item] = await compareItems(listing(key), listing(key), fakeReader('dev1', source), fakeReader('uat', target), false);
      expect(item.status).to.equal('changed');
      return [item.sourceFile && path.relative(path.join(tempDir, 'dev1'), item.sourceFile), item.targetFile && path.relative(path.join(tempDir, 'uat'), item.targetFile)];
    }

    /** The pairs of the files that differ, from the folder of each side */
    async function differentFiles(key: string, source: Files, target: Files, notFound: string[] = []): Promise<(string | null)[][]> {
      const picked = listing(key);
      const [item] = await compareItems(picked, notFound.length > 0 ? listing() : picked, fakeReader('dev1', source), fakeReader('uat', target, { notFound }), false);
      expect(item.files![0] ?? { source: item.sourceFile, target: item.targetFile }, 'the first pair is not the one to open').to.deep.equal({ source: item.sourceFile, target: item.targetFile });
      return item.files!.map((pair) => [pair.source && path.relative(path.join(tempDir, 'dev1'), pair.source), pair.target && path.relative(path.join(tempDir, 'uat'), pair.target)]);
    }

    it('are all listed, the main ones first, with null for a file that one side does not have', async () => {
      const source = lwc({ 'extra.js': 'export {}' });
      const target = lwc({ 'hello.js': 'export { a }', 'hello.html': '<b></b>' });
      const pairs = await differentFiles('LightningComponentBundle:hello', source, target);
      expect(pairs[0]).to.deep.equal(['lwc/hello/hello.js', 'lwc/hello/hello.js']);
      expect(pairs.slice(1)).to.have.deep.members([['lwc/hello/hello.html', 'lwc/hello/hello.html'], ['lwc/hello/extra.js', null]]);
      expect(await differentFiles('ApexClass:Hello', cls('61.0'), cls('62.0', 'class Hello { }'))).to.deep.equal([
        ['classes/Hello.cls', 'classes/Hello.cls'],
        ['classes/Hello.cls-meta.xml', 'classes/Hello.cls-meta.xml'],
      ]);
    });

    it('are all the files of an item that only one side has, and none when nothing differs', async () => {
      const pairs = await differentFiles('LightningComponentBundle:hello', lwc(), {}, ['LightningComponentBundle:hello']);
      expect(pairs[0]).to.deep.equal(['lwc/hello/hello.js', null]);
      expect(pairs.map(([source]) => path.basename(source!)).sort()).to.deep.equal(['hello.css', 'hello.html', 'hello.js', 'hello.js-meta.xml']);
      const [same] = await compareItems(listing('ApexClass:Hello'), listing('ApexClass:Hello'), fakeReader('dev1', cls('61.0')), fakeReader('uat', cls('61.0')), false);
      expect([same.status, same.files ?? []]).to.deep.equal(['same', []]);
    });

    it('are the metadata files when only the API version differs', async () => {
      expect(await filesToOpen('ApexClass:Hello', cls('61.0'), cls('62.0'))).to.deep.equal(['classes/Hello.cls-meta.xml', 'classes/Hello.cls-meta.xml']);
    });

    it('are the style sheets when only they differ', async () => {
      expect(await filesToOpen('LightningComponentBundle:hello', lwc(), lwc({ 'hello.css': 'p { color: red }' }))).to.deep.equal(['lwc/hello/hello.css', 'lwc/hello/hello.css']);
    });

    it('are the main files when they differ among others', async () => {
      expect(await filesToOpen('ApexClass:Hello', cls('61.0'), cls('62.0', 'class Hello { }'))).to.deep.equal(['classes/Hello.cls', 'classes/Hello.cls']);
      const target = lwc({ 'hello.js': 'export { x }', 'hello.css': 'p { color: red }', 'hello.html': '<b></b>' });
      expect(await filesToOpen('LightningComponentBundle:hello', lwc(), target)).to.deep.equal(['lwc/hello/hello.js', 'lwc/hello/hello.js']);
    });

    it('are one file when the other side does not have it', async () => {
      const withoutStyle = lwc();
      delete withoutStyle['lwc/hello/hello.css'];
      expect(await filesToOpen('LightningComponentBundle:hello', lwc(), withoutStyle)).to.deep.equal(['lwc/hello/hello.css', null]);
    });
  });

  it('never says that a container is the same when nobody compared the items inside it', async () => {
    const container = listing('CustomLabels:CustomLabels');
    const [item] = await compareItems(container, container, fakeReader('dev1', { [LABELS]: labels('Welcome') }), fakeReader('uat', { [LABELS]: labels('Goodbye') }), false);
    expect(item.status).to.equal('notCompared');
    expect(item.reason).to.equal('the items inside this one were not compared: CustomLabel:Welcome, CustomLabel:Goodbye');
  });

  it('does not take a child as absent when the retrieved file of its parent is malformed', async () => {
    const alert = (name: string) => `<alerts><fullName>${name}</fullName></alerts>`;
    const file = 'workflows/Account.workflow-meta.xml';
    const source = fakeReader('dev1', { [file]: xml('Workflow', alert('A') + alert('B')) });
    const target = fakeReader('uat', { [file]: `<Workflow>${alert('A')}` });
    const items = await compareItems(listing('Workflow:Account', 'WorkflowAlert:Account.A', 'WorkflowAlert:Account.B'), listing(), source, target, false);
    expect(items.map((item) => item.status)).to.deep.equal(['notCompared', 'notCompared', 'notCompared']);
    expect(items[2].reason).to.contain('Account.workflow-meta.xml');
  });

  it('does not report an item on one side only when its file is malformed', async () => {
    const malformed = { 'flows/Mine.flow-meta.xml': '<Flow><label>Mine</lab' };
    const none = (label: string) => fakeReader(label, {}, { notFound: ['Flow:Mine'] });
    const [onlyInSource] = await compareItems(listing('Flow:Mine'), listing(), fakeReader('dev1', malformed), none('uat'), false);
    const [onlyInTarget] = await compareItems(listing(), listing('Flow:Mine'), none('dev2'), fakeReader('sit', malformed), false);
    for (const item of [onlyInSource, onlyInTarget]) {
      expect(item.status).to.equal('notCompared');
      expect(item.reason).to.contain('Mine.flow-meta.xml');
    }
  });

  describe('batches', () => {
    const object = { [ACCOUNT]: xml('CustomObject') };
    const fieldFiles = (...names: string[]): Files => Object.fromEntries(names.map((name) => [`objects/Account/fields/${name}.field-meta.xml`, field(name)]));

    it('keeps a child that can not be read as not compared, when another read returns its parent without it', async () => {
      const names = ['A__c', 'B__c', 'Bad__c', 'C__c'];
      const components = componentsOf('uat', { ...object, ...fieldFiles('A__c', 'B__c', 'C__c') });
      const target = readerOf('uat', (content) => (content.CustomField?.includes('Account.Bad__c') ? { problem: 'Unexpected error' } : { components }));
      const source = listing('CustomObject:Account', ...names.map((name) => `CustomField:Account.${name}`));
      const items = await compareItems(source, listing(), fakeReader('dev1', { ...object, ...fieldFiles(...names) }), target, false);
      expect(statusesOf(items)).to.deep.equal({
        'CustomObject:Account': 'same',
        'CustomField:Account.A__c': 'same',
        'CustomField:Account.B__c': 'same',
        'CustomField:Account.Bad__c': 'notCompared',
        'CustomField:Account.C__c': 'same',
      });
      expect(items.find((item) => item.name === 'Account.Bad__c')!.reason).to.contain('Unexpected error');
    });

    it('keeps a child that can not be read as not compared, when its object is also in another batch', async () => {
      const names = Array.from({ length: 2501 }, (_value, index) => `Account.F${index}__c`);
      const components = componentsOf('uat', object);
      const target = readerOf('uat', (content) => (content.CustomField.includes(names[0]) ? { problem: 'Unexpected error' } : { components }));
      const source = fakeReader('dev1', { ...object, ...fieldFiles('F0__c', 'F2500__c') });
      const items = await compareItems(listing(...names.map((name) => `CustomField:${name}`)), listing(), source, target, false);
      const statuses = statusesOf(items);
      expect(statuses['CustomField:Account.F0__c'], 'the failed read of this field was forgotten').to.equal('notCompared');
      expect(statuses['CustomField:Account.F2500__c']).to.equal('added');
    });

    it('keeps the error of a standard field, when another read returns its object without it', async () => {
      const components = componentsOf('uat', object);
      const failedItems = new Map([['CustomField:Account.Industry', 'Industry was cut']]);
      const target = readerOf('uat', (content) => (content.Flow?.includes('Mine') ? { components, problem: 'Industry was cut', failedItems } : { components }));
      const picked = listing('CustomObject:Account', 'CustomField:Account.Tier__c', 'Flow:Mine');
      const source = fakeReader('dev1', { ...object, [INDUSTRY]: field('Industry'), [TIER]: field('Tier__c'), ...flow('Mine') });
      const items = await compareItems(picked, listing(), source, target, false);
      const industry = items.find((item) => item.name === 'Account.Industry')!;
      expect(industry.status).to.equal('notCompared');
      expect(industry.reason).to.contain('Industry was cut');
    });

    it('retries only the items a read left unanswered', async () => {
      const names = ['A', 'B', 'C', 'D'];
      const files = Object.assign({}, ...names.map((name) => flow(name)));
      const components = componentsOf('uat', files);
      const reads: string[][] = [];
      const target = readerOf('uat', (content) => {
        reads.push(content.Flow);
        const isWhole = content.Flow.length < 3;
        return { components: components.filter(({ fullName }) => content.Flow.includes(fullName) && (isWhole || fullName < 'C')), problem: isWhole ? null : 'Too many files' };
      });
      const picked = listing(...names.map((name) => `Flow:${name}`));
      const items = await compareItems(picked, picked, fakeReader('dev1', files), target, false);
      expect(items.map((item) => item.status)).to.deep.equal(['same', 'same', 'same', 'same']);
      expect(reads).to.deep.equal([names, ['C'], ['D']]);
    });

    it('holds 2,500 items per batch at most, and asks for the object of a child in each batch that holds one of its children', async () => {
      const reads: Content[] = [];
      const target = readerOf('uat', (content) => {
        reads.push(content);
        return {};
      });
      const fields = Array.from({ length: 2501 }, (_value, index) => `CustomField:Account.F${index}__c`);
      const picked = listing(fields[0], 'ApexClass:Hello', ...fields.slice(1));
      await compareItems(picked, picked, fakeReader('dev1', {}), target, false);
      const [first, second] = [reads.find(({ CustomField }) => CustomField.includes('Account.F0__c'))!, reads.find(({ ApexClass }) => ApexClass)!];
      expect(first.CustomField).to.have.lengthOf(2500);
      expect(first.CustomObject).to.deep.equal(['Account']);
      expect(second).to.deep.equal({ CustomField: ['Account.F2500__c'], CustomObject: ['Account'], ApexClass: ['Hello'] });
    });

    it('retries a failed batch in halves, so that one bad item does not hide the others', async () => {
      const names = ['A', 'B', 'Bad', 'C'];
      const files = Object.assign({}, ...names.map((name) => flow(name)));
      const components = componentsOf('uat', files);
      const target = readerOf('uat', (content) =>
        content.Flow.includes('Bad') ? { problem: 'Unexpected error' } : { components: components.filter((component) => content.Flow.includes(component.fullName)) }
      );
      const picked = listing(...names.map((name) => `Flow:${name}`));
      const items = await compareItems(picked, picked, fakeReader('dev1', files), target, false);
      expect(statusesOf(items)).to.deep.equal({ 'Flow:A': 'same', 'Flow:B': 'same', 'Flow:Bad': 'notCompared', 'Flow:C': 'same' });
      expect(items.find((item) => item.name === 'Bad')!.reason).to.contain('Unexpected error');
    });

    it('stops retrying when an org answers nothing at all', async () => {
      const names = Array.from({ length: 1000 }, (_value, index) => `Flow:Flow${index}`);
      let reads = 0;
      const refusing = (label: string) => readerOf(label, () => ({ problem: `Session expired ${++reads}` }));
      const items = await compareItems(listing(...names), listing(), refusing('dev1'), refusing('uat'), false);
      expect(items.every((item) => item.status === 'notCompared' && item.reason!.includes('Session expired'))).to.equal(true);
      expect(items).to.have.length(1000);
      const stopped = items.filter((item) => item.reason!.includes('dev1: reading stopped after'));
      expect(stopped.length, 'the items that were not read again do not say why').to.be.greaterThan(900);
      expect(reads, 'an expired session would start one retrieve per item').to.be.lessThan(50);
    });

    it('reads both sides at the same time, and up to three batches of a side', async () => {
      const running = { dev1: 0, uat: 0 };
      let mostPerSide = 0;
      let sidesTogether = false;
      const slowReader = (label: 'dev1' | 'uat'): SideReader => ({
        label,
        read: async (content) => {
          running[label]++;
          mostPerSide = Math.max(mostPerSide, running[label]);
          sidesTogether = sidesTogether || (running.dev1 > 0 && running.uat > 0);
          await new Promise((resolve) => setImmediate(resolve));
          running[label]--;
          return { components: [], notFound: new Set(content.Flow.map((name) => normalizeKey('Flow', name))), problem: null };
        },
      });
      const names = Array.from({ length: 5001 }, (_value, index) => `Flow:Flow${index}`);
      await compareItems(listing(...names), listing(), slowReader('dev1'), slowReader('uat'), false);
      expect(mostPerSide).to.equal(3);
      expect(sidesTogether).to.equal(true);
    });
  });

  describe('reader of an org', () => {
    const notFoundMessage = (type: string, name: string) => ({ problem: `Entity of type '${type}' named '${name}' cannot be found` });

    function orgReader(retrieve: (projectDir: string) => any, options: { localProjectDir?: string } = {}): SideReader {
      const runners = { retrieve: async (_command: string, cwd: string) => retrieve(cwd) };
      return createOrgReader({ username: 'me@uat', label: 'uat', apiVersion: '62.0', runDir: path.join(tempDir, 'run'), commandThis: null, runners, registry: createRegistry(options.localProjectDir ?? null), ...options });
    }

    function writeRetrieved(projectDir: string, files: Files): void {
      writeFiles(path.relative(tempDir, path.join(projectDir, 'force-app/main/default')), files);
    }

    it('gives what was retrieved, and the items the org does not have, folders included', async () => {
      const reader = orgReader((projectDir) => {
        writeRetrieved(projectDir, flow('Mine'));
        return { status: 0, result: { messages: [notFoundMessage('Flow', 'Gone'), notFoundMessage('Report', 'NoFolder/')] } };
      });
      const answer = await reader.read({ Flow: ['Mine', 'Gone'], ReportFolder: ['NoFolder'] });
      expect(answer.components.map((component) => component.fullName)).to.deep.equal(['Mine']);
      expect([...answer.notFound]).to.include.members(['Flow:Gone', 'ReportFolder:NoFolder']);
      expect(answer.problem).to.equal(null);
    });

    it('keeps the files of two reads apart', async () => {
      const projectDirs: string[] = [];
      const reader = orgReader((projectDir) => {
        projectDirs.push(projectDir);
        writeRetrieved(projectDir, flow(`Flow${projectDirs.length}`));
        return { status: 0, result: {} };
      });
      await reader.read({ Flow: ['Flow1'] });
      const second = await reader.read({ Flow: ['Flow2'] });
      expect(projectDirs[0]).to.not.equal(projectDirs[1]);
      expect(second.components.map((component) => component.fullName)).to.deep.equal(['Flow2']);
    });

    it('gives the problem of a failed retrieve, even when Salesforce gives no message', async () => {
      const refused = await orgReader(() => ({ status: 1, message: 'Session expired' })).read({ Flow: ['Mine'] });
      expect(refused.problem).to.equal('Session expired');
      expect([...refused.components, ...refused.notFound]).to.deep.equal([]);
      const silent = await orgReader(() => ({ status: 1 })).read({ Flow: ['Mine'] });
      expect(silent.problem).to.be.a('string').and.not.equal('');
    });

    it('does not use an item Salesforce returned with an error', async () => {
      const reader = orgReader((projectDir) => {
        writeRetrieved(projectDir, { ...flow('Mine'), ...flow('Partial') });
        const error = "The 'Flow' named 'Partial' was cut";
        return { status: 0, result: { messages: [{ problem: error }], files: [{ type: 'Flow', fullName: 'Partial', state: 'Failed', error }] } };
      });
      const picked = listing('Flow:Mine', 'Flow:Partial');
      const items = await compareItems(picked, picked, fakeReader('dev1', { ...flow('Mine'), ...flow('Partial') }), reader, false);
      expect(items.map((item) => item.status)).to.deep.equal(['same', 'notCompared']);
      expect(items[1].reason).to.contain('was cut');
    });

    it('does not use a field Salesforce returned with an error, although its object holds it', async () => {
      const files = { [ACCOUNT]: xml('CustomObject'), [TIER]: field('Tier__c') };
      const reader = orgReader((projectDir) => {
        writeRetrieved(projectDir, files);
        const error = "The 'CustomField' named 'Account.Tier__c' was cut";
        return { status: 0, result: { messages: [{ problem: error }], files: [{ type: 'CustomField', fullName: 'Account.Tier__c', state: 'Failed', error }] } };
      });
      const picked = listing('CustomObject:Account', 'CustomField:Account.Tier__c');
      const items = await compareItems(picked, picked, fakeReader('dev1', files), reader, false);
      expect(items.map((item) => item.status)).to.deep.equal(['same', 'notCompared']);
      expect(items[1].reason).to.contain('was cut');
    });

    it('stores the items in the same shape as the local project', async () => {
      const localProjectDir = writeFiles('project', {
        'sfdx-project.json': JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceBehaviorOptions: ['decomposeCustomLabelsBeta2'] }),
      });
      let behaviors: string[] = [];
      const reader = orgReader(
        (projectDir) => {
          behaviors = JSON.parse(fs.readFileSync(path.join(projectDir, 'sfdx-project.json'), 'utf8')).sourceBehaviorOptions;
          writeRetrieved(projectDir, { 'labels/Welcome.label-meta.xml': xml('CustomLabel', '<fullName>Welcome</fullName>') });
          return { status: 0, result: {} };
        },
        { localProjectDir }
      );
      const answer = await reader.read({ CustomLabel: ['Welcome'] });
      expect(behaviors).to.deep.equal(['decomposeCustomLabelsBeta2']);
      expect(answer.components.map((component) => `${component.type.name}:${component.fullName}`)).to.deep.equal(['CustomLabel:Welcome']);
    });
  });

  it('gives the temporary project of an org every option of the local project about types', async () => {
    const options = {
      sourceBehaviorOptions: ['decomposeCustomLabelsBeta2'],
      registryPresets: ['decomposePermissionSetBeta'],
      registryCustomizations: { types: {}, suffixes: {}, strictDirectoryNames: {}, childTypes: {} },
    };
    const localProjectDir = writeFiles('customized', { 'sfdx-project.json': JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], ...options }), 'force-app/.keep': '' });
    let projectJson: Record<string, unknown> = {};
    const retrieve = async (_command: string, cwd: string) => {
      projectJson = JSON.parse(fs.readFileSync(path.join(cwd, 'sfdx-project.json'), 'utf8'));
      return { status: 0, result: {} };
    };
    const reader = createOrgReader({ username: 'me@uat', label: 'uat', apiVersion: '62.0', runDir: path.join(tempDir, 'run'), commandThis: null, registry: STANDARD_REGISTRY, localProjectDir, runners: { retrieve } });
    await reader.read({ CustomLabel: ['Welcome'] });
    expect(projectJson).to.deep.include(options);
  });

  describe('reader of a project', () => {
    function project(files: Files): string {
      const sources = Object.entries(files).map(([file, content]) => [`force-app/main/default/${file}`, content]);
      return writeFiles('project', { 'sfdx-project.json': JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }), ...Object.fromEntries(sources) });
    }

    it('gives the items of the project, and says which ones it does not have', async () => {
      const answer = await createLocalReader(project({ ...flow('Mine'), ...flow('Other') })).read({ Flow: ['Mine', 'Gone'] });
      expect(answer.components.map((component) => component.fullName)).to.deep.equal(['Mine']);
      expect([...answer.notFound]).to.deep.equal(['Flow:Gone']);
      expect(answer.problem).to.equal(null);
    });

    it('does not say that an ignored item, or one of a type that can not be read, does not exist', async () => {
      const projectDir = project({ ...flow('Ignored'), 'classes/Alone.cls': 'class Alone {}' });
      fs.writeFileSync(path.join(projectDir, '.forceignore'), '**/Ignored.flow-meta.xml\n');
      const answer = await createLocalReader(projectDir).read({ Flow: ['Ignored'], ApexClass: ['Alone'] });
      expect([...answer.notFound]).to.deep.equal([]);
    });

    it('reports the fields of an object the project does not track, but not the object', async () => {
      const source = createLocalReader(project({ [TIER]: field('Tier__c'), 'objects/Account/fields/Mine__c.field-meta.xml': field('Mine__c') }));
      const target = fakeReader('uat', { [ACCOUNT]: xml('CustomObject'), [TIER]: field('Tier__c', 'Level'), [INDUSTRY]: field('Industry') });
      const local = listing('CustomField:Account.Tier__c', 'CustomField:Account.Mine__c');
      const org = listing('CustomObject:Account', 'CustomField:Account.Tier__c');
      const items = await compareItems(local, org, source, target, true);
      expect(statusesOf(items)).to.deep.equal({ 'CustomField:Account.Tier__c': 'changed', 'CustomField:Account.Mine__c': 'added' });
    });
  });
});
