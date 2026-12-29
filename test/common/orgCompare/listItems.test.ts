import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as listItems from '../../../src/common/orgCompare/listItems.js';
import { createOrgLister, type OrgLister } from '../../../src/common/orgCompare/listItems.js';
import { createRegistry, STANDARD_REGISTRY } from '../../../src/common/orgCompare/metadataRegistry.js';
import type { ItemListing, ListedItem, MetadataPick } from '../../../src/common/orgCompare/types.js';
import { parsePick } from './standardRegistry.js';

type Query = { type: string; folder?: string };

const DESCRIBED_TYPES = ['CustomObject', 'CustomLabels', 'Flow', 'Layout', 'Profile', 'Report', 'StandardValueSet', 'ApexClass'];
const noPause = async () => {};
const listOrgItems = (lister: OrgLister, picks: MetadataPick[], namespace: string | null, sleep?: () => Promise<void>) => listItems.listOrgItems(lister, picks, namespace, STANDARD_REGISTRY, sleep);
const listLocalItems = async (projectDir: string, picks: MetadataPick[]) => listItems.listLocalItems(projectDir, picks, createRegistry(projectDir));
const applyListingRules = (source: ItemListing, target: ItemListing, options: { includeManaged: boolean; projectDir: string | null }) =>
  listItems.applyListingRules(source, target, { ...options, registry: createRegistry(options.projectDir) });

function fakeLister(answer: (query: Query) => any[], overrides: Partial<OrgLister> = {}): OrgLister {
  return {
    describe: async () => DESCRIBED_TYPES,
    list: async ([query]) => answer(query),
    standardValueSets: async () => [],
    ...overrides,
  };
}

function namesOf(listing: ItemListing, type: string): string[] {
  return listing.items.filter((item) => item.type === type).map((item) => item.name).sort();
}

function listingOf(...items: ListedItem[]): ItemListing {
  return { items, failedTypes: new Map(), ignoredCount: 0 };
}

