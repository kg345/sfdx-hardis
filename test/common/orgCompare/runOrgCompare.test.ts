import { MetadataResolver } from '@salesforce/source-deploy-retrieve';
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { inspect } from 'util';
import type { SfError } from '@salesforce/core';
import { SfCommandError } from '../../../node_modules/@salesforce/sf-plugins-core/lib/SfCommandError.js';
import { runOrgCompare, type ConnectedOrg, type OrgCompareDependencies } from '../../../src/common/orgCompare/runOrgCompare.js';
import type { CompareItem, CompareResult } from '../../../src/common/orgCompare/types.js';
import { normalizeKey } from '../../../src/common/utils/orgCompareUtils.js';
import { inLanguage } from './inLanguage.js';
import { parsePick } from './standardRegistry.js';

type Files = Record<string, string>;

interface FakeOrg {
  orgId: string;
  maxApiVersion?: string;
  namespace?: string;
  describedTypes?: string[];
  // Keys such as "Flow:Onboarding"
  listed?: string[];
  files?: Files;
  // What a full read returns, by type and by the name Salesforce expects
  permissions?: Record<string, Record<string, unknown>>;
  readError?: string;
  // Names the full read says nothing about
  unanswered?: string[];
  listingError?: string;
  // Names that come from a managed package
  managed?: string[];
}

const TEMP_VARIABLES = ['TMPDIR', 'TMP', 'TEMP'];
const ACCESS_PICKS = ['Profile', 'PermissionSet'];
const DESCRIBED_TYPES = ['CustomObject', 'Flow', 'Profile', 'PermissionSet', 'ApexClass'];
const xml = (root: string, body = '') => `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="http://soap.sforce.com/2006/04/metadata">${body}</${root}>\n`;
const flow = (name: string, label = name): Files => ({ [`flows/${name}.flow-meta.xml`]: xml('Flow', `<label>${label}</label>`) });
const customField = (name: string): Files => ({ [`objects/Account/fields/${name}.field-meta.xml`]: xml('CustomField', `<fullName>${name}</fullName><label>${name}</label>`) });
const fieldAccess = (field: string, editable: boolean) => ({ field, readable: true, editable });
const fieldAccessXml = (field: string, editable: boolean) =>
  `<fieldPermissions><editable>${editable}</editable><field>${field}</field><readable>true</readable></fieldPermissions>`;

function find(result: CompareResult, type: string, name: string): CompareItem {
  const item = result.items.find((candidate) => candidate.type === type && candidate.name === name);
  expect(item, `${type} ${name} is not in the results`).to.not.equal(undefined);
  return item as CompareItem;
}

