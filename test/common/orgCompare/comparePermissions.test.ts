import { expect } from 'chai';
import { comparePermissions, type Existence, type PermissionContext } from '../../../src/common/orgCompare/comparePermissions.js';

function contextWith(overrides: Partial<PermissionContext> = {}, existence: Record<string, Existence> = {}): PermissionContext {
  return {
    type: 'Profile',
    sourceIsLocal: false,
    picked: true,
    onlyAccessPicked: true,
    isPickedItem: () => false,
    isSameItem: () => false,
    existence: (type, name) => existence[`${type}:${name}`] ?? 'both',
    ...overrides,
  };
}

const field = (name: string, readable: boolean | string, editable: boolean | string) => ({ field: name, readable, editable });
const apexClass = (name: string, enabled: boolean | string) => ({ apexClass: name, enabled });
const userPermission = (name: string, enabled = true) => ({ name, enabled });

const localProfile = contextWith({ sourceIsLocal: true });
const localPermissionSet = contextWith({ sourceIsLocal: true, type: 'PermissionSet' });

describe('org compare permissions', () => {
  describe('entries that grant nothing', () => {
    const withoutAccess = {
      fieldPermissions: [field('Account.Rating', false, false)],
      classAccesses: [apexClass('Billing', 'false')],
      tabVisibilities: [{ tab: 'standard-Account', visibility: 'Hidden' }],
      tabSettings: [{ tab: 'standard-Account', visibility: 'None' }],
      customPermissions: [userPermission('Approve', false)],
      agentAccesses: [{ agentName: 'Helper', enabled: false }],
    };

    for (const [label, context] of Object.entries({ 'two orgs': contextWith(), 'a local profile': localProfile, 'a local permission set': localPermissionSet })) {
      it(`equal absent entries for ${label}`, () => {
        for (const [source, target] of [[withoutAccess, {}], [{}, withoutAccess]]) {
          const result = comparePermissions(source, target, context);
          expect(result.status, 'An entry without any access was taken for a difference').to.equal('same');
          expect(result.notInSource, 'An entry without any access was counted as missing from the project').to.equal(0);
        }
      });
    }
  });

  describe('items on one side only', () => {
    const access = { fieldPermissions: [field('Account.Tier__c', true, false)] };

    it('attaches the access to the item and leaves the profile the same', () => {
      for (const [source, target, side] of [[access, {}, 'source'], [{}, access, 'target']] as const) {
        const result = comparePermissions(source, target, contextWith({}, { 'CustomField:Account.Tier__c': side }));
        expect(result.status, `Access to a field only in the ${side} marked the profile as changed`).to.equal('same');
        expect(result.accessByItem.get('CustomField:Account.Tier__c')).to.equal(1);
      }
    });

    it('does not count an entry that grants nothing', () => {
      const result = comparePermissions({ fieldPermissions: field('Account.Tier__c', false, false) }, {}, contextWith({}, { 'CustomField:Account.Tier__c': 'source' }));
      expect(result.status).to.equal('same');
      expect(result.accessByItem.size).to.equal(0);
    });

    it('takes an entry without access for an absent one between two orgs, on the side without the item', () => {
      const readAndEdit = { fieldPermissions: field('Account.Tier__c', true, true) };
      const noAccess = { fieldPermissions: field('Account.Tier__c', false, false) };
      for (const [source, target, side] of [[readAndEdit, noAccess, 'source'], [noAccess, readAndEdit, 'target']] as const) {
        const result = comparePermissions(source, target, contextWith({ existence: () => side }));
        expect(result.status, `Access to a field only in the ${side} marked the profile as changed`).to.equal('same');
        expect(result.accessByItem.get('CustomField:Account.Tier__c')).to.equal(1);
      }
    });

    for (const [label, context] of Object.entries({ 'two orgs': contextWith(), 'a local profile': localProfile, 'a local permission set': localPermissionSet })) {
      it(`compares an entry that names an item its side is said not to have, for ${label}`, () => {
        const readAndEdit = { fieldPermissions: field('Account.Tier__c', true, true) };
        const noAccess = { fieldPermissions: field('Account.Tier__c', false, false) };
        const cases = [
          { source: readAndEdit, target: {}, side: 'target', status: 'added' },
          { source: readAndEdit, target: access, side: 'target', status: 'changed' },
          // Between two orgs, an entry without access says nothing about the item
          ...(context.sourceIsLocal ? [{ source: noAccess, target: readAndEdit, side: 'target', status: 'removed' } as const] : []),
          { source: readAndEdit, target: access, side: 'source', status: 'changed' },
        ] as const;
        for (const { source, target, side, status } of cases) {
          const result = comparePermissions(source, target, { ...context, existence: () => side });
          expect(result.details.map((detail) => detail.status), `The ${status} access to a field listed only in the ${side} was not shown`).to.deep.equal([status]);
          expect(result.accessByItem.size).to.equal(0);
        }
      });
    }

    it('does not count access to an item missing from the project as missing from the profile', () => {
      const result = comparePermissions({}, access, contextWith({ sourceIsLocal: true }, { 'CustomField:Account.Tier__c': 'target' }));
      expect(result.notInSource).to.equal(0);
      expect(result.accessByItem.get('CustomField:Account.Tier__c')).to.equal(1);
    });

    it('knows the metadata type of each kind of entry', () => {
      const source = {
        fieldPermissions: field('Account.Tier__c', true, true),
        objectPermissions: { object: 'Tier__c', allowRead: true },
        classAccesses: apexClass('Billing', true),
        pageAccesses: { apexPage: 'Invoice', enabled: true },
        recordTypeVisibilities: { recordType: 'Account.Partner', visible: true, default: false },
        tabVisibilities: { tab: 'Tier__c', visibility: 'DefaultOn' },
        applicationVisibilities: { application: 'Sales', visible: true, default: false },
        flowAccesses: { flow: 'Onboarding', enabled: true },
        layoutAssignments: { layout: 'Account-Partner %28New%29 Layout' },
      };
      const result = comparePermissions(source, {}, contextWith({ existence: () => 'source' }));
      expect([...result.accessByItem.keys()]).to.have.members([
        'CustomField:Account.Tier__c',
        'CustomObject:Tier__c',
        'ApexClass:Billing',
        'ApexPage:Invoice',
        'RecordType:Account.Partner',
        'CustomTab:Tier__c',
        'CustomApplication:Sales',
        'Flow:Onboarding',
        'Layout:Account-Partner (New) Layout',
      ]);
      expect(comparePermissions({ tabSettings: { tab: 'Tier__c', visibility: 'Visible' } }, {}, contextWith({ existence: () => 'source' })).accessByItem.has('CustomTab:Tier__c')).to.equal(true);
    });
  });

  describe('items on both sides', () => {
    for (const existence of ['both', 'unknown'] as const) {
      it(`shows a different access when the existence of the item is ${existence}`, () => {
        const result = comparePermissions(
          { fieldPermissions: field('Account.Rating', 'true', 'true') },
          { fieldPermissions: [field('Account.Rating', true, false)] },
          contextWith({ existence: () => existence })
        );
        expect(result.status).to.equal('changed');
        expect(result.details).to.deep.equal([{ kind: 'fieldPermissions', key: 'Account.Rating', status: 'changed', source: 'read, edit', target: 'read' }]);
      });
    }

    it('says which side alone grants the access', () => {
      const { details } = comparePermissions(
        { classAccesses: apexClass('Billing', true) },
        { userPermissions: [userPermission('ApiEnabled')], fieldPermissions: field('Account.Rating', true, false) },
        contextWith()
      );
      expect(details).to.have.deep.members([
        { kind: 'classAccesses', key: 'Billing', status: 'added', source: 'on', target: 'none' },
        { kind: 'userPermissions', key: 'ApiEnabled', status: 'removed', source: 'none', target: 'on' },
        { kind: 'fieldPermissions', key: 'Account.Rating', status: 'removed', source: 'none', target: 'read' },
      ]);
    });

    it('names the object rights in a fixed order, and never hides a right it does not know', () => {
      const allRights = { viewAllFields: true, modifyAllRecords: true, viewAllRecords: true, allowDelete: true, allowEdit: true, allowCreate: true, allowRead: true };
      const { details } = comparePermissions(
        { objectPermissions: { object: 'Account', ...allRights, allowShare: true } },
        { objectPermissions: { object: 'Account', ...allRights } },
        contextWith()
      );
      expect(details[0].target).to.equal('read, create, edit, delete, view all, modify all, view all fields');
      expect(details[0].source).to.equal(`${details[0].target}, allowShare`);
    });

    it('shows a default that moved and a tab that is displayed differently', () => {
      const { details } = comparePermissions(
        { applicationVisibilities: { application: 'Sales', visible: true, default: true }, tabVisibilities: { tab: 'Tier__c', visibility: 'DefaultOn' } },
        { applicationVisibilities: { application: 'Sales', visible: true, default: false }, tabVisibilities: { tab: 'Tier__c', visibility: 'DefaultOff' } },
        contextWith()
      );
      expect(details.map(({ source, target }) => [source, target])).to.deep.equal([['on, default', 'on'], ['DefaultOn', 'DefaultOff']]);
    });
  });

  describe('layout assignments', () => {
    const assign = (layout: string, recordType?: string) => ({ layoutAssignments: { layout, ...(recordType ? { recordType } : {}) } });
    const oldLayout = assign('Account-Old Layout', 'Account.Partner');
    const newLayout = assign('Account-New %28v2%29 Layout', 'Account.Partner');

    for (const [label, context] of Object.entries({ 'two orgs': contextWith(), 'a local profile': localProfile, 'unknown items': contextWith({ existence: () => 'unknown' }) })) {
      it(`shows one change when a record type has another layout, for ${label}`, () => {
        const result = comparePermissions(newLayout, oldLayout, context);
        expect(result.details).to.deep.equal([
          { kind: 'layoutAssignments', key: 'Account.Partner', status: 'changed', source: 'Account-New (v2) Layout', target: 'Account-Old Layout' },
        ]);
        expect(result.notInSource, 'A layout that the deployment replaces was counted as missing from the project').to.equal(0);
      });
    }

    it('names the object when there is no record type', () => {
      const { details } = comparePermissions(assign('Account-New Layout'), assign('Account-Old Layout'), contextWith());
      expect(details.map((detail) => detail.key)).to.deep.equal(['Account']);
    });

    it('keeps apart two layouts of one record type that belong to different objects', () => {
      const casePage = { layout: 'Case-Case Layout', recordType: 'Case.Support' };
      const closePage = { layout: 'CaseClose-Close Case Layout', recordType: 'Case.Support' };
      const { details } = comparePermissions({ layoutAssignments: [casePage, closePage] }, { layoutAssignments: [casePage] }, contextWith());
      expect(details).to.deep.equal([{ kind: 'layoutAssignments', key: 'Case.Support', status: 'added', source: 'CaseClose-Close Case Layout', target: 'none' }]);
    });

    it('takes an encoded and a plain layout name for the same layout', () => {
      expect(comparePermissions(newLayout, assign('Account-New (v2) Layout', 'Account.Partner'), contextWith()).status).to.equal('same');
    });

    it('counts an assignment missing from a local profile, and shows it as removed for a permission set', () => {
      const result = comparePermissions({}, oldLayout, localProfile);
      expect([result.status, result.notInSource]).to.deep.equal(['same', 1]);
      expect(comparePermissions({}, oldLayout, localPermissionSet).details[0]).to.include({ status: 'removed', source: 'none', target: 'Account-Old Layout' });
    });

    it('attaches the assignment to a layout that exists on one side only', () => {
      const existence = { 'Layout:Account-New %28v2%29 Layout': 'source', 'Layout:Account-Old Layout': 'target' } as const;
      const onlySource = comparePermissions(newLayout, oldLayout, contextWith({}, { 'Layout:Account-New %28v2%29 Layout': 'source' }));
      expect(onlySource.status, 'A layout only in the source marked the profile as changed').to.equal('same');
      expect([...onlySource.accessByItem]).to.deep.equal([['Layout:Account-New (v2) Layout', 1]]);
      const bothOneSided = comparePermissions(newLayout, oldLayout, contextWith({}, existence));
      expect([...bothOneSided.accessByItem.keys()]).to.have.members(['Layout:Account-New (v2) Layout', 'Layout:Account-Old Layout']);
      const missingFromProject = comparePermissions({}, oldLayout, contextWith({ sourceIsLocal: true }, existence));
      expect(missingFromProject.notInSource).to.equal(0);
      expect(missingFromProject.accessByItem.get('Layout:Account-Old Layout')).to.equal(1);
    });

    it('compares the assignment of a layout that the project assigns without having its file', () => {
      const result = comparePermissions(newLayout, oldLayout, contextWith({ sourceIsLocal: true }, { 'Layout:Account-New %28v2%29 Layout': 'target' }));
      expect(result.details.map((detail) => detail.status)).to.deep.equal(['changed']);
      expect(result.accessByItem.size).to.equal(0);
    });

    it('shows the change when it is not known where one of the two layouts exists', () => {
      const newName = 'Layout:Account-New %28v2%29 Layout';
      const oldName = 'Layout:Account-Old Layout';
      for (const existence of [{ [newName]: 'target', [oldName]: 'target' }, { [newName]: 'source', [oldName]: 'unknown' }] as Record<string, Existence>[]) {
        const result = comparePermissions(newLayout, oldLayout, contextWith({ sourceIsLocal: true }, existence));
        expect(result.details.map((detail) => detail.status), 'The replaced layout was not shown').to.deep.equal(['changed']);
      }
    });

    it('attaches the assignment to a record type that exists on one side only', () => {
      const result = comparePermissions(oldLayout, {}, contextWith({}, { 'RecordType:Account.Partner': 'source' }));
      expect(result.status, 'A record type only in the source marked the profile as changed').to.equal('same');
      expect([...result.accessByItem]).to.deep.equal([['RecordType:Account.Partner', 1]]);
    });

    it('compares an assignment that names a record type its side is said not to have', () => {
      const context = contextWith({ sourceIsLocal: true }, { 'RecordType:Account.Partner': 'target' });
      expect(comparePermissions(newLayout, oldLayout, context).details.map((detail) => detail.status)).to.deep.equal(['changed']);
      expect(comparePermissions(newLayout, {}, context).details.map((detail) => detail.status)).to.deep.equal(['added']);
    });

    it('lists the assignment when one of its layouts or its record type was picked, otherwise counts it', () => {
      for (const pickedName of ['Account-New %28v2%29 Layout', 'Account-Old Layout', 'Account.Partner']) {
        const result = comparePermissions(newLayout, oldLayout, contextWith({ onlyAccessPicked: false, isPickedItem: (_type, name) => name === pickedName }));
        expect(result.details.length, `The assignment was not listed although ${pickedName} was picked`).to.equal(1);
      }
      const notPicked = comparePermissions(newLayout, oldLayout, contextWith({ onlyAccessPicked: false }));
      expect([notPicked.details.length, notPicked.unlistedEntries, notPicked.status]).to.deep.equal([0, 1, 'changed']);
    });
  });

  describe('listing', () => {
    const source = {
      fieldPermissions: [field('Account.Rating', true, true), field('Account.Site', true, true)],
      userPermissions: userPermission('ApiEnabled'),
      description: 'Sales team',
    };

    it('lists every difference when only access was picked', () => {
      const result = comparePermissions(source, {}, contextWith());
      expect(result.details.map((detail) => detail.key)).to.have.members(['Account.Rating', 'Account.Site', 'ApiEnabled', 'description']);
      expect(result.unlistedEntries).to.equal(0);
    });

    it('lists only the picked items when other metadata was picked too, and counts the others', () => {
      const isPickedItem = (type: string, name: string) => type === 'CustomField' && name === 'Account.Rating';
      const result = comparePermissions(source, {}, contextWith({ onlyAccessPicked: false, isPickedItem }));
      expect(result.details.map((detail) => detail.key)).to.have.members(['Account.Rating', 'ApiEnabled', 'description']);
      expect(result.unlistedEntries).to.equal(1);
    });

    it('counts what is not tied to an item when the profile was not picked, and still says changed', () => {
      const result = comparePermissions(source, {}, contextWith({ onlyAccessPicked: false, picked: false }));
      expect(result.details).to.deep.equal([]);
      expect(result.unlistedEntries).to.equal(4);
      expect(result.status, 'Differences that are only counted were reported as no difference').to.equal('changed');
    });
  });

  it('gives the rights on fields and objects first, and the access to apps, tabs and pages last', () => {
    const source = {
      applicationVisibilities: { application: 'standard__LightningService', default: 'false', visible: 'true' },
      classAccesses: apexClass('Billing', true),
      fieldPermissions: field('Account.Rating', true, false),
      label: 'Sales',
      objectPermissions: { object: 'Account', allowRead: 'true' },
      pageAccesses: { apexPage: 'Home', enabled: 'true' },
      tabVisibilities: { tab: 'standard-Account', visibility: 'DefaultOn' },
      userPermissions: userPermission('ApiEnabled'),
    };
    const { details } = comparePermissions(source, {}, contextWith());
    expect(details.map((detail) => detail.key)).to.deep.equal(['Account.Rating', 'Account', 'Billing', 'label', 'ApiEnabled', 'standard__LightningService', 'Home', 'standard-Account']);
  });

  describe('local source', () => {
    const inOrg = { classAccesses: [apexClass('Billing', true)] };

    it('does not take what a profile leaves out for a difference', () => {
      const target = { ...inOrg, description: 'Sales team', loginIpRanges: { startAddress: '10.0.0.1', endAddress: '10.0.0.9' } };
      const result = comparePermissions({}, target, localProfile);
      expect(result.status).to.equal('same');
      expect(result.notInSource).to.equal(3);
      expect(result.details).to.deep.equal([]);
    });

    it('shows the access that an explicit false of a profile revokes', () => {
      const source = { classAccesses: apexClass('Billing', 'false'), fieldPermissions: field('Account.Rating', false, false), agentAccesses: { agentName: 'Helper', enabled: false } };
      const target = { ...inOrg, fieldPermissions: field('Account.Rating', true, false), agentAccesses: { agentName: 'Helper', enabled: true } };
      const result = comparePermissions(source, target, localProfile);
      expect(result.status).to.equal('changed');
      expect(result.notInSource).to.equal(0);
      expect(result.details.map(({ key, status, source: from, target: to }) => [key, status, from, to])).to.deep.equal([
        ['Account.Rating', 'removed', 'none', 'read'],
        ['Billing', 'removed', 'off', 'on'],
        ['agentAccesses', 'removed', null, '[{"agentName":"Helper","enabled":"true"}]'],
      ]);
    });

    it('shows what deploying a permission set removes', () => {
      const result = comparePermissions({}, { ...inOrg, description: 'Sales team' }, localPermissionSet);
      expect(result.notInSource).to.equal(0);
      expect(result.details.map(({ key, status }) => [key, status])).to.deep.equal([['Billing', 'removed'], ['description', 'removed']]);
    });
  });

  describe('other properties', () => {
    it('compares texts, access lists without an item type and lists it does not know', () => {
      const { details } = comparePermissions(
        { description: 'Sales', custom: true, customPermissions: userPermission('Approve'), loginFlows: { flow: 'Welcome', useLightningRuntime: false } },
        { description: 'Support', custom: 'true' },
        contextWith()
      );
      expect(details).to.deep.equal([
        { kind: 'property', key: 'description', status: 'changed', source: 'Sales', target: 'Support' },
        { kind: 'property', key: 'customPermissions.Approve', status: 'added', source: 'on', target: 'none' },
        { kind: 'property', key: 'loginFlows', status: 'added', source: '[{"flow":"Welcome","useLightningRuntime":"false"}]', target: null },
      ]);
    });

    it('shows a list whose entries can not be told apart', () => {
      const { details } = comparePermissions({ classAccesses: [{ enabled: true }] }, {}, contextWith());
      expect(details.map((detail) => detail.key)).to.deep.equal(['classAccesses']);
    });
  });

  it('shows the whole list when an entry is repeated', () => {
    const repeatedField = comparePermissions({ fieldPermissions: [field('Account.Rating', true, true), field('Account.Rating', true, false)] }, { fieldPermissions: field('Account.Rating', true, false) }, contextWith());
    expect(repeatedField.details.map((detail) => detail.key)).to.deep.equal(['fieldPermissions']);
    const repeatedClass = comparePermissions({ classAccesses: [apexClass('Billing', true), apexClass('Billing', false)] }, { classAccesses: apexClass('Billing', true) }, contextWith());
    expect(repeatedClass.details.map((detail) => detail.key), 'A repeated entry that turns the access off was hidden').to.deep.equal(['classAccesses']);
  });

  describe('a mix of every kind of entry and existence', () => {
    // For each list: an entry without access, then two entries with different access
    const entriesOf: Record<string, (name: string) => object[]> = {
      fieldPermissions: (name) => [field(name, false, false), field(name, true, false), field(name, true, true)],
      objectPermissions: (object) => [{ object, allowRead: false }, { object, allowRead: true }, { object, allowRead: true, allowEdit: true }],
      classAccesses: (name) => [apexClass(name, false), apexClass(name, true)],
      pageAccesses: (apexPage) => [{ apexPage, enabled: false }, { apexPage, enabled: true }],
      flowAccesses: (flow) => [{ flow, enabled: false }, { flow, enabled: true }],
      recordTypeVisibilities: (recordType) => [{ recordType, visible: false }, { recordType, visible: true }, { recordType, visible: true, default: true }],
      applicationVisibilities: (application) => [{ application, visible: false }, { application, visible: true }, { application, visible: true, default: true }],
      tabVisibilities: (tab) => [{ tab, visibility: 'Hidden' }, { tab, visibility: 'DefaultOff' }, { tab, visibility: 'DefaultOn' }],
      tabSettings: (tab) => [{ tab, visibility: 'None' }, { tab, visibility: 'Available' }, { tab, visibility: 'Visible' }],
      userPermissions: (name) => [userPermission(name, false), userPermission(name)],
      customPermissions: (name) => [userPermission(name, false), userPermission(name)],
      // A layout always gives access, so there is no first entry
      layoutAssignments: (name) => [undefined as any, { layout: `${name}-A`, recordType: `${name}.Partner` }, { layout: `${name}-B`, recordType: `${name}.Partner` }],
    };
    const source: Record<string, object[]> = {};
    const target: Record<string, object[]> = {};
    const existenceByItem = new Map<string, Existence>();
    const differentItems: string[] = [];
    for (const [tag, createEntries] of Object.entries(entriesOf)) {
      source[tag] = [];
      target[tag] = [];
      for (const existence of ['source', 'target', 'both', 'unknown'] as const) {
        const levels = [undefined, ...createEntries('').keys()].filter((level) => level === undefined || createEntries('')[level]);
        for (const sourceLevel of levels) {
          for (const targetLevel of levels) {
            const name = `Item${existenceByItem.size}`;
            existenceByItem.set(name, existence);
            if (sourceLevel !== undefined) {
              source[tag].push(createEntries(name)[sourceLevel]);
            }
            if (targetLevel !== undefined) {
              target[tag].push(createEntries(name)[targetLevel]);
            }
            if ((sourceLevel ?? 0) !== (targetLevel ?? 0)) {
              differentItems.push(name);
            }
          }
        }
      }
    }
    const itemOf = (text: string) => (/Item\d+/.exec(text) as RegExpExecArray)[0];

    for (const type of ['Profile', 'PermissionSet'] as const) {
      for (const sourceIsLocal of [false, true]) {
        for (const onlyAccessPicked of [false, true]) {
          it(`accounts for every different entry: ${type}, ${sourceIsLocal ? 'local source' : 'two orgs'}, ${onlyAccessPicked ? 'only access picked' : 'other metadata picked'}`, () => {
            const existence = (_type: string, name: string) => existenceByItem.get(itemOf(name)) as Existence;
            const result = comparePermissions(source, target, contextWith({ type, sourceIsLocal, onlyAccessPicked, picked: onlyAccessPicked, existence }));
            const shownItems = new Set([...result.details.map((detail) => detail.key), ...result.accessByItem.keys()].map(itemOf));
            const lostItems = differentItems.filter((item) => !shownItems.has(item));
            expect([...shownItems].filter((item) => !differentItems.includes(item)), 'Equal entries were shown as different').to.deep.equal([]);
            expect(lostItems.length, `Different entries are neither shown nor counted, among ${lostItems.join(', ')}`).to.equal(result.notInSource + result.unlistedEntries);
          });
        }
      }
    }
  });

  it('gives the same result whatever the order of the entries and of their properties', () => {
    const source = {
      fieldPermissions: [field('Account.Rating', true, true), field('Account.Site', true, false)],
      loginIpRanges: [{ startAddress: '10.0.0.1', endAddress: '10.0.0.9' }, { startAddress: '10.1.0.1', endAddress: '10.1.0.9' }],
    };
    const target = {
      loginIpRanges: [{ endAddress: '10.1.0.9', startAddress: '10.1.0.1' }, { endAddress: '10.0.0.9', startAddress: '10.0.0.1' }],
      fieldPermissions: [...source.fieldPermissions].reverse(),
    };
    expect(comparePermissions(source, target, contextWith()).status).to.equal('same');
  });

  it('ignores the name and the XML namespace of the component', () => {
    expect(comparePermissions({ fullName: 'Sales', '@_xmlns': 'http://soap.sforce.com/2006/04/metadata' }, {}, contextWith()).status).to.equal('same');
  });
});