describe('org compare listing of an org', () => {
  it('keeps the error of a type that can not be listed, and lists the others', async () => {
    const lister = fakeLister(({ type }) => {
      if (type === 'Flow') {
        throw new Error('Flow listing refused');
      }
      return [{ fullName: 'Hello' }];
    });
    const listing = await listOrgItems(lister, [parsePick('Flow'), parsePick('ApexClass')], null);
    expect(listing.failedTypes.get('Flow')).to.equal('Flow listing refused');
    expect([...listing.failedTypes.keys()]).to.deep.equal(['Flow']);
    expect(listing.items.map((item) => `${item.type}:${item.name}`)).to.deep.equal(['ApexClass:Hello']);
  });

  it('takes bot versions as not available when the org refuses the type of the bots', async () => {
    const refuse = () => {
      throw new Error('INVALID_TYPE: Cannot use: Bot in this organization');
    };
    const listing = await listOrgItems(fakeLister(refuse, { describe: async () => ['Bot'] }), [parsePick('Bot')], null);
    expect([...listing.unavailableTypes!].sort()).to.deep.equal(['Bot', 'BotVersion']);
  });

  it('lists the reports of each folder, unfiled reports included', async () => {
    const lister = fakeLister(({ type, folder }) => (type === 'ReportFolder' ? [{ fullName: 'Sales' }, { fullName: 'Service' }] : [{ fullName: `${folder}/Weekly` }]));
    const listing = await listOrgItems(lister, [parsePick('Report')], null);
    expect(namesOf(listing, 'Report')).to.deep.equal(['Sales/Weekly', 'Service/Weekly', 'unfiled$public/Weekly']);
    expect(listing.failedTypes.size).to.equal(0);
  });

  it('leaves out the unfiled folders, which are not real items, and keeps what they hold', async () => {
    const lister = fakeLister(({ folder }) => (folder ? [{ fullName: `${folder}/Weekly` }] : [{ fullName: 'Sales' }, { fullName: 'unfiled$public' }]), {
      describe: async () => ['Report', 'Dashboard', 'Document', 'EmailTemplate', 'EmailTemplateFolder'],
    });
    const folderTypes = ['ReportFolder', 'DashboardFolder', 'DocumentFolder', 'EmailFolder', 'EmailTemplateFolder'];
    const listing = await listOrgItems(lister, [parsePick('*')], null);
    for (const folderType of folderTypes) {
      expect(namesOf(listing, folderType), folderType).to.deep.equal(['Sales']);
    }
    expect(namesOf(listing, 'Report')).to.deep.equal(['Sales/Weekly', 'unfiled$public/Weekly']);
  });

  it('fails all reports when one folder, or the list of folders, can not be read', async () => {
    const oneFolderFails = fakeLister(({ type, folder }) => {
      if (folder === 'Service') {
        throw new Error('Folder refused');
      }
      return type === 'ReportFolder' ? [{ fullName: 'Sales' }, { fullName: 'Service' }] : [{ fullName: `${folder}/Weekly` }];
    });
    const foldersFail = fakeLister(({ type }) => {
      if (type === 'ReportFolder') {
        throw new Error('Folders refused');
      }
      return [{ fullName: 'unfiled$public/Weekly' }];
    });
    const withFailedFolder = await listOrgItems(oneFolderFails, [parsePick('Report')], null);
    expect(withFailedFolder.failedTypes.get('Report')).to.contain('Service').and.to.contain('Folder refused');
    expect(withFailedFolder.items, 'a partial list of reports would make the missing ones look absent').to.deep.equal([]);
    const withFailedFolders = await listOrgItems(foldersFail, [parsePick('Report')], null);
    expect(withFailedFolders.failedTypes.get('Report')).to.contain('Folders refused');
    expect(withFailedFolders.items).to.deep.equal([]);
  });

  it('fails a type the org does not know, without listing it', async () => {
    const listedTypes: string[] = [];
    const lister = fakeLister(({ type }) => {
      listedTypes.push(type);
      return [];
    });
    const listing = await listOrgItems(lister, [parsePick('Bot'), parsePick('CustomField'), parsePick('ReportFolder')], null);
    expect([...listing.failedTypes.keys()]).to.have.members(['Bot', 'BotVersion']);
    expect(listedTypes, 'fields are known through objects, and report folders through reports').to.have.members(['CustomField', 'ReportFolder']);
  });

  it('stops when the org can not say which types it knows', async () => {
    const lister = fakeLister(() => [], {
      describe: async () => {
        throw new Error('Session expired');
      },
    });
    let message = '';
    await listOrgItems(lister, [parsePick('Flow')], null).catch((error) => {
      message = error.message;
    });
    expect(message).to.equal('Session expired');
  });

  it('takes standard value sets from their own query, and keeps its error', async () => {
    const picks = [parsePick('StandardValueSet')];
    const listed = await listOrgItems(fakeLister(() => [], { standardValueSets: async () => ['Industry', 'LeadSource'] }), picks, null);
    expect(namesOf(listed, 'StandardValueSet')).to.deep.equal(['Industry', 'LeadSource']);
    const failing = fakeLister(() => [], {
      standardValueSets: async () => {
        throw new Error('Query refused');
      },
    });
    expect((await listOrgItems(failing, picks, null)).failedTypes.get('StandardValueSet')).to.equal('Query refused');
  });

  it('hides the secrets of a listing that failed', async () => {
    const lister = fakeLister(() => {
      throw new Error('Refused force://client:secret:token@acme.my.salesforce.com');
    });
    const reason = (await listOrgItems(lister, [parsePick('Flow')], null)).failedTypes.get('Flow');
    expect(reason).to.contain('Refused').and.not.to.contain('secret');
  });

  it('marks as managed only the items of another namespace', async () => {
    const lister = fakeLister(() => [
      { fullName: 'pkg__Thing__c.Mine__c' },
      { fullName: 'pkg__Thing__c.pkg__Theirs__c', namespacePrefix: 'pkg' },
      { fullName: 'Account.Own__c', namespacePrefix: 'mycompany' },
      { fullName: 'Account.Empty__c', namespacePrefix: '' },
    ]);
    const listing = await listOrgItems(lister, [parsePick('CustomField')], 'mycompany');
    expect(listing.items.filter((item) => item.managed).map((item) => item.name)).to.deep.equal(['pkg__Thing__c.pkg__Theirs__c']);
    expect(listing.items).to.have.length(4);
  });

  it('decodes names, and keeps as is a name that is not valid encoding', async () => {
    const lister = fakeLister(() => [{ fullName: 'Account-Account %28Sales%29 Layout' }, { fullName: 'Account-100% Layout' }]);
    const listing = await listOrgItems(lister, [parsePick('Layout:*(Sales)*'), parsePick('Layout:*100%*')], null);
    expect(namesOf(listing, 'Layout')).to.deep.equal(['Account-100% Layout', 'Account-Account (Sales) Layout']);
  });

  it('lists custom labels one by one, without their container', async () => {
    const lister = fakeLister(({ type }) => [{ fullName: type === 'CustomLabels' ? 'CustomLabels' : 'Welcome' }]);
    const listing = await listOrgItems(lister, [parsePick('CustomLabels')], null);
    expect(listing.items.map((item) => `${item.type}:${item.name}`)).to.deep.equal(['CustomLabel:Welcome']);
  });

  it('keeps the standard items of Salesforce, which come from no package', async () => {
    const lister = fakeLister(() => [{ fullName: 'standard__Sales', namespacePrefix: 'standard' }], { describe: async () => ['CustomApplication'] });
    const listing = await listOrgItems(lister, [parsePick('CustomApplication')], null);
    expect(listing.items.map((item) => item.managed)).to.deep.equal([false]);
  });

  it('does not ask for field translations, which are only stored in the translation of their object', async () => {
    const listedTypes: string[] = [];
    const lister = fakeLister(
      ({ type }) => {
        listedTypes.push(type);
        return [{ fullName: 'Account-fr' }];
      },
      { describe: async () => ['CustomObjectTranslation'] }
    );
    const listing = await listOrgItems(lister, [parsePick('CustomObjectTranslation')], null);
    expect(listedTypes).to.deep.equal(['CustomObjectTranslation']);
    expect(listing.failedTypes.size).to.equal(0);
  });

  it('fails bot versions, which Salesforce does not list, only when the org has a bot', async () => {
    const listBots = async (answerForBot: () => any[], pick: string) => {
      const lister = fakeLister(({ type }) => (type === 'Bot' ? answerForBot() : []), { describe: async () => ['Bot'] });
      return await listOrgItems(lister, [parsePick(pick)], null);
    };
    const withBot = await listBots(() => [{ fullName: 'Helper' }], 'Bot');
    expect(namesOf(withBot, 'Bot')).to.deep.equal(['Helper']);
    expect(withBot.failedTypes.get('BotVersion')).to.contain('does not list');
    const versionsOnly = await listBots(() => [{ fullName: 'Helper' }], 'BotVersion');
    expect(versionsOnly.items).to.deep.equal([]);
    expect([...versionsOnly.failedTypes.keys()]).to.deep.equal(['BotVersion']);
    expect((await listBots(() => [], 'BotVersion')).failedTypes.size).to.equal(0);
    const refused = await listBots(() => {
      throw new Error('Bots refused');
    }, 'BotVersion');
    expect(refused.failedTypes.get('BotVersion')).to.contain('Bots refused');
  });

  it('fails a type when Salesforce lists an item or a folder without a name', async () => {
    const namelessItem = fakeLister(() => [{ fullName: 'Hello' }, { fileName: 'classes/Unknown.cls' }]);
    const items = await listOrgItems(namelessItem, [parsePick('ApexClass')], null);
    expect(items.failedTypes.get('ApexClass')).to.contain('without a name');
    expect(items.items).to.deep.equal([]);
    const namelessFolder = fakeLister(({ type, folder }) => (type === 'ReportFolder' ? [{ fullName: 'Sales' }, {}] : [{ fullName: `${folder}/Weekly` }]));
    const reports = await listOrgItems(namelessFolder, [parsePick('Report')], null);
    expect(reports.failedTypes.get('Report')).to.contain('without a name');
    expect(reports.items).to.deep.equal([]);
  });

  it('asks one type per call, 5 calls at a time at most, and tries again when the org is busy', async () => {
    let running = 0;
    let mostRunning = 0;
    let refused = false;
    const lister = fakeLister(() => [], {
      list: async (queries) => {
        expect(queries).to.have.length(1);
        running++;
        mostRunning = Math.max(mostRunning, running);
        await new Promise((resolve) => setImmediate(resolve));
        running--;
        if (queries[0].type === 'Flow' && !refused) {
          refused = true;
          throw new Error('SERVER_UNAVAILABLE: too busy');
        }
        return [{ fullName: 'Any' }];
      },
    });
    const listing = await listOrgItems(lister, [parsePick('CustomObject'), parsePick('Flow')], null, noPause);
    expect(mostRunning).to.equal(5);
    expect(namesOf(listing, 'Flow')).to.deep.equal(['Any']);
    expect(listing.failedTypes.size).to.equal(0);
  });
});