describe('org compare run', () => {
  let tempDir: string;
  let previousDir: string;
  const previousTemp = TEMP_VARIABLES.map((name) => process.env[name]);

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'org-compare-run-')));
    previousDir = process.cwd();
    // A run deletes the old folders of other runs: the real ones must stay out of reach
    fs.mkdirSync(path.join(tempDir, 'temp'));
    TEMP_VARIABLES.forEach((name) => (process.env[name] = path.join(tempDir, 'temp')));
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

  function writeFiles(folder: string, files: Files): string {
    const root = path.join(tempDir, folder);
    fs.mkdirSync(root, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
    return root;
  }

  function openProject(files: Files, projectOptions: Record<string, unknown> = {}): string {
    const project = { packageDirectories: [{ path: 'force-app', default: true }], ...projectOptions };
    const root = writeFiles('project', { 'sfdx-project.json': JSON.stringify(project), ...files });
    project.packageDirectories.forEach((directory) => fs.mkdirSync(path.join(root, directory.path), { recursive: true }));
    process.chdir(root);
    return root;
  }

  function fakeConnection(org: FakeOrg) {
    const connection: any = {
      version: '1.0',
      setApiVersion: (version: string) => {
        connection.version = version;
      },
      readVersions: [] as string[],
      metadata: {
        read: async (type: string, names: string[]) => {
          connection.readVersions.push(connection.version);
          if (org.readError) {
            throw new Error(org.readError);
          }
          return names.filter((name) => !org.unanswered?.includes(name)).map((name) => {
            const found = org.permissions?.[`${type}:${decodeURIComponent(name)}`];
            return found ? { fullName: name, ...found } : { fieldPermissions: [] };
          });
        },
      },
    };
    return connection;
  }

  function fakeDependencies(orgs: Record<string, FakeOrg>) {
    const calls = { listerVersions: [] as string[], readers: [] as Parameters<OrgCompareDependencies['createReader']>[0][], connections: {} as Record<string, any> };
    const orgOf = new Map<unknown, FakeOrg>();
    const dependencies: Partial<OrgCompareDependencies> = {
      connect: async (alias): Promise<ConnectedOrg> => {
        const org = orgs[alias];
        const connection = fakeConnection(org);
        orgOf.set(connection, org);
        calls.connections[alias] = connection;
        return { username: `${alias}@example.com`, orgId: org.orgId, namespace: org.namespace ?? null, maxApiVersion: org.maxApiVersion ?? '68.0', connection };
      },
      createLister: (connection, apiVersion) => {
        const org = orgOf.get(connection) as FakeOrg;
        calls.listerVersions.push(apiVersion);
        return {
          describe: async () => {
            if (org.listingError) {
              throw new Error(org.listingError);
            }
            return org.describedTypes ?? DESCRIBED_TYPES;
          },
          list: async ([{ type }]) => {
            const names = (org.listed ?? []).filter((key) => key.startsWith(`${type}:`)).map((key) => key.slice(type.length + 1));
            return names.map((name) => ({ fullName: encodeURIComponent(name).replace(/%20/g, ' '), namespacePrefix: org.managed?.includes(name) ? 'other' : org.namespace }));
          },
          standardValueSets: async () => [],
        };
      },
      createReader: (options) => {
        calls.readers.push(options);
        const root = writeFiles(path.basename(path.dirname(options.runDir)) + options.label, orgs[options.label].files ?? {});
        const components = fs.readdirSync(root).length > 0 ? new MetadataResolver().getComponentsFromPath(root) : [];
        const returnedKeys = new Set(components.flatMap((component) => [component, ...component.getChildren()]).map((component) => normalizeKey(component.type.name, component.fullName)));
        return {
          label: options.label,
          read: async (content) => {
            const askedKeys = Object.entries(content).flatMap(([type, names]) => names.map((name) => normalizeKey(type, name)));
            return { components, notFound: new Set(askedKeys.filter((key) => !returnedKeys.has(key))), problem: null };
          },
        };
      },
    };
    return { dependencies, calls };
  }

  async function run(orgs: Record<string, FakeOrg>, picks: string[], options: { fromProject?: boolean; includeSame?: boolean; includeManaged?: boolean } = {}) {
    const { dependencies, calls } = fakeDependencies(orgs);
    const result = await runOrgCompare({
      sourceOrg: options.fromProject ? null : 'dev1',
      targetOrg: 'uat',
      picks: picks.map(parsePick),
      includeManaged: options.includeManaged ?? false,
      includeSame: options.includeSame ?? false,
      commandThis: {},
      dependencies,
    });
    return { result, calls };
  }

  async function failureOf(promise: Promise<unknown>): Promise<SfError> {
    try {
      await promise;
    } catch (error) {
      return error as SfError;
    }
    throw new Error('The comparison did not stop with an error');
  }

  const errorOf = async (promise: Promise<unknown>) => (await failureOf(promise)).message;

  const profileOrg = (orgId: string, permissions: FakeOrg['permissions'], fields: Partial<FakeOrg> = {}): FakeOrg => ({
    orgId,
    permissions,
    listed: Object.keys(permissions ?? {}),
    ...fields,
  });

  it('lists the items by type and name, whatever the order the orgs give them in', async () => {
    const dev1 = profileOrg('1', { 'Profile:Sales': { custom: 'true' }, 'Profile:Admin': { custom: 'true' } }, { listed: ['Profile:Sales', 'Profile:Admin', 'Flow:Second', 'Flow:First', 'ApexClass:Hello'] });
    const { result } = await run({ dev1, uat: { orgId: '2' } }, ['Profile', 'Flow', 'ApexClass']);
    expect(result.items.map((item) => `${item.type}:${item.name}`)).to.deep.equal(['ApexClass:Hello', 'Flow:First', 'Flow:Second', 'Profile:Admin', 'Profile:Sales']);
  });

  it('reads the profiles while the other items are retrieved', async () => {
    const org = (orgId: string) => profileOrg(orgId, { 'Profile:Sales': { custom: 'true' } }, { listed: ['Profile:Sales', 'Flow:Mine'], files: flow('Mine') });
    const { dependencies, calls } = fakeDependencies({ dev1: org('1'), uat: org('2') });
    const createReader = dependencies.createReader!;
    const readsDuringRetrieve: number[] = [];
    dependencies.createReader = (options) => {
      const reader = createReader(options);
      const read: typeof reader.read = async (content) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        readsDuringRetrieve.push(calls.connections[options.label].readVersions.length);
        return await reader.read(content);
      };
      return { ...reader, read };
    };
    const picks = ['Flow', 'Profile'].map(parsePick);
    const result = await runOrgCompare({ sourceOrg: 'dev1', targetOrg: 'uat', picks, includeManaged: false, includeSame: false, commandThis: {}, dependencies });
    expect(readsDuringRetrieve).to.deep.equal([1, 1]);
    expect(result.summary.same).to.equal(2);
  });

  describe('setup', () => {
    it('uses the lower API version of the two orgs everywhere', async () => {
      const permissions = { 'Profile:Sales': { custom: 'true' } };
      const orgs = { dev1: profileOrg('1', permissions, { maxApiVersion: '68.0' }), uat: profileOrg('2', permissions, { maxApiVersion: '67.0' }) };
      const { calls } = await run(orgs, ['Flow', 'Profile']);
      expect(calls.listerVersions).to.deep.equal(['67.0', '67.0']);
      expect(calls.readers.map((reader) => reader.apiVersion)).to.deep.equal(['67.0', '67.0']);
      expect([...calls.connections.dev1.readVersions, ...calls.connections.uat.readVersions]).to.deep.equal(['67.0', '67.0']);
    });

    it('compares the versions as numbers, and ignores the one of the environment', async () => {
      const previousVersion = process.env.SFDX_API_VERSION;
      process.env.SFDX_API_VERSION = '50.0';
      try {
        const { calls } = await run({ dev1: { orgId: '1', maxApiVersion: '100.0' }, uat: { orgId: '2', maxApiVersion: '99.0' } }, ['Flow']);
        expect(calls.listerVersions).to.deep.equal(['99.0', '99.0']);
      } finally {
        if (previousVersion === undefined) {
          delete process.env.SFDX_API_VERSION;
        } else {
          process.env.SFDX_API_VERSION = previousVersion;
        }
      }
    });

    it('uses the version of the org when the source is the project', async () => {
      const projectDir = openProject({}, { sourceApiVersion: '60.0' });
      const { calls } = await run({ uat: { orgId: '2', maxApiVersion: '67.0' } }, ['Flow'], { fromProject: true });
      expect(calls.listerVersions).to.deep.equal(['67.0']);
      expect(calls.readers.map(({ apiVersion, localProjectDir }) => ({ apiVersion, localProjectDir }))).to.deep.equal([{ apiVersion: '67.0', localProjectDir: projectDir }]);
    });

    it('refuses to compare an org with itself', async () => {
      const { message, name, data } = await failureOf(run({ dev1: { orgId: '1' }, uat: { orgId: '1' } }, ['Flow']));
      expect([name, data]).to.deep.equal(['OrgCompareSameOrg', { source: 'dev1', target: 'uat' }]);
      expect(message).to.contain('dev1').and.to.contain('uat').and.to.contain('same org');
    });

    it('asks for picks before it connects', async () => {
      const { dependencies, calls } = fakeDependencies({ dev1: { orgId: '1' }, uat: { orgId: '2' } });
      const { message, name } = await failureOf(runOrgCompare({ sourceOrg: 'dev1', targetOrg: 'uat', picks: [], includeManaged: false, includeSame: false, commandThis: {}, dependencies }));
      expect(message).to.contain('Pick');
      expect(name).to.equal('OrgCompareNothingPicked');
      expect(calls.connections, 'an org was connected without any pick').to.deep.equal({});
    });

    it('names the org and the login command when an org can not be reached', async () => {
      const { dependencies } = fakeDependencies({ dev1: { orgId: '1' } });
      const connect: OrgCompareDependencies['connect'] = async (alias) => {
        if (alias === 'uat') {
          throw new Error('expired access/refresh token');
        }
        return dependencies.connect!(alias);
      };
      const options = { sourceOrg: 'dev1', targetOrg: 'uat', picks: [parsePick('Flow')], includeManaged: false, includeSame: false, commandThis: {} };
      const message = await errorOf(runOrgCompare({ ...options, dependencies: { ...dependencies, connect } }));
      expect(message).to.contain('expired access/refresh token').and.to.contain('sf org login web --alias uat');
    });

    it('tells the screen which side needs a new login, in the JSON of the error', async () => {
      for (const [side, org] of [['source', 'dev1'], ['target', 'uat']]) {
        const { dependencies } = fakeDependencies({ dev1: { orgId: '1' }, uat: { orgId: '2' } });
        const connect: OrgCompareDependencies['connect'] = async (alias) => {
          if (alias === org) {
            throw new Error('expired access/refresh token');
          }
          return dependencies.connect!(alias);
        };
        const options = { sourceOrg: 'dev1', targetOrg: 'uat', picks: [parsePick('Flow')], includeManaged: false, includeSame: false, commandThis: {} };
        const failure = await failureOf(runOrgCompare({ ...options, dependencies: { ...dependencies, connect } }));
        const { name, code, data } = SfCommandError.from(failure, 'hardis:org:compare').toJson() as any;
        expect({ name, code, data }).to.deep.equal({ name: 'OrgCompareLoginFailed', code: 'OrgCompareLoginFailed', data: { side, org } });
      }
    });

    it('says which side could not be listed', async () => {
      const { message, name, data } = await failureOf(run({ dev1: { orgId: '1' }, uat: { orgId: '2', listingError: 'Service unavailable' } }, ['Flow']));
      expect([name, data]).to.deep.equal(['OrgCompareListingFailed', { side: 'target', org: 'uat' }]);
      expect(message).to.contain('uat').and.to.contain('Service unavailable').and.not.to.contain('dev1');
    });

    it('hides the secrets of an error, also in what --json prints', async () => {
      const original = new Error('Refused force://client:secret:token@acme.my.salesforce.com');
      const { dependencies } = fakeDependencies({ dev1: { orgId: '1' }, uat: { orgId: '2', listingError: original.message } });
      const options = { sourceOrg: 'dev1', targetOrg: 'uat', picks: [parsePick('Flow')], includeManaged: false, includeSame: false, commandThis: {} };
      const refuse = async () => {
        throw original;
      };
      const failures = [await failureOf(runOrgCompare({ ...options, dependencies: { ...dependencies, connect: refuse } })), await failureOf(runOrgCompare({ ...options, dependencies }))];
      for (const failure of failures) {
        expect(failure.message).to.contain('Refused').and.not.to.contain('secret');
        const { message, cause, stack } = SfCommandError.from(failure, 'hardis:org:compare').toJson() as unknown as Record<string, string>;
        for (const [field, text] of Object.entries({ message, cause, stack, ownCause: inspect(failure.cause) })) {
          expect(text, `${field} shows a secret or lost the message`).to.contain('Refused').and.not.to.contain('secret');
        }
      }
    });

    it('explains a failure that is not an Error object', async () => {
      const refuse = async () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw 'socket closed';
      };
      const { dependencies } = fakeDependencies({ dev1: { orgId: '1' }, uat: { orgId: '2' } });
      const options = { sourceOrg: 'dev1', targetOrg: 'uat', picks: [parsePick('Flow')], includeManaged: false, includeSame: false, commandThis: {} };
      const failure = await failureOf(runOrgCompare({ ...options, dependencies: { ...dependencies, connect: refuse } }));
      expect(failure.message).to.contain('Could not connect to dev1: socket closed');
      expect((failure.cause as Error).message).to.equal('socket closed');
    });

    it('keeps the retrieved files in a new folder of the system temporary folder', async () => {
      const orgs = { dev1: { orgId: '1' }, uat: { orgId: '2' } };
      const folders = [...(await run(orgs, ['Flow'])).calls.readers, ...(await run(orgs, ['Flow'])).calls.readers].map((reader) => reader.runDir);
      expect(folders.every((folder) => folder.startsWith(os.tmpdir() + path.sep)), folders.join(', ')).to.equal(true);
      expect(new Set(folders).size, 'two reads share a folder').to.equal(4);
    });
  });

  describe('progress', () => {
    const previousFile = process.env.SFDX_HARDIS_PROGRESS_FILE;

    afterEach(() => {
      if (previousFile === undefined) {
        delete process.env.SFDX_HARDIS_PROGRESS_FILE;
      } else {
        process.env.SFDX_HARDIS_PROGRESS_FILE = previousFile;
      }
    });

    async function progressOf(check: () => Promise<unknown>): Promise<string[][]> {
      const file = path.join(tempDir, 'progress.jsonl');
      fs.rmSync(file, { force: true });
      process.env.SFDX_HARDIS_PROGRESS_FILE = file;
      await check();
      const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split('\n') : [];
      return lines.map((line) => JSON.parse(line)).map(({ step, message }) => [step, message]);
    }

    it('tells each step to the screen', async () => {
      const permissions = { 'Profile:Sales': { custom: 'true' } };
      const orgs = { dev1: profileOrg('1', permissions), uat: profileOrg('2', permissions) };
      expect(await progressOf(() => run(orgs, ['Profile']))).to.deep.equal([
        ['connecting', 'Connecting to dev1 and uat'],
        ['listingSource', 'Listing the metadata in dev1'],
        ['listingTarget', 'Listing the metadata in uat'],
        ['itemsFoundSource', 'Items found in dev1: 1'],
        ['itemsFoundTarget', 'Items found in uat: 1'],
        ['readingAccess', 'Reading whole profiles and permission sets: 1'],
        ['comparing', 'Retrieving and comparing the items'],
      ]);
    });

    it('counts the batches when there are several', async () => {
      const listed = Array.from({ length: 2501 }, (_value, index) => `Flow:F${index}`);
      const steps = await progressOf(() => run({ dev1: { orgId: '1', listed }, uat: { orgId: '2', listed } }, ['Flow']));
      expect(steps.filter(([step]) => step === 'comparing').map(([, message]) => message)).to.deep.equal([
        'Retrieving and comparing the items',
        ...[1, 2, 3, 4].map((batch) => `Retrieving and comparing the items: batch ${batch} of 4`),
      ]);
    });

    it('leaves out what is not done, in the language of the user', async () => {
      openProject({});
      const steps = await progressOf(() => inLanguage('fr', () => run({ uat: { orgId: '2' } }, ['Flow'], { fromProject: true })));
      expect(steps.map(([step]) => step)).to.deep.equal(['connecting', 'listingSource', 'listingTarget', 'itemsFoundSource', 'itemsFoundTarget', 'comparing']);
      expect(steps[0][1], 'nothing connects to a project').to.equal('Connexion à uat');
      expect(steps[1][1]).to.contain('votre projet');
    });
  });

  describe('results', () => {
    const shared = { ...flow('Same'), ...flow('Kept') };
    const flowOrgs = {
      dev1: { orgId: '1', listed: ['Flow:Same', 'Flow:Kept', 'Flow:Mine'], files: { ...shared, ...flow('Mine') } },
      uat: { orgId: '2', listed: ['Flow:Same', 'Flow:Kept'], files: { ...shared, ...flow('Kept', 'Renamed') } },
    };

    it('counts every item, and lists the identical ones only on request', async () => {
      const { result } = await run(flowOrgs, ['Flow']);
      expect(result.summary).to.deep.equal({ added: 1, changed: 1, removed: 0, same: 1, notCompared: 0 });
      expect(result.items.map((item) => item.name)).to.have.members(['Kept', 'Mine']);
      const withSame = (await run(flowOrgs, ['Flow'], { includeSame: true })).result;
      expect(withSame.summary).to.deep.equal(result.summary);
      expect(withSame.items.map((item) => item.name)).to.have.members(['Same', 'Kept', 'Mine']);
    });

    it('names both sides, and explains each item and each difference', async () => {
      const { result } = await run(flowOrgs, ['Flow']);
      expect([result.source, result.target]).to.deep.equal([
        { kind: 'org', label: 'dev1' },
        { kind: 'org', label: 'uat' },
      ]);
      expect(find(result, 'Flow', 'Mine').description).to.equal('Only in dev1');
      const changed = find(result, 'Flow', 'Kept');
      expect(changed.description).to.equal('Label: Kept in dev1, Renamed in uat');
      expect(changed.details.map((detail) => detail.description)).to.deep.equal(['Label: Kept in dev1, Renamed in uat']);
    });

    it('gives the screen every word it shows: the type, the group, the result and the values of a difference', async () => {
      const orgs = {
        dev1: profileOrg('1', { 'Profile:Sales': { fieldPermissions: [fieldAccess('Account.Rating', true)] } }, { listed: ['Profile:Sales', 'Flow:Mine', 'CustomField:Account.Tier__c'], files: { ...flow('Mine'), ...customField('Tier__c') } }),
        uat: profileOrg('2', { 'Profile:Sales': { fieldPermissions: [fieldAccess('Account.Rating', false)] } }),
      };
      const { result } = await inLanguage('fr', () => run(orgs, ['Profile', 'Flow', 'CustomField']));
      const words = result.items.map(({ type, typeLabel, group, statusLabel, detailCount }) => [type, typeLabel, group, statusLabel, detailCount]);
      expect(words).to.deep.equal([
        ['CustomField', 'Champ', 'objects', 'Uniquement dans dev1', 0],
        ['Flow', 'Flow', 'automation', 'Uniquement dans dev1', 0],
        ['Profile', 'Profil', 'access', 'Différent', 1],
      ]);
      const alone = await run(orgs, ['Profile']);
      const sales = find(alone.result, 'Profile', 'Sales');
      expect(sales.files).to.deep.equal([{ source: sales.sourceFile, target: sales.targetFile }]);
      const [{ source, target, sourceText, targetText }] = sales.details;
      expect({ source, target, sourceText, targetText }).to.deep.equal({ source: 'read, edit', target: 'read', sourceText: 'read and edit', targetText: 'read' });
    });

    it('gives the full number of differences when only the first 20 are listed', async () => {
      const settings = (value: string) => xml('Flow', Array.from({ length: 25 }, (_value, index) => `<setting${index}>${value}</setting${index}>`).join(''));
      const org = (orgId: string, value: string): FakeOrg => ({ orgId, listed: ['Flow:Big'], files: { 'flows/Big.flow-meta.xml': settings(value) } });
      const { result } = await run({ dev1: org('1', 'a'), uat: org('2', 'b') }, ['Flow']);
      const big = find(result, 'Flow', 'Big');
      expect([big.details.length, big.detailCount]).to.deep.equal([20, 25]);
    });

    it('counts in detailCount what belongs in the details, and apart the access to items that were not picked', async () => {
      const org = (orgId: string, editable: boolean) =>
        profileOrg(orgId, {
          'Profile:Both': { custom: String(editable), fieldPermissions: ['Account.A__c', 'Account.B__c', 'Account.C__c'].map((field) => fieldAccess(field, editable)) },
          'Profile:OnlyUnlisted': { fieldPermissions: [fieldAccess('Account.A__c', editable)] },
        });
      const { result } = await run({ dev1: org('1', true), uat: org('2', false) }, ['Profile:Both', 'Profile:OnlyUnlisted', 'Flow']);
      const counts = result.items.map(({ name, status, details, detailCount, unlistedEntries }) => [name, status, details.length, detailCount, unlistedEntries]);
      expect(counts).to.deep.equal([
        ['Both', 'changed', 1, 1, 3],
        ['OnlyUnlisted', 'changed', 0, 0, 1],
      ]);
    });

    it('gives the one file to open of a profile or permission set that only one side has', async () => {
      const permissions = { 'Profile:Sales': { custom: 'true' }, 'PermissionSet:Support': { label: 'Support' } };
      const [org, empty] = [(orgId: string) => profileOrg(orgId, permissions), (orgId: string): FakeOrg => ({ orgId })];
      const onlyInSource = (await run({ dev1: org('1'), uat: empty('2') }, ['Profile', 'PermissionSet'])).result.items;
      const onlyInTarget = (await run({ dev1: empty('1'), uat: org('2') }, ['Profile', 'PermissionSet'])).result.items;
      expect(onlyInSource.map(({ status, files }) => [status, files])).to.deep.equal(onlyInSource.map(({ sourceFile }) => ['added', [{ source: sourceFile, target: null }]]));
      expect(onlyInTarget.map(({ status, files }) => [status, files])).to.deep.equal(onlyInTarget.map(({ targetFile }) => ['removed', [{ source: null, target: targetFile }]]));
      expect([...onlyInSource.map((item) => item.sourceFile), ...onlyInTarget.map((item) => item.targetFile)].filter((file) => file && fs.existsSync(file))).to.have.lengthOf(4);
    });

    it('calls the project "your project"', async () => {
      openProject({ 'force-app/flows/Mine.flow-meta.xml': flow('Mine')['flows/Mine.flow-meta.xml'] });
      const { result } = await run({ uat: { orgId: '2' } }, ['Flow'], { fromProject: true });
      expect(result.source).to.deep.equal({ kind: 'local', label: 'your project' });
      expect(find(result, 'Flow', 'Mine').description).to.equal('Only in your project');
    });
  });

  describe('warnings', () => {
    const listed = ['CustomObject:Account', 'CustomField:Account.Tier__c', 'Profile:Sales'];
    const orgs = { dev1: { orgId: '1', listed }, uat: { orgId: '2', listed } };
    const warningsOf = async (...picks: string[]) => (await run(orgs, picks)).result.warnings;

    it('gives each warning a code and all its names, so that the screen can offer its own action', async () => {
      const picks = Array.from({ length: 25 }, (_value, index) => `Flow:Nope${index}`);
      const { result } = await run({ dev1: { orgId: '1', listed: ['Flow:other__Pay'], managed: ['other__Pay'] }, uat: { orgId: '2' } }, ['ApexClass', 'Profile', 'Flow:other__Pay', ...picks]);
      const [access, notFound] = [result.warnings.find((text) => text.includes('PermissionSet')), result.warnings.find((text) => text.includes('Nope0'))];
      expect(result.warningDetails).to.have.deep.members([
        { code: 'OrgCompareAccessNotCompared', message: access, names: ['PermissionSet'] },
        { code: 'OrgComparePicksManaged', message: 'Picks left out because they belong to a managed package: Flow:other__Pay', names: ['Flow:other__Pay'] },
        { code: 'OrgComparePicksNotFound', message: notFound, names: picks },
        { code: 'OrgCompareItemsManaged', message: 'Items of installed packages left out: 1. To compare them, add --include-managed' },
      ]);
      expect(result.warnings, 'a count that the terminal already shows was repeated as a warning').to.have.lengthOf(3);
    });

    it('says that access was not compared, and what to add', async () => {
      const warning = (types: string) => `Access to the fields, objects and code you picked was not fully compared. To compare it, also pick: ${types}`;
      expect(await warningsOf('CustomObject:Account')).to.deep.equal([warning('Profile, PermissionSet')]);
      expect(await warningsOf('ApexClass', 'Profile')).to.deep.equal([warning('PermissionSet')]);
      expect(await warningsOf('CustomObject:Account', 'Profile:Sales', 'PermissionSet')).to.deep.equal([]);
      expect(await warningsOf('Flow')).to.deep.equal([]);
    });

    it('says that standard fields were not compared when fields are picked without their object', async () => {
      const warning = (picks: string) => `Standard fields were not compared. To compare them, also pick: ${picks}`;
      expect(await warningsOf('CustomField:Account.*', ...ACCESS_PICKS)).to.deep.equal([warning('CustomObject:Account')]);
      expect(await warningsOf('CustomField:Account.Industry', 'CustomField:Case.*', ...ACCESS_PICKS)).to.deep.equal([warning('CustomObject:Account, CustomObject:Case')]);
      expect(await warningsOf('CustomField', ...ACCESS_PICKS)).to.deep.equal([warning('CustomObject')]);
      expect(await warningsOf('CustomField:Account.*', 'CustomObject:Account', ...ACCESS_PICKS)).to.deep.equal([]);
      expect(await warningsOf('CustomField:Account.Tier__c', ...ACCESS_PICKS), 'a custom field was picked by its name').to.deep.equal([]);
    });

    describe('access that only the org gives', () => {
      const profileXml = (body = '') => xml('Profile', `<custom>true</custom>${body}`);
      const right = (name: string) => ({ name, enabled: 'true' });
      const openProfiles = (names: string[], body = '') => openProject(Object.fromEntries(names.map((name) => [`force-app/profiles/${name}.profile-meta.xml`, profileXml(body)])));
      const orgWith = (names: string[], userPermissions: unknown[]) => ({ uat: profileOrg('2', Object.fromEntries(names.map((name) => [`Profile:${name}`, { custom: 'true', userPermissions }]))) });

      it('is a warning, although nothing that was picked is left out', async () => {
        openProfiles(['Sales']);
        const { result } = await run(orgWith(['Sales'], [right('ModifyAllData'), right('ViewSetup')]), ['Profile'], { fromProject: true });
        const message = 'In uat, some profiles have access or settings that are not in your project: 2. Profiles to check: Sales';
        expect(result.warnings).to.deep.equal([message]);
        expect(result.warningDetails).to.deep.equal([{ code: 'OrgCompareAccessNotInProject', message, names: ['Sales'] }]);
        expect([result.items, result.summary.same, result.allPicksCompared]).to.deep.equal([[], 1, true]);
      });

      it('names five profiles, then counts the others, and gives every name to the screen', async () => {
        const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
        openProfiles(names);
        const { result } = await run(orgWith(names, [right('ModifyAllData')]), ['Profile'], { fromProject: true });
        expect(result.warnings).to.deep.equal(['In uat, some profiles have access or settings that are not in your project: 7. Profiles to check: A, B, C, D, E, ... (+2)']);
        expect(result.warningDetails[0].names).to.deep.equal(names);
      });

      it('is also told in the sentence of a profile that differs for another reason', async () => {
        openProfiles(['Sales'], '<description>Mine</description>');
        const { result } = await run(orgWith(['Sales'], [right('ModifyAllData')]), ['Profile'], { fromProject: true });
        const sales = find(result, 'Profile', 'Sales');
        expect(sales.status).to.equal('changed');
        expect(sales.description).to.match(/^Description: .*\. Also, uat gives 1 access that is not in your project$/);
        expect(result.warningDetails.map(({ code }) => code)).to.deep.equal(['OrgCompareAccessNotInProject']);
      });

      it('gives no warning when the org has nothing more, nor between two orgs', async () => {
        openProfiles(['Sales']);
        expect((await run(orgWith(['Sales'], []), ['Profile'], { fromProject: true })).result.warnings).to.deep.equal([]);
        const { uat } = orgWith(['Sales'], [right('ModifyAllData')]);
        const dev1 = profileOrg('1', { 'Profile:Sales': { custom: 'true' } });
        expect((await run({ dev1, uat }, ['Profile'])).result.warnings).to.deep.equal([]);
      });
    });

    const sales = { ...profileOrg('1', { 'Profile:Sales': { custom: 'true' } }) };

    it('names a pick that matches nothing, so that a typing mistake does not look like no difference', async () => {
      const { result } = await run({ dev1: sales, uat: { ...sales, orgId: '2' } }, ['Profile:Sales', 'Profile:Slaes', 'Flow:Nope', 'Flow:Nothing*']);
      expect(result.warnings).to.deep.equal(['Nothing was found for these picks. Check their names: Profile:Slaes, Flow:Nope, Flow:Nothing*']);
    });

    it('takes the labels as a match for the container that manifests name', async () => {
      const org = { listed: ['CustomLabel:Hello'], describedTypes: ['CustomLabels'] };
      const { result } = await run({ dev1: { orgId: '1', ...org }, uat: { orgId: '2', ...org } }, ['CustomLabels:CustomLabels']);
      expect(result.warnings).to.deep.equal([]);
    });

    it('says why a pick was left out instead of not found', async () => {
      const managed = { listed: ['Flow:other__Pay'], managed: ['other__Pay'] };
      const { result } = await run({ dev1: { orgId: '1', ...managed }, uat: { orgId: '2', ...managed } }, ['Flow:other__Pay']);
      expect(result.warnings).to.deep.equal(['Picks left out because they belong to a managed package: Flow:other__Pay']);
      const flows = { ...flow('Mine'), ...flow('Theirs') };
      const files = { 'force-app/main/default/flows/Mine.flow-meta.xml': flows['flows/Mine.flow-meta.xml'], '.forceignore': '**/flows/**' };
      openProject(files);
      const local = await run({ uat: { orgId: '2', listed: ['Flow:Mine', 'Flow:Theirs'], files: flows } }, ['Flow:Mine', 'Flow:Theirs'], { fromProject: true });
      expect(local.result.warnings).to.deep.equal(['Picks left out because of the .forceignore file: Flow:Mine, Flow:Theirs']);
    });

    it('blames .forceignore for the items of a package that it leaves out, as --include-managed would not bring them back', async () => {
      const flows = flow('other__Pay');
      openProject({ 'force-app/main/default/flows/other__Pay.flow-meta.xml': Object.values(flows)[0], '.forceignore': '**/flows/**' });
      const uat = { orgId: '2', listed: ['Flow:other__Pay'], managed: ['other__Pay'], files: flows };
      for (const includeManaged of [true, false]) {
        const { result } = await run({ uat }, ['Flow:other__Pay'], { fromProject: true, includeManaged });
        expect(result.warnings).to.deep.equal(['Picks left out because of the .forceignore file: Flow:other__Pay']);
        const wholeType = await run({ uat }, ['Flow'], { fromProject: true, includeManaged });
        expect(wholeType.result.warnings, 'a whole type').to.deep.equal([]);
        expect(wholeType.result.ignoredCount).to.equal(1);
      }
    });

    it('blames .forceignore for an item of a package that only the target org has', async () => {
      openProject({ 'force-app/main/default/classes/Mine.cls': '', '.forceignore': '**/flows/**' });
      const uat = { orgId: '2', listed: ['Flow:other__Pay'], managed: ['other__Pay'], files: flow('other__Pay') };
      for (const includeManaged of [true, false]) {
        const { result } = await run({ uat }, ['Flow:other__Pay'], { fromProject: true, includeManaged });
        expect(result.warnings).to.deep.equal(['Picks left out because of the .forceignore file: Flow:other__Pay']);
        expect([result.ignoredCount, result.managedCount], 'an item is counted once, as ignored').to.deep.equal([1, 0]);
      }
    });

    it('names a type once when everything and the type itself are picked', async () => {
      const managed = { listed: ['Flow:other__Pay'], managed: ['other__Pay'], describedTypes: ['Flow'] };
      const { result } = await run({ dev1: { orgId: '1', ...managed }, uat: { orgId: '2', ...managed } }, ['*', 'Flow', 'Flow']);
      expect(result.warnings.filter((warning) => warning.includes('managed package'))).to.deep.equal(['Picks left out because they belong to a managed package: Flow']);
    });

    it('says that the object of a package was left out, although a field of the customer on it was compared', async () => {
      const object = 'objects/other__Deal__c/';
      const files = {
        [`${object}other__Deal__c.object-meta.xml`]: xml('CustomObject', '<label>Deal</label>'),
        [`${object}fields/Mine__c.field-meta.xml`]: xml('CustomField', '<fullName>Mine__c</fullName><label>Mine</label>'),
      };
      const org = { listed: ['CustomObject:other__Deal__c', 'CustomField:other__Deal__c.Mine__c'], managed: ['other__Deal__c'], files };
      const { result } = await run({ dev1: { orgId: '1', ...org }, uat: { orgId: '2', ...org } }, ['CustomObject:other__Deal__c', ...ACCESS_PICKS]);
      expect(result.summary.same, 'the field of the customer was not compared').to.equal(1);
      expect(result.warnings).to.deep.equal(['Picks left out because they belong to a managed package: CustomObject:other__Deal__c']);
      expect(result.allPicksCompared).to.equal(false);
    });

    it('does not ask to check the name of an object that is there but holds nothing of the picked type', async () => {
      const org = { listed: ['CustomObject:My__c'], files: { 'objects/My__c/My__c.object-meta.xml': xml('CustomObject', '<label>My</label>') } };
      const orgsWithObject = { dev1: { orgId: '1', ...org }, uat: { orgId: '2', ...org } };
      const { result } = await run(orgsWithObject, ['CustomObject:My__c', 'CustomField:My__c.*', ...ACCESS_PICKS]);
      expect(result.warnings).to.deep.equal([]);
      expect(result.allPicksCompared).to.equal(true);
      const withoutObject = await run(orgsWithObject, ['ValidationRule:My__c.*', ...ACCESS_PICKS]);
      expect(withoutObject.result.warnings).to.deep.equal(['Nothing was found inside these items. They may hold nothing of this type, or have another name: ValidationRule:My__c.*']);
      expect(withoutObject.result.allPicksCompared, 'nothing proves that the name is right').to.equal(false);
    });

    it('suggests to pick the content of a folder when only a name without folder is given', async () => {
      const org = { describedTypes: ['Report', 'Document'], listed: ['ReportFolder:Sales', 'Report:Sales/Weekly'] };
      const { result } = await run({ dev1: { orgId: '1', ...org }, uat: { orgId: '2', ...org } }, ['Report:Sales', 'Document:Logos', 'Report:Sales/Nope']);
      expect(result.warnings).to.deep.equal([
        'Nothing was found under these names. If they are folders, pick what they hold: Report:Sales/*, Document:Logos/*',
        'Nothing was found for these picks. Check their names: Report:Sales/Nope',
      ]);
    });

    it('says that the type of a pick could not be listed instead of not found', async () => {
      const { result } = await run({ dev1: { orgId: '1' }, uat: { orgId: '2', describedTypes: ['Bot'] } }, ['Flow:Mine']);
      expect(result.warnings).to.deep.equal(['Picks not compared because their type could not be listed: Flow:Mine']);
    });

    it('finds a picked standard field inside its object', async () => {
      const account = { listed: ['CustomObject:Account'], files: { 'objects/Account/Account.object-meta.xml': xml('CustomObject', '<label>Account</label>'), ...customField('Industry') } };
      const picks = ['CustomObject:Account', 'CustomField:Account.Industry', 'CustomField:Account.Industri', ...ACCESS_PICKS];
      const { result } = await run({ dev1: { orgId: '1', ...account }, uat: { orgId: '2', ...account } }, picks);
      expect(result.warnings).to.deep.equal(['Nothing was found for these picks. Check their names: CustomField:Account.Industri']);
    });

    it('does not say that a standard field was not found when the project does not track it', async () => {
      openProject({});
      const account = { listed: ['CustomObject:Account'], files: { 'objects/Account/Account.object-meta.xml': xml('CustomObject', '<label>Account</label>'), ...customField('Industry') } };
      const { result } = await run({ uat: { orgId: '2', ...account } }, ['CustomObject:Account', 'CustomField:Account.Industry', ...ACCESS_PICKS], { fromProject: true });
      expect(result.warnings).to.deep.equal(['Standard fields not compared because your project does not have them: CustomField:Account.Industry']);
    });

    it('counts the types that neither org supports, when everything was picked', async () => {
      const { result } = await run({ dev1: { orgId: '1' }, uat: { orgId: '2', describedTypes: ['CustomObject', 'Profile', 'PermissionSet', 'ApexClass'] } }, ['*']);
      expect(result.items.map((item) => `${item.type}:${item.status}`)).to.deep.equal(['Flow:notCompared']);
      expect(result.warnings).to.have.lengthOf(1);
      expect(result.warnings[0]).to.match(/^Metadata types left out because they are not available: \d+$/);
    });

    it('names a type that neither org supports, and gives no row for it', async () => {
      const { result } = await run(orgs, ['Bot']);
      expect(result.items).to.deep.equal([]);
      expect(result.warnings).to.deep.equal(['Metadata types left out because they are not available: Bot, BotVersion']);
    });
  });

  it('never drops in silence a pick of a type that it does not know', async () => {
    const { dependencies } = fakeDependencies({ dev1: { orgId: '1' }, uat: { orgId: '2' } });
    const picks = [{ type: 'Flow', pattern: '*' }, { type: 'Flowww', pattern: '*' }, { type: 'Nope', pattern: 'Mine' }];
    const result = await runOrgCompare({ sourceOrg: 'dev1', targetOrg: 'uat', picks, includeManaged: false, includeSame: false, commandThis: {}, dependencies });
    expect(result.warnings).to.deep.equal(['Picks not compared because their metadata type is unknown: Flowww, Nope:Mine']);
    expect(result.allPicksCompared).to.equal(false);
  });

  it('never drops in silence a type of the package.xml that has no member', async () => {
    const { dependencies } = fakeDependencies({ dev1: { orgId: '1' }, uat: { orgId: '2' } });
    const result = await runOrgCompare({ sourceOrg: 'dev1', targetOrg: 'uat', picks: [parsePick('ApexClass:Hello*')], typesWithoutMembers: ['Flow'], includeManaged: false, includeSame: false, commandThis: {}, dependencies });
    const warning = result.warningDetails.find(({ code }) => code === 'OrgCompareManifestTypesWithoutMembers');
    expect(warning).to.deep.equal({
      code: 'OrgCompareManifestTypesWithoutMembers',
      message: 'Nothing is picked for these types of the package.xml, which list no member: Flow. To compare all their items, give them the member *',
      names: ['Flow'],
    });
    expect(result.allPicksCompared).to.equal(false);
  });

  describe('whether everything picked was compared', () => {
    const files = { ...flow('Mine'), ...customField('Tier__c') };
    const listed = ['Flow:Mine', 'CustomField:Account.Tier__c'];
    const orgs = { dev1: { orgId: '1', listed, files }, uat: { orgId: '2', listed, files } };
    const areAllCompared = async (...picks: string[]) => (await run(orgs, picks)).result.allPicksCompared;

    it('is true when every pick was compared, even when the access to them was not', async () => {
      expect(await areAllCompared('Flow:Mine', 'Flow')).to.equal(true);
      const { result } = await run(orgs, ['CustomField:Account.Tier__c']);
      expect(result.warnings, 'the advice about access is missing').to.have.lengthOf(1);
      expect(result.allPicksCompared).to.equal(true);
    });

    it('is false when a pick was not found, or can only be compared inside another item', async () => {
      expect(await areAllCompared('Flow:Mine', 'Flow:Typo'), 'a misspelled pick').to.equal(false);
      expect(await areAllCompared('Flow:Mine', 'CustomField:Account.Rating', ...ACCESS_PICKS), 'a standard field without its object').to.equal(false);
      expect(await areAllCompared('Flow:Mine', 'CustomFieldTranslation'), 'the translation of a field without its object').to.equal(false);
    });

    it('is false when a name pattern matches nothing', async () => {
      const { result } = await run(orgs, ['Flow:Mine', 'Flow:Invocie*', 'Report:Sales/*', 'ApexClass', 'Flow:Mi*', ...ACCESS_PICKS]);
      expect(result.warnings).to.deep.equal([
        'Nothing was found for these picks. Check their names: Flow:Invocie*',
        'Metadata types left out because they are not available: Report',
      ]);
      expect(result.allPicksCompared).to.equal(false);
    });

    it('is true when a whole type is empty on both sides', async () => {
      const { result } = await run(orgs, ['Flow', 'ApexClass', ...ACCESS_PICKS]);
      expect(result.warnings).to.deep.equal([]);
      expect(result.allPicksCompared).to.equal(true);
    });

    const withPackage = (...managed: string[]) => {
      const org = { listed: [...listed, ...managed], managed: managed.map((key) => key.split(':')[1]), files };
      return { dev1: { orgId: '1', ...org }, uat: { orgId: '2', ...org } };
    };
    const managedWarning = (picks: string) => `Picks left out because they belong to a managed package: ${picks}`;

    it('is false when everything a pick matches belongs to a package', async () => {
      const packaged = withPackage('Flow:other__Pay', 'ApexClass:other__Tool');
      for (const [pick, text] of [['Flow:other__*', 'Flow:other__*'], ['ApexClass', 'ApexClass']]) {
        const { result } = await run(packaged, ['Flow:Mine', pick, ...ACCESS_PICKS]);
        expect(result.warnings).to.deep.equal([managedWarning(text)]);
        expect(result.allPicksCompared, pick).to.equal(false);
        expect(result.managedCount).to.equal(1);
      }
      const everything = await run(packaged, ['*']);
      expect(everything.result.warnings, 'a type that only packages use looks compared when everything is picked').to.include(managedWarning('ApexClass'));
    });

    it('stays true when a whole type has items of a package next to compared ones, which are counted once', async () => {
      const packaged = withPackage('Flow:other__Pay', 'CustomField:Account.other__Fee__c');
      const { result } = await run(packaged, ['Flow', 'CustomField:Account.*', 'CustomObject:Account', ...ACCESS_PICKS]);
      expect(result.warnings).to.deep.equal([]);
      expect(result.managedCount, 'the flow and the field of the package').to.equal(2);
      expect(result.allPicksCompared).to.equal(true);
    });

    it('is false when the matches of a pattern are all ignored', async () => {
      const flows = flow('Mine');
      openProject({ 'force-app/main/default/flows/Mine.flow-meta.xml': flows['flows/Mine.flow-meta.xml'], '.forceignore': '**/flows/**' });
      const { result } = await run({ uat: { orgId: '2', listed: ['Flow:Mine'], files: flows } }, ['Flow:Mi*'], { fromProject: true });
      expect(result.warnings).to.deep.equal(['Picks left out because of the .forceignore file: Flow:Mi*']);
      expect(result.allPicksCompared).to.equal(false);
    });

    it('is false when the project holds only the fields of a picked object', async () => {
      const field = customField('Tier__c');
      openProject({ 'force-app/main/default/objects/Account/fields/Tier__c.field-meta.xml': Object.values(field)[0] });
      const account = { 'objects/Account/Account.object-meta.xml': xml('CustomObject', '<label>Account</label>'), ...field };
      const { result } = await run({ uat: { orgId: '2', listed: ['CustomObject:Account', 'CustomField:Account.Tier__c'], files: account } }, ['CustomObject', ...ACCESS_PICKS], { fromProject: true });
      expect(result.summary).to.deep.include({ same: 1, removed: 0, notCompared: 0 });
      expect(result.warnings).to.deep.equal(['Not compared because your project holds only their fields or other parts: CustomObject:Account']);
      expect(result.allPicksCompared).to.equal(false);
    });

    it('is false when an item could not be compared', async () => {
      const { result } = await run({ dev1: orgs.dev1, uat: { ...orgs.uat, files: {} } }, ['Flow:Mine']);
      expect(result.summary.notCompared).to.equal(1);
      expect(result.allPicksCompared).to.equal(false);
    });

    it('is false when .forceignore leaves out items of a picked type', async () => {
      const both = { ...flow('Mine'), ...flow('Theirs') };
      const projectFiles = Object.fromEntries(Object.entries(both).map(([file, content]) => [`force-app/main/default/${file}`, content]));
      openProject({ ...projectFiles, '.forceignore': '**/Theirs.flow-meta.xml' });
      const { result } = await run({ uat: { orgId: '2', listed: ['Flow:Mine', 'Flow:Theirs'], files: both } }, ['Flow'], { fromProject: true });
      expect(result.summary).to.deep.include({ same: 1, notCompared: 0 });
      expect(result.allPicksCompared).to.equal(false);
    });
  });

  describe('picks that only exist inside another item', () => {
    const translations = { listed: ['CustomObjectTranslation:Account-fr'], describedTypes: ['CustomObjectTranslation'] };
    const orgs = { dev1: { orgId: '1', ...translations }, uat: { orgId: '2', ...translations } };
    const insideWarning = (picks: string) => `Some picks can only be compared with the item that holds them. Pick instead: ${picks}`;

    it('names what to pick to compare the translations of fields', async () => {
      expect((await run(orgs, ['CustomFieldTranslation'])).result.warnings).to.deep.equal([insideWarning('CustomObjectTranslation')]);
      expect((await run(orgs, ['CustomFieldTranslation:Account-fr.Tier__c'])).result.warnings).to.deep.equal([insideWarning('CustomObjectTranslation:Account-fr')]);
    });

    it('says nothing when the item that holds them was picked too', async () => {
      expect((await run(orgs, ['CustomFieldTranslation', 'CustomObjectTranslation'])).result.warnings).to.deep.equal([]);
    });
  });

  describe('profiles and permission sets', () => {
    it('explains the entries that differ', async () => {
      const orgs = {
        dev1: profileOrg('1', { 'Profile:Sales': { fieldPermissions: [fieldAccess('Account.Rating', true)] } }),
        uat: profileOrg('2', { 'Profile:Sales': { fieldPermissions: [fieldAccess('Account.Rating', false)] } }),
      };
      const sales = find((await run(orgs, ['Profile'])).result, 'Profile', 'Sales');
      expect(sales.description).to.equal('Sales can read and edit Account.Rating in dev1, but only read it in uat');
      expect(sales.details.map((detail) => detail.description)).to.deep.equal([sales.description]);
      expect([sales.sourceFile, sales.targetFile].every((file) => file && fs.existsSync(file)), 'a file to open is missing').to.equal(true);
    });

    it('reports a profile on one side only when the other org answers that it does not have it', async () => {
      const mine = profileOrg('1', { 'Profile:Mine': { custom: 'true' } });
      const theirs = profileOrg('2', { 'Profile:Theirs': { custom: 'true' } });
      const { result } = await run({ dev1: mine, uat: theirs }, ['Profile']);
      expect(result.items.map((item) => `${item.name}:${item.status}`)).to.have.members(['Mine:added', 'Theirs:removed']);
    });

    it('does not compare a profile when a side can not read it', async () => {
      const permissions = { 'Profile:Mine': { custom: 'true' } };
      const uat = { orgId: '2', readError: 'INSUFFICIENT_ACCESS' };
      const { result } = await run({ dev1: profileOrg('1', permissions), uat }, ['Profile']);
      expect(find(result, 'Profile', 'Mine').status, 'a failed read was taken for an absence').to.equal('notCompared');
      expect(find(result, 'Profile', 'Mine').reason).to.equal('uat: INSUFFICIENT_ACCESS');
    });

    it('hides the secrets of a read that failed', async () => {
      const uat = { orgId: '2', readError: 'Refused force://client:secret:token@acme.my.salesforce.com' };
      const { result } = await run({ dev1: profileOrg('1', { 'Profile:Mine': { custom: 'true' } }), uat }, ['Profile']);
      expect(find(result, 'Profile', 'Mine').reason).to.contain('Refused').and.not.to.contain('secret');
    });

    it('names the side of every problem when neither side gives the profile', async () => {
      const uat = { orgId: '2', readError: 'INSUFFICIENT_ACCESS' };
      const { result } = await run({ dev1: { orgId: '1', listed: ['Profile:Mine'] }, uat }, ['Profile']);
      expect(find(result, 'Profile', 'Mine').reason).to.equal('dev1: Salesforce lists this item, but does not return it: look at it in Setup, or where it is used\nuat: INSUFFICIENT_ACCESS');
    });

    it('does not read the profiles when a side could not list them', async () => {
      const dev1 = profileOrg('1', { 'Profile:Mine': { custom: 'true' } });
      const { result } = await run({ dev1, uat: { orgId: '2', describedTypes: ['Flow'] } }, ['Profile']);
      expect(result.items.map((item) => `${item.name}:${item.status}`)).to.deep.equal(['*:notCompared']);
    });

    it('does not compare a profile that is listed but not returned', async () => {
      const permissions = { 'Profile:Mine': { custom: 'true' } };
      const { result } = await run({ dev1: profileOrg('1', permissions), uat: { orgId: '2', listed: ['Profile:Mine'] } }, ['Profile']);
      expect(find(result, 'Profile', 'Mine').status).to.equal('notCompared');
      expect(find(result, 'Profile', 'Mine').reason).to.contain('uat').and.to.contain('Salesforce lists this item');
    });

    it('reads a profile whose name holds special characters', async () => {
      const permissions = { 'Profile:Custom: Sales/Work.com': { custom: 'true' }, 'Profile:Sales (EMEA) R&D 100%': { custom: 'true' } };
      const { result } = await run({ dev1: profileOrg('1', permissions), uat: profileOrg('2', permissions) }, ['Profile']);
      expect(result.summary).to.deep.equal({ added: 0, changed: 0, removed: 0, same: 2, notCompared: 0 });
    });

    it('takes the namespace of an org off the names of its full read', async () => {
      const access = (prefix: string) => ({
        label: 'Sales',
        fieldPermissions: [fieldAccess(`Account.${prefix}Tier__c`, true), fieldAccess(`${prefix}Deal__c.${prefix}Level__c`, true)],
        objectPermissions: [{ object: `${prefix}Deal__c`, allowRead: true }],
      });
      const orgs = {
        dev1: profileOrg('1', { 'PermissionSet:acme__Sales': access('acme__') }, { namespace: 'acme', listed: ['PermissionSet:Sales'] }),
        uat: profileOrg('2', { 'PermissionSet:Sales': access('') }),
      };
      const { result } = await run(orgs, ['PermissionSet'], { includeSame: true });
      expect(result.items.map((item) => `${item.name}:${item.status}`)).to.deep.equal(['Sales:same']);
    });

    it('takes the namespace off the pages, agents and external credentials of an entry', async () => {
      const profile = (prefix: string) => ({
        agentAccesses: [{ agentName: `${prefix}Helper`, enabled: 'true' }],
        externalCredentialPrincipalAccesses: [{ enabled: 'true', externalCredentialPrincipal: `${prefix}Billing-${prefix}Admin` }],
        profileActionOverrides: [{ actionName: 'View', content: `${prefix}Deal_Page`, formFactor: 'Large', pageOrSobjectType: `${prefix}Deal__c`, type: 'Flexipage' }],
      });
      const orgs = { dev1: profileOrg('1', { 'Profile:Sales': profile('acme__') }, { namespace: 'acme' }), uat: profileOrg('2', { 'Profile:Sales': profile('') }) };
      const sales = (await run(orgs, ['Profile'], { includeSame: true })).result.items[0];
      expect(sales.details, 'a name still holds the namespace').to.deep.equal([]);
      expect(sales.status).to.equal('same');
    });

    const tierOrgs = () => {
      const access = { fieldPermissions: [fieldAccess('Account.Tier__c', true)] };
      return {
        dev1: profileOrg('1', { 'Profile:Sales': access, 'Profile:Support': access, 'PermissionSet:Sales': { label: 'Sales', ...access } }, {
          listed: ['Profile:Sales', 'Profile:Support', 'PermissionSet:Sales', 'CustomField:Account.Tier__c'],
          files: customField('Tier__c'),
        }),
        uat: profileOrg('2', { 'Profile:Sales': { custom: 'true' }, 'Profile:Support': {}, 'PermissionSet:Sales': { label: 'Sales' } }),
      };
    };

    it('attaches the access to an item of one side to that item', async () => {
      const { result } = await run(tierOrgs(), ['CustomField:Account.Tier__c', 'Profile:Support', 'PermissionSet'], { includeSame: true });
      const tier = find(result, 'CustomField', 'Account.Tier__c');
      expect(tier.accessChanges).to.equal(2);
      expect(tier.accessChangedIn).to.have.deep.members([
        { type: 'Profile', name: 'Support' },
        { type: 'PermissionSet', name: 'Sales' },
      ]);
      expect(tier.description).to.equal('Only in dev1. 2 profiles or permission sets can use it');
      expect(find(result, 'Profile', 'Support').status).to.equal('same');
    });

    const TIER = 'CustomField:Account.Tier__c';
    const tierAccess = { fieldPermissions: [fieldAccess('Account.Tier__c', true)] };
    const holders = (...names: string[]) => names.map((name) => ({ type: 'Profile', name }));
    const tierOf = (result: CompareResult) => find(result, 'CustomField', 'Account.Tier__c');
    const withTier = (orgId: string, permissions: FakeOrg['permissions'], fields: Partial<FakeOrg> = {}) =>
      profileOrg(orgId, permissions, { listed: [TIER, ...Object.keys(permissions ?? {})], files: customField('Tier__c'), ...fields });

    it('counts the access through a profile that is itself on one side only', async () => {
      const both = await run({ dev1: withTier('1', { 'Profile:Sales': tierAccess, 'Profile:New': tierAccess }), uat: profileOrg('2', { 'Profile:Sales': {} }) }, [TIER, ...ACCESS_PICKS]);
      expect(tierOf(both.result).accessChangedIn).to.have.deep.members(holders('Sales', 'New'));
      expect(tierOf(both.result).accessChanges).to.equal(2);
      const onlyNew = await run({ dev1: withTier('1', { 'Profile:New': tierAccess, 'Profile:Other': { custom: 'true' } }), uat: { orgId: '2' } }, [TIER, ...ACCESS_PICKS]);
      expect(tierOf(onlyNew.result).description).to.equal('Only in dev1. 1 profile or permission set can use it');
      const removed = await run({ dev1: { orgId: '1' }, uat: withTier('2', { 'Profile:Old': tierAccess }) }, [TIER, ...ACCESS_PICKS]);
      expect(tierOf(removed.result).accessChangedIn).to.deep.equal(holders('Old'));
      expect(removed.result.warnings).to.deep.equal([]);
    });

    it('counts the access through a profile that only the side of the item could read', async () => {
      const uat = profileOrg('2', { 'Profile:Sales': {} }, { unanswered: ['Sales'] });
      const { result } = await run({ dev1: withTier('1', { 'Profile:Sales': tierAccess }), uat }, [TIER, ...ACCESS_PICKS]);
      expect(find(result, 'Profile', 'Sales').status).to.equal('notCompared');
      expect(tierOf(result).accessChangedIn).to.deep.equal(holders('Sales'));
      expect(result.warnings).to.deep.equal([]);
    });

    const unknownAccess = (names: string) => `Items on one side only may have more access than shown: these profiles and permission sets could not be read: ${names}`;

    it('warns that access is unknown through the profiles that could not be read on the side of the item', async () => {
      const permissions = { 'Profile:Sales': tierAccess, 'Profile:Support': tierAccess };
      const orgs = { dev1: withTier('1', permissions, { unanswered: ['Sales'] }), uat: profileOrg('2', { 'Profile:Sales': {}, 'Profile:Support': {} }) };
      const { result } = await run(orgs, [TIER, ...ACCESS_PICKS]);
      expect(tierOf(result).accessChangedIn).to.deep.equal(holders('Support'));
      expect(result.warnings).to.deep.equal([unknownAccess('Profile:Sales')]);
    });

    it('warns that access is unknown when the profiles could not be listed', async () => {
      const uat = { orgId: '2', describedTypes: ['CustomObject', 'PermissionSet'] };
      const { result } = await run({ dev1: withTier('1', { 'Profile:Sales': tierAccess }), uat }, [TIER, ...ACCESS_PICKS]);
      expect(result.warnings).to.deep.equal([unknownAccess('Profile:*')]);
    });

    it('does not warn about unknown access when no item on one side can have any', async () => {
      const files = { 'objects/Account/listViews/Mine.listView-meta.xml': xml('ListView', '<fullName>Mine</fullName><label>Mine</label>') };
      const orgs = { dev1: { orgId: '1', listed: ['ListView:Account.Mine', 'Profile:Sales'], files, unanswered: ['Sales'] }, uat: { orgId: '2' } };
      const { result } = await run(orgs, ['ListView', ...ACCESS_PICKS]);
      expect(find(result, 'ListView', 'Account.Mine').status).to.equal('added');
      expect(result.warnings).to.deep.equal([]);
    });

    it('says that an org gave no answer, instead of not found or not saved', async () => {
      const permissions = { 'Profile:Sales': { custom: 'true' } };
      const { result } = await run({ dev1: profileOrg('1', permissions), uat: profileOrg('2', permissions, { unanswered: ['Sales'] }) }, ['Profile']);
      expect(find(result, 'Profile', 'Sales').reason).to.equal('uat: the org gave no answer about this item');
    });

    it('takes the namespace off names only, not off a text of the user', async () => {
      const profile = (layout: string, description: string) => ({
        layoutAssignments: [{ layout }],
        loginIpRanges: [{ description, startAddress: '1.1.1.1', endAddress: '1.1.1.2' }],
      });
      const orgs = (description: string) => ({
        dev1: profileOrg('1', { 'Profile:Sales': profile('acme__Deal__c-acme__Big-acme__Layout', 'acme__office') }, { namespace: 'acme' }),
        uat: profileOrg('2', { 'Profile:Sales': profile('Deal__c-Big-acme__Layout', description) }),
      });
      expect((await run(orgs('acme__office'), ['Profile'])).result.summary.same, 'the layout names do not match').to.equal(1);
      expect((await run(orgs('office'), ['Profile'])).result.summary.changed, 'a changed description was missed').to.equal(1);
    });

    it('shows the access on the profile when the item itself is not shown', async () => {
      const { result } = await run(tierOrgs(), ['Profile:Support']);
      expect(find(result, 'Profile', 'Support').description).to.equal('Support can read and edit Account.Tier__c in dev1, but has no access to it in uat');
    });

    it('only counts the differences about items that were not picked', async () => {
      const { result } = await run(tierOrgs(), ['Flow', 'Profile:Support']);
      const support = find(result, 'Profile', 'Support');
      expect([support.unlistedEntries, support.details.length]).to.deep.equal([1, 0]);
    });
  });

  describe('reasons in the language of the user', () => {
    const reasonOf = async (language: string) => {
      openProject({ 'force-app/classes/Broken.cls': 'class Broken {}' });
      return await inLanguage(language, async () => {
        const { result } = await run({ uat: { orgId: '2', describedTypes: ['Flow'] } }, ['ApexClass'], { fromProject: true });
        return find(result, 'ApexClass', '*').reason;
      });
    };

    it('reads correctly when it starts with the project', async () => {
      const file = path.join('force-app', 'classes', 'Broken.cls');
      expect(await reasonOf('pl')).to.contain('w projekcie lokalnym: ').and.to.contain(`${file} nie ma pliku -meta.xml`).and.to.contain('w uat: typ metadanych ApexClass');
      expect(await reasonOf('de')).to.contain('in Ihrem Projekt: ').and.to.contain('in uat: ');
    });
  });

  describe('profiles and permission sets of a project', () => {
    const SALES_PROFILE = 'force-app/profiles/Sales.profile-meta.xml';
    const uatWith = (permissions: FakeOrg['permissions']) => ({ uat: profileOrg('2', permissions) });

    it('does not count what a trimmed profile leaves out as a change', async () => {
      openProject({ [SALES_PROFILE]: xml('Profile', fieldAccessXml('Account.Rating', true)) });
      const orgs = uatWith({ 'Profile:Sales': { fieldPermissions: [fieldAccess('Account.Rating', true), fieldAccess('Account.Site', true)] } });
      const sales = find((await run(orgs, ['Profile'], { fromProject: true, includeSame: true })).result, 'Profile', 'Sales');
      expect([sales.status, sales.notInSource]).to.deep.equal(['same', 1]);
      expect(sales.sourceFile).to.equal(path.join(tempDir, 'project', SALES_PROFILE));
    });

    it('does not compare a malformed file, and names it', async () => {
      openProject({ [SALES_PROFILE]: '<Profile><custom>true</Profile>' });
      const sales = find((await run(uatWith({ 'Profile:Sales': { custom: 'true' } }), ['Profile'], { fromProject: true })).result, 'Profile', 'Sales');
      expect(sales.status).to.equal('notCompared');
      expect(sales.reason).to.contain('your project').and.to.contain(SALES_PROFILE);
    });

    it('does not compare a file that holds something else', async () => {
      openProject({ [SALES_PROFILE]: xml('PermissionSet', '<label>Sales</label>') });
      const sales = find((await run(uatWith({ 'Profile:Sales': { custom: 'true' } }), ['Profile'], { fromProject: true })).result, 'Profile', 'Sales');
      expect(sales.status).to.equal('notCompared');
      expect(sales.reason).to.contain(SALES_PROFILE);
    });

    const splitPermissionSets: Record<string, Files> = {
      decomposePermissionSetBeta: {
        'Sales.permissionset-meta.xml': xml('PermissionSet', '<label>Sales</label>'),
        'fieldPermissions/Account.Rating.fieldPermission-meta.xml': xml('FieldPermission', '<editable>true</editable><field>Account.Rating</field><readable>true</readable>'),
        'fieldPermissions/Account.Site.fieldPermission-meta.xml': xml('FieldPermission', '<editable>true</editable><field>Account.Site</field><readable>true</readable>'),
      },
      decomposePermissionSetBeta2: {
        'Sales.permissionset-meta.xml': xml('PermissionSet', '<label>Sales</label>'),
        'objectSettings/Account.objectSettings-meta.xml': xml('PermissionSet', fieldAccessXml('Account.Rating', true) + fieldAccessXml('Account.Site', true)),
      },
    };
    for (const [preset, files] of Object.entries(splitPermissionSets)) {
      it(`merges the parts of a permission set split by ${preset}`, async () => {
        const parts = Object.fromEntries(Object.entries(files).map(([file, content]) => [`force-app/permissionsets/Sales/${file}`, content]));
        openProject(parts, { sourceBehaviorOptions: [preset] });
        const orgs = uatWith({ 'PermissionSet:Sales': { label: 'Sales', fieldPermissions: [fieldAccess('Account.Rating', true), fieldAccess('Account.Site', false)] } });
        const sales = find((await run(orgs, ['PermissionSet'], { fromProject: true })).result, 'PermissionSet', 'Sales');
        expect(sales.details.map((detail) => detail.description)).to.deep.equal(['Sales can read and edit Account.Site in your project, but only read it in uat']);
        expect(fs.readFileSync(sales.sourceFile as string, 'utf8'), 'the file to open is not the whole permission set').to.contain('Account.Rating');
      });
    }

    it('sees every difference between two orgs when the current project splits its permission sets', async () => {
      openProject({}, { sourceBehaviorOptions: ['decomposePermissionSetBeta2'] });
      const permissionSet = (editable: boolean) => ({ 'PermissionSet:Sales': { label: 'Sales', fieldPermissions: [fieldAccess('Account.Rating', editable)] } });
      const { result } = await run({ dev1: profileOrg('1', permissionSet(true)), uat: profileOrg('2', permissionSet(false)) }, ['PermissionSet']);
      expect(find(result, 'PermissionSet', 'Sales').description).to.equal('Sales can read and edit Account.Rating in dev1, but only read it in uat');
    });

    const twoFolders = { packageDirectories: [{ path: 'force-app', default: true }, { path: 'extra' }] };

    it('merges a profile written in several package folders, as a deployment does', async () => {
      openProject({ [SALES_PROFILE]: xml('Profile', fieldAccessXml('Account.Rating', true)), 'extra/profiles/Sales.profile-meta.xml': xml('Profile', fieldAccessXml('Account.Site', true)) }, twoFolders);
      const orgs = uatWith({ 'Profile:Sales': { fieldPermissions: [fieldAccess('Account.Rating', false), fieldAccess('Account.Site', false)] } });
      const sales = find((await run(orgs, ['Profile'], { fromProject: true })).result, 'Profile', 'Sales');
      expect(sales.details.map((detail) => detail.key)).to.have.members(['Account.Rating', 'Account.Site']);
    });

    it('does not compare a permission set written whole in several package folders', async () => {
      const file = 'permissionsets/Sales.permissionset-meta.xml';
      openProject({ [`force-app/${file}`]: xml('PermissionSet', '<label>Sales</label>'), [`extra/${file}`]: xml('PermissionSet', '<label>Other</label>') }, twoFolders);
      const sales = find((await run(uatWith({ 'PermissionSet:Sales': { label: 'Sales' } }), ['PermissionSet'], { fromProject: true })).result, 'PermissionSet', 'Sales');
      expect(sales.status).to.equal('notCompared');
      expect(sales.reason).to.contain(`force-app/${file}`).and.to.contain(`extra/${file}`);
    });
  });
});
