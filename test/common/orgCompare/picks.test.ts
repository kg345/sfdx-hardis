import { RegistryAccess } from '@salesforce/source-deploy-retrieve';
import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as describeModule from '../../../src/common/orgCompare/describe.js';
import * as picksModule from '../../../src/common/orgCompare/picks.js';
import { inLanguage } from './inLanguage.js';
import { matchesPicks, parsePick, pickedTypes, picksFromManifest, typesOfGroup } from './standardRegistry.js';

const { COMPARE_GROUPS } = picksModule;
const registry = new RegistryAccess();

describe('org compare picks', () => {
  it('reads a type and pattern, defaulting the pattern to everything', () => {
    expect(parsePick('CustomField:Account.*')).to.deep.equal({
      type: 'CustomField',
      pattern: 'Account.*',
    });
    expect(parsePick('Profile')).to.deep.equal({
      type: 'Profile',
      pattern: '*',
    });
    expect(parsePick('customfield').type).to.equal('CustomField');
  });

  it('rejects a metadata type that does not exist, naming it', () => {
    expect(() => parsePick('CustomFeild')).to.throw(/CustomFeild/);
  });

  it('explains a wrong pick in the language of the user', async () => {
    await inLanguage('fr', async () => {
      expect(() => parsePick('CustomFeild')).to.throw('Type de métadonnées inconnu : CustomFeild');
    });
  });

  it('matches names against the pattern, treating only * as a wildcard', () => {
    const picks = [parsePick('CustomField:Account.*')];
    expect(matchesPicks({ type: 'CustomField', name: 'Account.Tier__c' }, picks)).to.equal(true);
    expect(matchesPicks({ type: 'CustomField', name: 'AccountX.Tier__c' }, picks)).to.equal(false);
    expect(matchesPicks({ type: 'ApexClass', name: 'Account.Tier__c' }, picks)).to.equal(false);
    expect(matchesPicks({ type: 'Layout', name: 'Account-Layout (Sales)' }, [parsePick('Layout:*(Sales)')])).to.equal(true);
  });

  it('includes the children of a picked parent', () => {
    expect(matchesPicks({ type: 'CustomField', name: 'Account.Tier__c' }, [parsePick('CustomObject:Account')])).to.equal(true);
    expect(matchesPicks({ type: 'CustomField', name: 'Contact.Tier__c' }, [parsePick('CustomObject:Account')])).to.equal(false);
    expect(pickedTypes([parsePick('CustomObject:Account')])).to.include.members([
      'CustomObject',
      'CustomField',
      'RecordType',
      'ValidationRule',
      'ListView',
    ]);
  });

  it('picks everything with a lone *', () => {
    expect(parsePick('*')).to.deep.equal({ type: '*', pattern: '*' });
    expect(matchesPicks({ type: 'ApexClass', name: 'Anything' }, [parsePick('*')])).to.equal(true);
    expect(pickedTypes([parsePick('*')])).to.include.members(['ApexClass', 'CustomObject', 'CustomField', 'WorkflowRule']);
  });

  it('matches every label when the manifest member is CustomLabels', () => {
    const label = { type: 'CustomLabel', name: 'My_Label' };
    expect(matchesPicks(label, [parsePick('CustomLabels:CustomLabels')])).to.equal(true);
    expect(matchesPicks(label, [parsePick('CustomLabels:My_Label')])).to.equal(true);
    expect(matchesPicks(label, [parsePick('CustomLabels:Other_Label')])).to.equal(false);
    expect(matchesPicks({ type: 'CustomField', name: 'Account.Tier__c' }, [parsePick('CustomObject:CustomObject')])).to.equal(false);
  });

  it('rejects a type followed by an empty pattern, quoting what was typed', () => {
    expect(() => parsePick('ApexClass:')).to.throw(/ApexClass:/);
  });

  it('matches exact and wildcard picks of the same type together', () => {
    const picks = [parsePick('ApexClass:Foo.Bar'), parsePick('ApexClass:Test*')];
    expect(matchesPicks({ type: 'ApexClass', name: 'Foo.Bar' }, picks)).to.equal(true);
    expect(matchesPicks({ type: 'ApexClass', name: 'FooXBar' }, picks)).to.equal(false);
    expect(matchesPicks({ type: 'ApexClass', name: 'TestFoo' }, picks)).to.equal(true);
  });

  it('lists each picked type once', () => {
    const types = pickedTypes([parsePick('CustomField:Account.*'), parsePick('CustomField:Contact.*')]);
    expect(types).to.deep.equal(['CustomField']);
  });

  it('turns every manifest member into a pick', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'org-compare-'));
    const manifest = path.join(folder, 'package.xml');
    fs.writeFileSync(
      manifest,
      `<?xml version="1.0" encoding="UTF-8"?>
<Package xmlns="http://soap.sforce.com/2006/04/metadata">
  <types><members>Foo</members><members>Bar</members><name>ApexClass</name></types>
  <types><members>*</members><name>Profile</name></types>
  <types><members></members><name>Flow</name></types>
  <version>62.0</version>
</Package>`
    );
    try {
      expect((await picksFromManifest(manifest)).picks).to.deep.equal([
        { type: 'ApexClass', pattern: 'Foo' },
        { type: 'ApexClass', pattern: 'Bar' },
        { type: 'Profile', pattern: '*' },
      ]);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('only groups types that exist in the registry, each in a single group', () => {
    const grouped = COMPARE_GROUPS.flatMap((group) => group.types);
    for (const type of grouped) {
      expect(registry.getTypeByName(type).name, `${type} is not a registry type name`).to.equal(type);
    }
    expect(new Set(grouped).size, 'a type is listed in two groups').to.equal(grouped.length);
    expect(COMPARE_GROUPS.map((group) => group.id)).to.deep.equal(['objects', 'screens', 'automation', 'access', 'code', 'reports', 'other']);
  });

  it('puts every ungrouped top-level type in the other group, unless one of its children is grouped', () => {
    const other = typesOfGroup('other');
    const grouped = COMPARE_GROUPS.flatMap((group) => group.types);
    const topLevel = Object.values(registry.getRegistry().types).map((type) => type.name);
    expect(other).to.have.members(topLevel.filter((type) => !grouped.includes(type) && type !== 'CustomLabels'));
    expect(
      matchesPicks(
        { type: 'CustomLabel', name: 'My_Label' },
        other.map((type) => parsePick(type))
      ),
      'the other group also picks labels, which belong to the objects group'
    ).to.equal(false);
    expect(other).to.include('PermissionSetLicenseDefinition').and.not.include('ApexClass');
    expect(typesOfGroup('reports')).to.deep.equal(['Report', 'Dashboard', 'ReportType']);
  });

  it('rejects an unknown group, a translated name included, and lists the ids', async () => {
    const ids = 'objects, screens, automation, access, code, reports, other';
    expect(() => typesOfGroup('nope')).to.throw(`Unknown metadata group: nope. Groups: ${ids}`);
    await inLanguage('fr', () => expect(() => typesOfGroup('Objets et champs')).to.throw(ids));
  });

  it('places every type in the group that picks it, and a child without a group of its own in the one of its parent', () => {
    const groupOfType = (type: string) => picksModule.groupOfType(type, registry);
    for (const { id } of COMPARE_GROUPS) {
      expect(typesOfGroup(id).filter((type) => groupOfType(type) !== id), `types that the group ${id} picks, but that say they are of another one`).to.deep.equal([]);
    }
    const others = ['CompactLayout', 'WorkflowRule', 'CustomLabels', 'CustomFieldTranslation', 'ListView', 'NoSuchType'];
    expect(others.map(groupOfType)).to.deep.equal(['objects', 'automation', 'objects', 'other', 'screens', 'other']);
  });

  describe('in a project that splits its files', () => {
    const OPTIONS = [
      'decomposeCustomLabelsBeta',
      'decomposeCustomLabelsBeta2',
      'decomposeExternalServiceRegistrationBeta',
      'decomposePermissionSetBeta',
      'decomposePermissionSetBeta2',
      'decomposeSharingRulesBeta',
      'decomposeWorkflowBeta',
    ];
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'org-compare-options-'));
    const registries = new Map(
      OPTIONS.map((option) => {
        const project = path.join(folder, option);
        fs.mkdirSync(path.join(project, 'force-app'), { recursive: true });
        fs.writeFileSync(path.join(project, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceBehaviorOptions: [option] }));
        return [option, new RegistryAccess(undefined, project)];
      })
    );
    const all = (type: string) => [{ type, pattern: '*' }];

    after(() => fs.rmSync(folder, { recursive: true, force: true }));

    it('does not pick custom permissions with the permission sets, whose parts can have the same name', () => {
      for (const [option, projectRegistry] of registries) {
        const permission = { type: 'CustomPermission', name: 'Sales' };
        expect(picksModule.pickedTypes(all('PermissionSet'), projectRegistry), option).to.not.include('CustomPermission');
        expect(picksModule.matchesPicks(permission, all('PermissionSet'), projectRegistry), option).to.equal(false);
        expect(picksModule.matchesPicks(permission, all('CustomPermission'), projectRegistry), `${option}: picked by its own name`).to.equal(true);
        expect(picksModule.pickedTypes(all('*'), projectRegistry), `${option}: picked with everything`).to.include('CustomPermission');
      }
    });

    it('still picks every type that is compared on its own with the item that holds it', () => {
      const holders = Object.values(registry.getRegistry().types).filter((type) => type.children);
      for (const [option, projectRegistry] of registries) {
        for (const holder of holders) {
          const standardTypes = Object.values(holder.children!.types).map((type) => type.name);
          expect(picksModule.pickedTypes(all(holder.name), projectRegistry), `${option}: ${holder.name}`).to.include.members(standardTypes);
        }
      }
    });

    it('keeps the labels in the group of the objects', () => {
      for (const [option, projectRegistry] of registries) {
        expect(picksModule.groupOfType('CustomLabels', projectRegistry), option).to.equal('objects');
        expect(picksModule.typesOfGroup('other', projectRegistry), option).to.not.include('CustomLabels');
      }
    });
  });

  it('gives a plain name to every type of the groups, in every language', async () => {
    const types = COMPARE_GROUPS.flatMap((group) => group.types);
    for (const language of ['en', 'de', 'es', 'fr', 'it', 'ja', 'nl', 'pl', 'pt-BR']) {
      const labels = await inLanguage(language, () => types.map(describeModule.describeType));
      expect(labels.filter((label, index) => !label || label.startsWith('orgCompare') || (label === types[index] && /[a-z][A-Z]/.test(label))), `types without a name in ${language}`).to.deep.equal([]);
    }
    expect(['CustomField', 'Layout', 'PermissionSet', 'Bot'].map(describeModule.describeType)).to.deep.equal(['Field', 'Page layout', 'Permission set', 'Bot']);
  });
});