describe('org compare calls to Salesforce', () => {
  const NOT_AVAILABLE = 'Unable to retrieve file for id 70 (X). This Standard Value Set is either inaccessible or not supported in Metadata API.';

  function fakeConnection(answerOfSet: (name: string) => any[], asked: string[] = []): any {
    return {
      metadata: {
        describe: async (version: string) => ({ metadataObjects: [{ xmlName: `Flow@${version}` }] }),
        list: async (queries: Query[], version: string) => ({ fullName: `${queries[0].type}@${version}` }),
      },
      request: async ({ url }: { url: string }) => {
        asked.push(url);
        const name = /MasterLabel = '(\w+)'/.exec(decodeURIComponent(url))?.[1] ?? '';
        return { records: answerOfSet(name) };
      },
    };
  }

  it('uses the given API version everywhere, and accepts one object instead of a list', async () => {
    const asked: string[] = [];
    const lister = createOrgLister(fakeConnection((name) => [{ MasterLabel: name }], asked), '61.0');
    expect(await lister.describe()).to.deep.equal(['Flow@61.0']);
    expect(await lister.list([{ type: 'Flow' }])).to.deep.equal([{ fullName: 'Flow@61.0' }]);
    expect(await lister.standardValueSets()).to.include('Industry');
    expect(asked.every((url) => url.startsWith('/services/data/v61.0/tooling/query'))).to.equal(true);
  });

  it('leaves out only the standard value sets the org does not have', async () => {
    const lister = createOrgLister(
      fakeConnection((name) => {
        if (name === 'AccountContactMultiRoles') {
          throw new Error(NOT_AVAILABLE);
        }
        return name === 'LeadSource' ? [] : [{ MasterLabel: name }];
      }),
      '66.0'
    );
    const names = await lister.standardValueSets();
    expect(names).to.include('Industry').and.not.include('LeadSource').and.not.include('AccountContactMultiRoles');
  });

  it('fails the standard value sets on any other error, or when none can be read', async () => {
    const messageOf = async (answer: (name: string) => any[]) =>
      createOrgLister(fakeConnection(answer), '66.0')
        .standardValueSets()
        .then(() => 'no error', (error) => error.message);
    const oneFails = await messageOf((name) => {
      if (name === 'Industry') {
        throw new Error('INSUFFICIENT_ACCESS');
      }
      return [{ MasterLabel: name }];
    });
    expect(oneFails).to.contain('Industry').and.to.contain('INSUFFICIENT_ACCESS');
    const allUnavailable = await messageOf(() => {
      throw new Error(NOT_AVAILABLE);
    });
    expect(allUnavailable, 'every org has standard value sets, so an empty list is a failure').to.not.equal('no error');
  });
});

