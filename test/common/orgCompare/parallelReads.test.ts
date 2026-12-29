import { MetadataResolver, type SourceComponent } from '@salesforce/source-deploy-retrieve';
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { compareItems, type SideReader } from '../../../src/common/orgCompare/compareItems.js';
import { STANDARD_REGISTRY } from '../../../src/common/orgCompare/metadataRegistry.js';
import type { CompareItem, ItemListing } from '../../../src/common/orgCompare/types.js';
import { normalizeKey } from '../../../src/common/utils/orgCompareUtils.js';

type Content = Record<string, string[]>;
type Answer = Awaited<ReturnType<SideReader['read']>>;

const xml = (root: string, body = '') => `<${root} xmlns="http://soap.sforce.com/2006/04/metadata">${body}</${root}>\n`;
const listing = (...keys: string[]): ItemListing => ({
  items: keys.map((key) => ({ type: key.split(':')[0], name: key.slice(key.indexOf(':') + 1), managed: false })),
  failedTypes: new Map(),
  ignoredCount: 0,
});
const statusesOf = (items: CompareItem[]) => Object.fromEntries(items.map((item) => [`${item.type}:${item.name}`, item.status]));
const keysOf = (content: Content) => Object.entries(content).flatMap(([type, names]) => names.map((name) => `${type}:${name}`));
const range = (count: number, prefix = 'Flow:F') => Array.from({ length: count }, (_value, index) => `${prefix}${index}`);
const spreadOver = <T>(items: T[], count: number): T[] => Array.from({ length: Math.min(count, items.length) }, (_value, index) => items[Math.floor(((index + 0.5) * items.length) / Math.min(count, items.length))]);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('org compare number and order of the reads', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'org-compare-reads-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function componentsOf(label: string, files: Record<string, string>): SourceComponent[] {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(tempDir, label, file)), { recursive: true });
      fs.writeFileSync(path.join(tempDir, label, file), content);
    }
    return Object.keys(files).length > 0 ? new MetadataResolver().getComponentsFromPath(path.join(tempDir, label)) : [];
  }

  /** An org that returns the items it has and proves the others absent, except those that answer() leaves out with a problem */
  function fakeOrg(label: string, files: Record<string, string>, answer: (keys: string[]) => { problem: string; lost: string[] } | null = () => null) {
    const components = componentsOf(label, files);
    const reads: string[][] = [];
    const reader: SideReader = {
      label,
      read: async (content): Promise<Answer> => {
        const keys = keysOf(content);
        reads.push(keys);
        const { problem = null, lost = [] } = answer(keys) ?? {};
        const isReturned = (component: SourceComponent) => {
          const key = `${component.type.name}:${component.fullName}`;
          return keys.includes(key) && !lost.includes(key);
        };
        const returned = components.filter(isReturned);
        const owned = new Set(components.map((component) => `${component.type.name}:${component.fullName}`));
        const absent = keys.filter((key) => !owned.has(key) && !lost.includes(key));
        return { components: returned, notFound: new Set(absent.map((key) => normalizeKey(...(key.split(':') as [string, string])))), problem };
      },
    };
    return { reader, reads };
  }

  const compare = (source: ItemListing, target: ItemListing, sourceReader: SideReader, targetReader: SideReader) =>
    compareItems(source, target, sourceReader, targetReader, { sourceIsLocal: false, registry: STANDARD_REGISTRY });

  const FILES = {
    'flows/A.flow-meta.xml': xml('Flow', '<label>A</label>'),
    'flows/B.flow-meta.xml': xml('Flow', '<label>B</label>'),
    'flows/C.flow-meta.xml': xml('Flow', '<label>C</label>'),
    'flows/D.flow-meta.xml': xml('Flow', '<label>D</label>'),
  };
  const FLOWS = ['Flow:A', 'Flow:B', 'Flow:C', 'Flow:D'];

  describe('an item that Salesforce refuses by its name', () => {
    // The three answers were recorded on scratch orgs
    const refusals = {
      'ConnectedApp:CpqApp':
        'Metadata API received improper input. Please ensure file name and capitalization is correct. Load of metadata from db failed for metadata of type:ConnectedApp and file name:CpqApp.',
      'CustomObject:ConversationEntryCopy': 'Not a registered filter type: ConversationEntryCopy (see FilterType.java)',
      'Settings:EventLogObject': 'You do not have the proper permissions to access EventLogObjectSettings.',
    };

    for (const [refused, line] of Object.entries(refusals)) {
      it(`is taken out, and the rest is read again once: ${refused}`, async () => {
        const target = fakeOrg('uat', FILES, (keys) => (keys.includes(refused) ? { problem: line, lost: keys } : null));
        const both = listing(...FLOWS, refused);
        const items = await compare(both, both, fakeOrg('dev1', FILES).reader, target.reader);
        expect(target.reads).to.deep.equal([[...FLOWS, refused], FLOWS]);
        expect(statusesOf(items)).to.deep.equal({ 'Flow:A': 'same', 'Flow:B': 'same', 'Flow:C': 'same', 'Flow:D': 'same', [refused]: 'notCompared' });
        expect(items.at(-1)!.reason).to.contain(`uat: ${line}`);
      });
    }

    it('is never reported on one side only', async () => {
      const refused = 'ConnectedApp:CpqApp';
      const files = { ...FILES, 'connectedApps/CpqApp.connectedApp-meta.xml': xml('ConnectedApp') };
      const target = fakeOrg('uat', FILES, (keys) => (keys.includes(refused) ? { problem: refusals[refused], lost: keys } : null));
      const items = await compare(listing(...FLOWS, refused), listing(...FLOWS), fakeOrg('dev1', files).reader, target.reader);
      expect(statusesOf(items)[refused]).to.equal('notCompared');
      expect(items.at(-1)!.reason).to.equal(`uat: ${refusals[refused]}`);
    });

    it('is not proven absent when the same answer also says that it was not found', async () => {
      const refused = 'ConnectedApp:CpqApp';
      const source = fakeOrg('dev1', { 'connectedApps/CpqApp.connectedApp-meta.xml': xml('ConnectedApp') }).reader;
      const target: SideReader = { label: 'uat', read: async () => ({ components: [], notFound: new Set([refused]), problem: refusals[refused] }) };
      const [item] = await compare(listing(refused), listing(), source, target);
      expect(item.status).to.equal('notCompared');
      expect(item.reason).to.equal(`uat: ${refusals[refused]}`);
    });

    it('costs no other read when all the others were answered', async () => {
      const refused = Object.keys(refusals);
      const target = fakeOrg('uat', FILES, (keys) => ({ problem: Object.values(refusals).join('\n'), lost: keys.filter((key) => refused.includes(key)) }));
      const both = listing(...FLOWS, ...refused);
      const items = await compare(both, both, fakeOrg('dev1', FILES).reader, target.reader);
      expect(target.reads).to.have.length(1);
      for (const key of refused) {
        const item = items.find(({ type, name }) => `${type}:${name}` === key)!;
        expect(item.status).to.equal('notCompared');
        expect(item.reason, 'the reason holds the refusals of other items').to.contain(`uat: ${refusals[key as keyof typeof refusals]}`).and.not.to.contain('\nMetadata').and.not.to.contain('\nNot a');
      }
    });

    it('is read apart from the others when only its type is named, and nothing is guessed about it', async () => {
      const [app, action] = ['ConnectedApp:CpqApp', 'QuickAction:Case.New'];
      const answer = (keys: string[]) => {
        const lines = [...(keys.includes(app) ? [refusals[app]] : []), ...(keys.includes(action) ? ['You do not have the proper permissions to access QuickAction.'] : [])];
        return lines.length > 0 ? { problem: lines.join('\n'), lost: keys } : null;
      };
      const target = fakeOrg('uat', FILES, answer);
      const both = listing(...FLOWS, app, action);
      const items = await compare(both, both, fakeOrg('dev1', FILES).reader, target.reader);
      expect(target.reads).to.deep.equal([[...FLOWS, app, action], [action], FLOWS]);
      expect(Object.values(statusesOf(items))).to.deep.equal(['same', 'same', 'same', 'same', 'notCompared', 'notCompared']);
      expect(items.at(-1)!.reason).to.contain('uat: You do not have the proper permissions to access QuickAction.');
    });

    it('is not guessed when the answer names only a type, or an item that was not asked', async () => {
      for (const problem of ['You do not have the proper permissions to access Flow.', 'Not a registered filter type: Other__c (see FilterType.java)', 'A is broken']) {
        const target = fakeOrg('uat', FILES, (keys) => (keys.includes('Flow:A') && keys.length > 1 ? { problem, lost: keys } : null));
        const items = await compare(listing(...FLOWS), listing(...FLOWS), fakeOrg('dev1', FILES).reader, target.reader);
        expect(Object.values(statusesOf(items)), problem).to.deep.equal(['same', 'same', 'same', 'same']);
      }
    });
  });

  it('halves a batch that fails without naming an item', async () => {
    const target = fakeOrg('uat', FILES, (keys) => (keys.includes('Flow:B') ? { problem: 'Unexpected error', lost: keys } : null));
    const items = await compare(listing(...FLOWS), listing(...FLOWS), fakeOrg('dev1', FILES).reader, target.reader);
    expect(target.reads, 'the first answer comes before any parallel read').to.deep.equal([FLOWS, ['Flow:A', 'Flow:B'], ['Flow:A'], ['Flow:B'], ['Flow:C', 'Flow:D']]);
    expect(statusesOf(items)).to.deep.equal({ 'Flow:A': 'same', 'Flow:B': 'notCompared', 'Flow:C': 'same', 'Flow:D': 'same' });
  });

  it('halves the rest when it fails again without the named item', async () => {
    const app = 'ConnectedApp:App';
    const answer = (keys: string[]) => {
      if (keys.includes(app)) {
        return { problem: 'Load of metadata from db failed for metadata of type:ConnectedApp and file name:App.', lost: keys };
      }
      return keys.includes('Flow:B') ? { problem: 'Unexpected error', lost: keys } : null;
    };
    const target = fakeOrg('uat', FILES, answer);
    const both = listing(...FLOWS, app);
    const items = await compare(both, both, fakeOrg('dev1', FILES).reader, target.reader);
    expect(target.reads.slice(1)).to.deep.equal([FLOWS, ['Flow:A', 'Flow:B'], ['Flow:A'], ['Flow:B'], ['Flow:C', 'Flow:D']]);
    expect(statusesOf(items)).to.deep.equal({ 'Flow:A': 'same', 'Flow:B': 'notCompared', 'Flow:C': 'same', 'Flow:D': 'same', [app]: 'notCompared' });
  });

  it('still reads the good items that come after many refused ones', async () => {
    const refused = range(40, 'Flow:Bad');
    const good = range(200, 'Flow:Good');
    const files = Object.fromEntries(good.map((key) => [`flows/${key.slice(5)}.flow-meta.xml`, xml('Flow')]));
    const target = fakeOrg('uat', files, (keys) => (keys.some((key) => refused.includes(key)) ? { problem: 'Unexpected error', lost: keys } : null));
    const both = listing(...refused, ...good);
    const items = await compare(both, both, fakeOrg('dev1', files).reader, target.reader);
    expect(items.filter((item) => item.status === 'same')).to.have.length(200);
    expect(items.filter((item) => item.status === 'notCompared')).to.have.length(40);
  });

  it('can leave readable items not compared when Salesforce names many refused ones one at a time, but never gives a wrong status', async () => {
    const names = range(300);
    const refused = new Set(spreadOver(names, 100));
    const files = Object.fromEntries(names.map((key) => [`flows/${key.slice(5)}.flow-meta.xml`, xml('Flow')]));
    const target = fakeOrg('uat', files, (keys) => {
      const firstRefused = keys.find((key) => refused.has(key));
      return firstRefused ? { problem: `Load of metadata from db failed for metadata of type:Flow and file name:${firstRefused.slice(5)}.`, lost: keys } : null;
    });
    const items = await compare(listing(...names), listing(...names), fakeOrg('dev1', files).reader, target.reader);
    expect(items.filter((item) => !['same', 'notCompared'].includes(item.status))).to.deep.equal([]);
    expect(items.filter((item) => item.status === 'same' && refused.has(`Flow:${item.name}`))).to.deep.equal([]);
    expect(items.filter((item) => item.status === 'notCompared' && !item.reason)).to.deep.equal([]);
  });

  describe('refusals that name nobody', () => {
    const REFUSED = 'Unexpected error';

    // What was read when a failed batch was halved one read at a time, up to 15 failed reads in a row
    function countReadInHalves(keys: string[], refused: Set<string>): number {
      let failedInARow = 0;
      const read = (part: string[]): number => {
        if (!part.some((key) => refused.has(key))) {
          failedInARow = 0;
          return part.length;
        }
        failedInARow++;
        const middle = Math.ceil(part.length / 2);
        const halves = part.length > 1 ? [part.slice(0, middle), part.slice(middle)] : [];
        return halves.reduce((count, half) => count + (failedInARow < 15 ? read(half) : 0), 0);
      };
      return read(keys);
    }

    function pickRandomly(keys: string[], count: number): string[] {
      let seed = 7;
      const nextRandom = () => (seed = (seed * 48271) % 2147483647);
      return keys.map((key) => ({ key, rank: nextRandom() })).sort((a, b) => a.rank - b.rank).slice(0, count).map(({ key }) => key);
    }

    const arrangements: Record<string, (keys: string[], count: number) => string[]> = {
      'at the start': (keys, count) => keys.slice(0, count),
      'side by side in the middle': (keys, count) => keys.slice(Math.floor(keys.length / 3)).slice(0, count),
      'evenly spread': spreadOver,
      'at random': pickRandomly,
    };

    for (const size of [30, 200, 600]) {
      it(`up to 40, hide no more items than halving one batch after the other: ${size} items`, async () => {
        const keys = range(size);
        const files = Object.fromEntries(keys.map((key) => [`flows/${key.slice(5)}.flow-meta.xml`, xml('Flow')]));
        const source = fakeOrg('dev1', files).reader;
        const components = componentsOf('uat', files);
        for (const [arrangement, choose] of Object.entries(arrangements)) {
          for (const count of [1, 4, 8, 20, 40]) {
            const refused = new Set(choose(keys, count));
            const reader: SideReader = {
              label: 'uat',
              read: async (content) => {
                const asked = new Set(content.Flow);
                const isRefused = content.Flow.some((name) => refused.has(`Flow:${name}`));
                return { components: isRefused ? [] : components.filter(({ fullName }) => asked.has(fullName)), notFound: new Set(), problem: isRefused ? REFUSED : null };
              },
            };
            const items = await compare(listing(...keys), listing(...keys), source, reader);
            const same = items.filter((item) => item.status === 'same');
            const message = `${count} refusals ${arrangement}`;
            expect(same.length, message).to.be.at.least(countReadInHalves(keys, refused));
            if (count <= size / 5) {
              expect(same.length, message).to.equal(size - refused.size);
            }
            expect(items.filter((item) => item.status !== 'same' && item.status !== 'notCompared'), message).to.deep.equal([]);
            expect(same.some((item) => refused.has(`Flow:${item.name}`)), message).to.equal(false);
          }
        }
      });
    }

    it('stop the reading soon when an org refuses everything, and the reason tells how many reads failed', async () => {
      const names = range(2400);
      const target = fakeOrg('uat', {}, (keys) => ({ problem: REFUSED, lost: keys }));
      const items = await compare(listing(...names), listing(...names), fakeOrg('dev1', {}).reader, target.reader);
      expect(items.every((item) => item.status === 'notCompared')).to.equal(true);
      expect(target.reads.length).to.be.at.most(21);
      const reason = `uat: reading stopped after ${target.reads.length} failed reads that returned nothing, the last one with: ${REFUSED}`;
      expect(items.filter((item) => item.reason!.endsWith(reason)).length).to.be.greaterThan(2300);
    });

    it('stop the reading soon when the login is lost on the way', async () => {
      const names = range(2400);
      let reads = 0;
      const target = fakeOrg('uat', FILES, (keys) => (++reads > 0 ? { problem: 'Session expired', lost: keys.filter((key) => !FLOWS.includes(key)) } : null));
      await compare(listing(...FLOWS, ...names), listing(...FLOWS, ...names), fakeOrg('dev1', FILES).reader, target.reader);
      expect(reads).to.be.at.most(60);
    });

    it('in one initial batch do not stop the reading of another one', async () => {
      const keys = range(5000);
      // Every other item of the first 200 of the second batch: found one by one, long after the first batch is given up
      const readable = new Set(keys.slice(2500, 2700).filter((_key, index) => index % 2 === 0));
      const files = Object.fromEntries([...readable].map((key) => [`flows/${key.slice(5)}.flow-meta.xml`, xml('Flow')]));
      const target = fakeOrg('uat', files, (asked) => (asked.every((key) => readable.has(key)) ? null : { problem: REFUSED, lost: asked }));
      const items = await compare(listing(...keys), listing(...keys), fakeOrg('dev1', files).reader, target.reader);
      expect(items.filter((item) => item.status === 'same')).to.have.length(100);
    });
  });

  describe('an object that Salesforce refuses', () => {
    const refusalOf = (name: string) => `Not a registered filter type: ${name} (see FilterType.java)`;
    const object = 'CustomObject:Bad__c';
    const fields = range(40, 'CustomField:Bad__c.F').map((key) => `${key}__c`);
    const fieldFile = (key: string) => [`objects/Bad__c/fields/${key.split('.')[1]}.field-meta.xml`, xml('CustomField', `<fullName>${key.split('.')[1]}</fullName>`)];

    it('is not asked for again with its fields, which are compared', async () => {
      const files = { ...FILES, ...Object.fromEntries(fields.map(fieldFile)) };
      const components = componentsOf('uat', files).flatMap((component) => [component, ...component.getChildren()]);
      const reads: string[][] = [];
      const target: SideReader = {
        label: 'uat',
        read: async (content) => {
          const keys = keysOf(content);
          reads.push(keys);
          const isRefused = keys.includes(object);
          return { components: isRefused ? [] : components.filter(({ type, fullName }) => keys.includes(`${type.name}:${fullName}`)), notFound: new Set(), problem: isRefused ? refusalOf('Bad__c') : null };
        },
      };
      const both = listing(...FLOWS, object, ...fields);
      const items = await compare(both, both, { ...target, label: 'dev1' }, target);
      expect(reads.length, 'two reads per org').to.equal(4);
      expect(reads.filter((keys) => keys.includes(object))).to.have.length(2);
      expect(items.filter((item) => item.status === 'same')).to.have.length(44);
      expect(items.find((item) => item.type === 'CustomObject')!.reason).to.contain(`uat: ${refusalOf('Bad__c')}`);
    });

    it('proves nothing about a field that is not found inside it', async () => {
      const files = Object.fromEntries([fieldFile('CustomField:Bad__c.F0__c')]);
      const source = componentsOf('dev1', files);
      const sourceReader: SideReader = { label: 'dev1', read: async () => ({ components: source, notFound: new Set(), problem: null }) };
      const target: SideReader = {
        label: 'uat',
        read: async (content) => ({ components: [], notFound: new Set(['CustomField:Bad__c.F0__c']), problem: content.CustomObject ? refusalOf('Bad__c') : null }),
      };
      const [item] = await compare(listing('CustomField:Bad__c.F0__c'), listing(), sourceReader, target);
      expect(item.status).to.equal('notCompared');
      expect(item.reason).to.equal(`uat: ${refusalOf('Bad__c')}`);
    });

    it('proves nothing about a field that another read did not find, before or after the refusal', async () => {
      const names = range(2501, 'CustomField:Bad__c.F').map((key) => `${key}__c`);
      const sourceReader = fakeOrg('dev1', Object.fromEntries([fieldFile(names[0])])).reader;
      const arrangements: Record<string, { asked: string[]; isRefused: (keys: string[], readCount: number) => boolean }> = {
        'refused first': { asked: names.slice(0, 2), isRefused: (_keys, readCount) => readCount === 1 },
        'refused in the other batch': { asked: names, isRefused: (keys) => keys.includes(object) && keys.includes(names[2500]) },
      };
      for (const [arrangement, { asked, isRefused }] of Object.entries(arrangements)) {
        let readCount = 0;
        const target: SideReader = {
          label: 'uat',
          read: async (content) => {
            const keys = keysOf(content);
            return isRefused(keys, ++readCount) ? { components: [], notFound: new Set(), problem: refusalOf('Bad__c') } : { components: [], notFound: new Set(keys), problem: null };
          },
        };
        const [item] = await compare(listing(...asked), listing(), sourceReader, target);
        expect([item.name, item.status], arrangement).to.deep.equal(['Bad__c.F0__c', 'notCompared']);
        expect(item.reason, arrangement).to.equal(`uat: ${refusalOf('Bad__c')}`);
      }
    });

    it('takes its fields out when they are refused with it, even alone', async () => {
      const target = fakeOrg('uat', FILES, (keys) => (keys.some((key) => key.includes('Bad__c')) ? { problem: refusalOf('Bad__c'), lost: keys } : null));
      const both = listing(...FLOWS, object, ...fields);
      const items = await compare(both, both, fakeOrg('dev1', FILES).reader, target.reader);
      expect(target.reads.length).to.be.at.most(4);
      expect(items.filter((item) => item.status === 'same')).to.have.length(4);
      expect(items.filter((item) => item.type === 'CustomField').every((item) => item.reason!.endsWith(`uat: ${refusalOf('Bad__c')}`))).to.equal(true);
    });

    it('does not hide the readable items when there are twenty of them, named one per answer', async () => {
      const objects = range(20, 'CustomObject:Bad').map((key) => `${key}__c`);
      const children = objects.flatMap((key) => range(30, `CustomField:${key.slice(13)}.F`).map((field) => `${field}__c`));
      const good = range(500);
      const files = Object.fromEntries(good.map((key) => [`flows/${key.slice(5)}.flow-meta.xml`, xml('Flow')]));
      const target = fakeOrg('uat', files, (keys) => {
        const refused = objects.find((key) => keys.includes(key));
        return refused ? { problem: refusalOf(refused.slice(13)), lost: keys } : null;
      });
      const both = listing(...good, ...objects, ...children);
      const items = await compare(both, both, fakeOrg('dev1', files).reader, target.reader);
      expect(items.filter((item) => item.status === 'same')).to.have.length(500);
    });
  });

  it('names no item when the text can be about a settings file or about a type', async () => {
    const twins = ['Settings:LeadConvert', 'LeadConvertSettings:LeadConvert'];
    const target = fakeOrg('uat', FILES, (keys) => (keys.includes(twins[1]) ? { problem: 'You do not have the proper permissions to access LeadConvertSettings.', lost: keys } : null));
    const both = listing(...FLOWS, ...twins);
    await compare(both, both, fakeOrg('dev1', FILES).reader, target.reader);
    expect(target.reads.slice(1).flat()).to.include.members(twins);
  });

  it('tells which batch is read when there are several, and nothing for one batch per org', async () => {
    const batchesOf = async (keys: string[], refused: string[]) => {
      const batches: number[][] = [];
      const target = fakeOrg('uat', FILES, (asked) => (asked.some((key) => refused.includes(key)) ? { problem: 'Unexpected error', lost: asked } : null));
      await compareItems(listing(...keys), listing(...keys), fakeOrg('dev1', FILES).reader, target.reader, {
        sourceIsLocal: false,
        registry: STANDARD_REGISTRY,
        onBatch: (current, total) => batches.push([current, total]),
      });
      return batches;
    };
    expect(await batchesOf(FLOWS, [])).to.deep.equal([]);
    expect(await batchesOf(['Flow:A', 'Flow:B'], ['Flow:B']), 'halving adds batches').to.deep.equal([[3, 4], [4, 4]]);
    const many = await batchesOf(range(5001), []);
    expect(many.map(([current]) => current)).to.deep.equal([1, 2, 3, 4, 5, 6]);
    expect(many.every(([, total]) => total === 6)).to.equal(true);
  });

  describe('several batches', () => {
    const keys = range(12501);
    const absentReader = (label: string, onRead: (content: Content) => Promise<Partial<Answer> | void>): SideReader => ({
      label,
      read: async (content) => ({ components: [], notFound: new Set(content.Flow.map((name) => normalizeKey('Flow', name))), problem: null, ...(await onRead(content)) }),
    });

    it('reads three batches of an org at a time, never more', async () => {
      const running: Record<string, number> = { dev1: 0, uat: 0 };
      const most: Record<string, number> = { dev1: 0, uat: 0 };
      const slow = (label: string) =>
        absentReader(label, async () => {
          most[label] = Math.max(most[label], ++running[label]);
          await pause(5);
          running[label]--;
        });
      await compare(listing(...keys), listing(), slow('dev1'), slow('uat'));
      expect(most).to.deep.equal({ dev1: 3, uat: 3 });
    });

    it('keeps the others when one fails', async () => {
      const failing = absentReader('uat', async (content) => {
        if (content.Flow.includes('F2500')) {
          throw new Error('Socket closed');
        }
      });
      const files = Object.fromEntries(['F0', 'F2500', 'F7500'].map((name) => [`flows/${name}.flow-meta.xml`, xml('Flow')]));
      const statuses = statusesOf(await compare(listing(...keys), listing(), fakeOrg('dev1', files).reader, failing));
      expect([statuses['Flow:F0'], statuses['Flow:F2500'], statuses['Flow:F7500']]).to.deep.equal(['added', 'notCompared', 'added']);
    });

    it('gives the same result whatever the order in which they finish', async () => {
      const names = range(5001, 'CustomField:Account.F');
      const object = { 'objects/Account/Account.object-meta.xml': xml('CustomObject', '<label>Account</label>') };
      const run = async (delays: number[], folder: string) => {
        let count = 0;
        // Each batch asks for the object too, and its file differs from one read to the next
        const read = componentsOf(`${folder}/first`, object);
        const others = componentsOf(`${folder}/others`, { 'objects/Account/Account.object-meta.xml': xml('CustomObject', '<label>Other</label>') });
        const reader: SideReader = {
          label: 'uat',
          read: async (content) => {
            await pause(delays[count++] ?? 0);
            const isFirst = content.CustomField.includes('Account.F0');
            const problem = content.CustomField.includes('Account.F2500') ? 'Unexpected error' : null;
            return { components: isFirst ? read : others, notFound: new Set<string>(), problem };
          },
        };
        const source = { ...fakeOrg(`${folder}/dev1`, object).reader, label: 'dev1' };
        const items = await compare(listing('CustomObject:Account', ...names), listing('CustomObject:Account'), source, reader);
        return items.map(({ sourceFile, targetFile, ...item }) => ({ ...item, files: [sourceFile, targetFile].map((file) => file && path.relative(path.join(tempDir, folder), file)) }));
      };
      const inOrder = await run([0, 15, 30], 'one');
      const reversed = await run([30, 15, 0], 'two');
      expect(reversed).to.deep.equal(inOrder);
    });
  });
});