describe('org compare listing of a project', () => {
  let projectDir: string;

  function writeSource(file: string, content: string): void {
    const fullPath = path.join(projectDir, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'org-compare-'));
    writeSource('sfdx-project.json', JSON.stringify({ packageDirectories: [{ path: 'other' }, { path: 'force-app', default: true }] }));
    writeSource('other/main/default/classes/Hello.cls', 'class Hello {}');
    writeSource('other/main/default/classes/Hello.cls-meta.xml', '<ApexClass/>');
    writeSource('force-app/main/default/objects/Account/fields/Tier__c.field-meta.xml', '<CustomField><fullName>Tier__c</fullName></CustomField>');
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('lists the picked items of every package directory, children and decoded names included', async () => {
    writeSource('force-app/main/default/layouts/Account-Account %28Sales%29 Layout.layout-meta.xml', '<Layout/>');
    writeSource('force-app/main/default/labels/CustomLabels.labels-meta.xml', '<CustomLabels><labels><fullName>Welcome</fullName></labels></CustomLabels>');
    const picks = [parsePick('CustomObject:Account'), parsePick('ApexClass'), parsePick('Layout'), parsePick('CustomLabels')];
    const listing = await listLocalItems(projectDir, picks);
    expect(listing.items.map((item) => `${item.type}:${item.name}`)).to.have.members([
      'ApexClass:Hello',
      'CustomField:Account.Tier__c',
      'Layout:Account-Account (Sales) Layout',
      'CustomLabel:Welcome',
    ]);
    expect((await listLocalItems(projectDir, [parsePick('ApexClass')])).items).to.have.length(1);
  });

  it('marks as managed the items whose own name has a namespace', async () => {
    for (const name of ['Mine__c', 'pkg__Theirs__c']) {
      writeSource(`force-app/main/default/objects/pkg__Thing__c/fields/${name}.field-meta.xml`, `<CustomField><fullName>${name}</fullName></CustomField>`);
    }
    for (const name of ['pkg__Thing__c-My Layout', 'pkg__Thing__c-pkg__Their Layout']) {
      writeSource(`force-app/main/default/layouts/${name}.layout-meta.xml`, '<Layout/>');
    }
    writeSource('force-app/main/default/applications/standard__Sales.app-meta.xml', '<CustomApplication/>');
    writeSource('force-app/main/default/reports/pkg__Sales/Mine.report-meta.xml', '<Report/>');
    const listing = await listLocalItems(projectDir, [parsePick('*')]);
    expect(listing.items.filter((item) => item.managed).map((item) => item.name)).to.have.members(['pkg__Thing__c.pkg__Theirs__c', 'pkg__Thing__c-pkg__Their Layout']);
    expect(listing.items.map((item) => item.name)).to.include.members(['pkg__Thing__c.Mine__c', 'pkg__Thing__c-My Layout', 'pkg__Sales/Mine', 'standard__Sales']);
  });

  it('stops when a package directory is missing', async () => {
    fs.rmSync(path.join(projectDir, 'other'), { recursive: true });
    let failed = false;
    await listLocalItems(projectDir, [parsePick('ApexClass')]).catch(() => {
      failed = true;
    });
    expect(failed, 'its items would look absent from the project').to.equal(true);
  });

  const writeBundles = () => {
    writeSource('force-app/main/default/lwc/foo/foo.js', 'export default 1;');
    writeSource('force-app/main/default/lwc/foo/foo.js-meta.xml', '<LightningComponentBundle/>');
    writeSource('force-app/main/default/lwc/foo/__tests__/foo.test.js', '');
    writeSource('force-app/main/default/aura/bar/bar.cmp', '<aura:component/>');
    writeSource('force-app/main/default/aura/bar/bar.cmp-meta.xml', '<AuraDefinitionBundle/>');
  };
  const bundlePicks = ['LightningComponentBundle', 'AuraDefinitionBundle', 'ApexClass'].map(parsePick);

  it('leaves out the ignored bundles that are still on disk, and counts each once', async () => {
    writeBundles();
    writeSource('.forceignore', '**/lwc/foo/**\n**/aura/bar/**\n');
    const source = await listLocalItems(projectDir, bundlePicks);
    expect(source.items.map((item) => item.name)).to.deep.equal(['Hello']);
    expect(source.failedTypes.size).to.equal(0);
    expect(source.ignoredCount).to.equal(2);
    expect((await listLocalItems(projectDir, [parsePick('ApexClass')])).ignoredCount, 'only picked items are counted').to.equal(0);
    const names: Record<string, string> = { LightningComponentBundle: 'foo', AuraDefinitionBundle: 'bar', ApexClass: 'Hello' };
    const lister = fakeLister(({ type }) => [{ fullName: names[type] }], { describe: async () => Object.keys(names) });
    const target = await listOrgItems(lister, bundlePicks, null);
    const result = applyListingRules(source, target, { includeManaged: false, projectDir });
    expect(result.target.items.map((item) => item.name)).to.deep.equal(['Hello']);
    expect(result.source.ignoredCount + result.target.ignoredCount).to.equal(2);
  });

  it('drops from the org an item ignored at its real place in the project', async () => {
    writeSource('.forceignore', 'other/**/Hello.cls*\n');
    const source = await listLocalItems(projectDir, bundlePicks);
    const target = listingOf({ type: 'ApexClass', name: 'Hello', managed: false, fileName: 'classes/Hello.cls' });
    const result = applyListingRules(source, target, { includeManaged: false, projectDir });
    expect(result.target.items).to.deep.equal([]);
    expect(result.source.ignoredCount + result.target.ignoredCount).to.equal(1);
  });

  it('keeps a bundle when only some of its files are ignored', async () => {
    writeBundles();
    writeSource('.forceignore', '**/__tests__/**\n');
    const listing = await listLocalItems(projectDir, bundlePicks);
    expect(listing.items.map((item) => item.name)).to.have.members(['foo', 'bar', 'Hello']);
    expect(listing.ignoredCount).to.equal(0);
  });

  it('fails the type of a broken bundle or class, and only when that type is picked', async () => {
    writeBundles();
    fs.rmSync(path.join(projectDir, 'force-app/main/default/lwc/foo/foo.js-meta.xml'));
    writeSource('force-app/main/default/classes/Alone.cls', 'class Alone {}');
    const listing = await listLocalItems(projectDir, bundlePicks);
    expect(listing.failedTypes.get('LightningComponentBundle')).to.contain(path.join('lwc', 'foo')).and.to.contain('-meta.xml');
    expect(listing.failedTypes.get('ApexClass')).to.contain('Alone.cls').and.to.contain('-meta.xml');
    expect(listing.items.map((item) => item.name)).to.deep.equal(['bar']);
    expect((await listLocalItems(projectDir, [parsePick('AuraDefinitionBundle')])).failedTypes.size).to.equal(0);
  });

  it('does not take a file inside a static resource for a page without its -meta.xml file', async () => {
    writeSource('force-app/main/default/staticresources/site.resource-meta.xml', '<StaticResource><contentType>application/zip</contentType></StaticResource>');
    writeSource('force-app/main/default/staticresources/site/pages/index.page', 'any text');
    const listing = await listLocalItems(projectDir, [parsePick('ApexPage'), parsePick('StaticResource')]);
    expect([...listing.failedTypes.keys()], 'the pages of the project were not read').to.deep.equal([]);
    expect(listing.items.map((item) => item.name)).to.deep.equal(['site']);
  });

  it('fails only the types a broken file holds, and names the file', async () => {
    writeSource('force-app/main/default/labels/CustomLabels.labels-meta.xml', '<CustomLabels><labels><fullName>Welcome</fullName></lab');
    const listing = await listLocalItems(projectDir, [parsePick('CustomLabels'), parsePick('ApexClass')]);
    expect([...listing.failedTypes.keys()]).to.deep.equal(['CustomLabel']);
    expect(listing.failedTypes.get('CustomLabel')).to.contain('CustomLabels.labels-meta.xml');
    expect(listing.items.map((item) => item.name)).to.deep.equal(['Hello']);
  });

  const label = (name: string) => `<labels><fullName>${name}</fullName></labels>`;
  const malformedLabels: Record<string, string> = {
    'merge conflict markers': `<CustomLabels>${label('A')}\n<<<<<<< HEAD\n${label('B')}\n=======\n>>>>>>> main\n${label('C')}</CustomLabels>`,
    'an unclosed label': `<CustomLabels>${label('A')}<labels><fullName>B</fullName>${label('C')}</CustomLabels>`,
    'a cut between two labels': `<CustomLabels>${label('A')}${label('B')}`,
    'no content': '',
    'only spaces': ' \n',
    'another root tag': `<Labels>${label('A')}</Labels>`,
  };
  for (const [problem, content] of Object.entries(malformedLabels)) {
    it(`fails the labels when their file has ${problem}`, async () => {
      writeSource('force-app/main/default/labels/CustomLabels.labels-meta.xml', content);
      const listing = await listLocalItems(projectDir, [parsePick('CustomLabels'), parsePick('ApexClass')]);
      expect(listing.failedTypes.get('CustomLabel'), 'the labels that were not read would look absent from the project').to.contain('CustomLabels.labels-meta.xml');
      expect(listing.items.map((item) => item.name)).to.deep.equal(['Hello']);
    });
  }

  it('leaves out an ignored field without its object, and the ignored object without its other fields', async () => {
    writeSource('force-app/main/default/objects/Account/fields/Kept__c.field-meta.xml', '<CustomField><fullName>Kept__c</fullName></CustomField>');
    writeSource('force-app/main/default/objects/Obj__c/Obj__c.object-meta.xml', '<CustomObject/>');
    writeSource('force-app/main/default/objects/Obj__c/fields/Kept__c.field-meta.xml', '<CustomField><fullName>Kept__c</fullName></CustomField>');
    writeSource('.forceignore', '**/Tier__c.field-meta.xml\n**/Obj__c.object-meta.xml\n');
    const listing = await listLocalItems(projectDir, [parsePick('CustomObject')]);
    expect(listing.ignoredItems?.map((item) => `${item.type}:${item.name}`)).to.have.members(['CustomField:Account.Tier__c', 'CustomObject:Obj__c']);
    expect(listing.items.map((item) => item.name)).to.have.members(['Account.Kept__c', 'Obj__c.Kept__c']);
  });

  it('stops when a class file is missing, instead of leaving the class out', async () => {
    fs.rmSync(path.join(projectDir, 'other/main/default/classes/Hello.cls'));
    let message = '';
    await listLocalItems(projectDir, bundlePicks).catch((error) => {
      message = error.message;
    });
    expect(message).to.contain('Hello.cls-meta.xml');
  });

  it('does not count a bundle deleted from the project whose folder still holds a hidden file', async () => {
    writeSource('.forceignore', '**/something/**\n');
    writeSource('force-app/main/default/lwc/gone/.DS_Store', '');
    const listing = await listLocalItems(projectDir, bundlePicks);
    expect(listing.items.map((item) => item.name)).to.deep.equal(['Hello']);
    expect(listing.ignoredCount).to.equal(0);
  });

  it('drops and counts the org items the project ignores', async () => {
    writeSource('.forceignore', '**/profiles/**\n**/Secret.flow-meta.xml\n**/Old.flow\nforce-app/**/Hello.cls\n**/standardValueSets/**\n');
    const lister = fakeLister(({ type }) => {
      const files: Record<string, string[]> = {
        Profile: ['unpackaged/profiles/Admin.profile'],
        Flow: ['flows/Secret.flow', 'flows/Old.flow', 'flows/Kept.flow'],
        ApexClass: ['classes/Hello.cls'],
      };
      return (files[type] ?? []).map((fileName) => ({ fullName: path.parse(fileName).name, fileName }));
    }, { standardValueSets: async () => ['Industry'] });
    const picks = ['Profile', 'Flow', 'ApexClass', 'StandardValueSet'].map(parsePick);
    const source = await listLocalItems(projectDir, picks);
    const target = await listOrgItems(lister, picks, null);
    const result = applyListingRules(source, target, { includeManaged: false, projectDir });
    expect(result.target.items.map((item) => item.name), 'Hello is tracked in another folder that is not ignored').to.have.members(['Kept', 'Hello']);
    expect(result.target.ignoredCount).to.equal(4);
    expect(applyListingRules(source, target, { includeManaged: false, projectDir: null }).target.ignoredCount).to.equal(0);
  });
});

describe('org compare ignored items stored in folders', () => {
  const ORG_ITEMS: Record<string, any[]> = {
    CustomObject: [
      { fullName: 'Account', fileName: 'objects/Account.object' },
      { fullName: 'Obj__c', fileName: 'objects/Obj__c.object' },
    ],
    CustomField: [
      { fullName: 'Account.Tier__c', fileName: 'objects/Account.object' },
      { fullName: 'Account.Kept__c', fileName: 'objects/Account.object' },
      { fullName: 'Obj__c.Tier__c', fileName: 'objects/Obj__c.object' },
    ],
    ListView: [{ fullName: 'Account.Mine', fileName: 'objects/Account.object' }],
    LightningComponentBundle: [{ fullName: 'foo', fileName: 'lwc/foo' }],
    AuraDefinitionBundle: [{ fullName: 'foo', fileName: 'aura/foo' }],
    DigitalExperienceBundle: [{ fullName: 'site/shop', fileName: 'digitalExperiences/site/shop' }],
    DigitalExperience: [{ fullName: 'site/shop.sfdc_cms__view/home', fileName: 'digitalExperiences/site/shop' }],
  };

  async function droppedBy(...patterns: string[]): Promise<string[]> {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'org-compare-'));
    try {
      fs.mkdirSync(path.join(projectDir, 'force-app'));
      fs.writeFileSync(path.join(projectDir, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }] }));
      fs.writeFileSync(path.join(projectDir, '.forceignore'), patterns.join('\n'));
      const picks = ['CustomObject', 'LightningComponentBundle', 'AuraDefinitionBundle', 'DigitalExperienceBundle'].map(parsePick);
      const lister = fakeLister(({ type }) => ORG_ITEMS[type] ?? [], { describe: async () => picks.map((pick) => pick.type) });
      const target = await listOrgItems(lister, picks, null);
      const result = applyListingRules(listingOf(), target, { includeManaged: false, projectDir });
      const dropped = target.items.filter((item) => !result.target.items.includes(item)).map((item) => `${item.type}:${item.name}`);
      expect(result.target.ignoredCount, 'every dropped item is counted').to.equal(dropped.length);
      return dropped;
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  }

  it('tests a child on the path of its own source file', async () => {
    expect(await droppedBy('**/objects/Account/fields/Tier__c.field-meta.xml')).to.deep.equal(['CustomField:Account.Tier__c']);
    expect(await droppedBy('**/Account/listViews/**')).to.deep.equal(['ListView:Account.Mine']);
  });

  it('drops an object with its children when its folder is ignored', async () => {
    expect(await droppedBy('**/objects/Obj__c/**')).to.have.members(['CustomObject:Obj__c', 'CustomField:Obj__c.Tier__c']);
  });

  it('drops a bundle when its folder is ignored', async () => {
    expect(await droppedBy('**/lwc/foo/**')).to.deep.equal(['LightningComponentBundle:foo']);
    expect(await droppedBy('**/aura/foo/**')).to.deep.equal(['AuraDefinitionBundle:foo']);
    expect(await droppedBy('**/digitalExperiences/site/shop/**')).to.have.members(['DigitalExperienceBundle:site/shop', 'DigitalExperience:site/shop.sfdc_cms__view/home']);
    expect(await droppedBy('**/shop/sfdc_cms__view/**')).to.deep.equal(['DigitalExperience:site/shop.sfdc_cms__view/home']);
  });

  it('keeps a bundle when only some of its files are ignored', async () => {
    expect(await droppedBy('**/lwc/foo/__tests__/**', '**/lwc/**/*.test.js', '**/__tests__/**', '**/lwc/jsconfig.json', '**/lwc/foo/*.xml', '**/lwc/**/*.xml')).to.deep.equal([]);
  });
});

describe('org compare listing rules', () => {
  const managed: ListedItem = { type: 'ApexClass', name: 'Shared', managed: true };
  const unmanaged: ListedItem = { type: 'ApexClass', name: 'Shared', managed: false };
  const own: ListedItem = { type: 'ApexClass', name: 'Own', managed: false };

  it('removes from both sides an item managed on one side, and counts it once', () => {
    const result = applyListingRules(listingOf(managed, own), listingOf(unmanaged, own), { includeManaged: false, projectDir: null });
    expect(result.source.items).to.deep.equal([own]);
    expect(result.target.items).to.deep.equal([own]);
    expect(result.managedCount).to.equal(1);
  });

  it('counts an item of a package that the project ignores only once', () => {
    const source = { ...listingOf(), ignoredCount: 1, ignoredItems: [managed] };
    const result = applyListingRules(source, listingOf(managed), { includeManaged: false, projectDir: null });
    expect([result.source.ignoredCount, result.target.ignoredCount, result.managedCount]).to.deep.equal([1, 0, 0]);
  });

  it('keeps managed items when asked, and always keeps the listing errors', () => {
    const target = { ...listingOf(unmanaged), failedTypes: new Map([['Flow', 'refused']]) };
    const result = applyListingRules(listingOf(managed), target, { includeManaged: true, projectDir: null });
    expect(result.source.items).to.deep.equal([managed]);
    expect(result.managedCount).to.equal(0);
    expect(result.target.failedTypes.get('Flow')).to.equal('refused');
  });
});
