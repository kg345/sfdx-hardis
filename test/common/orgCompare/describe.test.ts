import { expect } from 'chai';
import { MAX_DETAILS } from '../../../src/common/orgCompare/compareContent.js';
import { describeDetail, describeItem, describeValue } from '../../../src/common/orgCompare/describe.js';
import { COMPARE_GROUPS } from '../../../src/common/orgCompare/picks.js';
import type { CompareDetail, CompareItem, CompareSide } from '../../../src/common/orgCompare/types.js';
import fs from '../../../src/common/utils/fsUtils.js';
import { t } from '../../../src/common/utils/i18n.js';
import { inLanguage } from './inLanguage.js';

const dev1: CompareSide = { kind: 'org', label: 'dev1' };
const uat: CompareSide = { kind: 'org', label: 'uat' };

function item(fields: Partial<CompareItem>): Omit<CompareItem, 'description'> {
  return { type: 'Profile', name: 'Sales', status: 'changed', sourceFile: null, targetFile: null, details: [], ...fields };
}

function detail(kind: string, key: string, source: string | null, target: string | null): CompareDetail {
  return { kind, key, status: 'changed', source, target };
}

const describeSales = (difference: CompareDetail) => describeDetail(difference, { type: 'Profile', name: 'Sales' }, dev1, uat);

describe('org compare sentences', () => {
  it('says which org an item is in', () => {
    expect(describeItem(item({ status: 'added' }), dev1, uat)).to.equal('Only in dev1');
    expect(describeItem(item({ status: 'removed' }), dev1, uat)).to.equal('Only in uat');
    expect(describeItem(item({ status: 'same' }), dev1, uat)).to.equal('The same');
    expect(describeItem(item({ status: 'added' }), { kind: 'local', label: 'your project' }, uat)).to.equal('Only in your project');
  });

  it('says how many profiles and permission sets can use an item that is on one side', () => {
    expect(describeItem(item({ status: 'added', accessChanges: 3 }), dev1, uat)).to.equal('Only in dev1. 3 profiles or permission sets can use it');
    expect(describeItem(item({ status: 'removed', accessChanges: 1 }), dev1, uat)).to.equal('Only in uat. 1 profile or permission set can use it');
  });

  it('says why an item could not be compared', () => {
    expect(describeItem(item({ status: 'notCompared', reason: 'uat: Session expired' }), dev1, uat)).to.equal('Could not be compared: uat: Session expired');
  });

  it('explains a changed item with its first difference, and counts the others', () => {
    const label = detail('property', 'label', 'Tier', 'Level');
    const rights = detail('fieldPermissions', 'Account.Rating', 'read, edit', 'read');
    expect(describeItem(item({ details: [label] }), dev1, uat)).to.equal('Label: Tier in dev1, Level in uat');
    expect(describeItem(item({ details: [label, rights] }), dev1, uat)).to.equal('Label: Tier in dev1, Level in uat (and 1 more difference)');
    expect(describeItem(item({ details: [label, rights, rights] }), dev1, uat)).to.equal('Label: Tier in dev1, Level in uat (and 2 more differences)');
  });

  it('says only that the content differs when nothing explains the difference', () => {
    expect(describeItem(item({}), dev1, uat)).to.equal('Content differs');
    const apiVersion = detail('property', 'apiVersion', '61.0', '62.0');
    expect(describeItem(item({ type: 'ApexClass', details: [apiVersion] }), dev1, uat), 'the code differs too').to.equal('Content differs');
  });

  describe('settings that are not plain text', () => {
    const withoutValue = (key: string, fields: Partial<CompareDetail> = {}): CompareDetail => ({ ...detail('property', key, null, null), ...fields });
    const label = detail('property', 'label', 'Lc Colour', 'Lc Pick');
    const describe = (key: string, fields?: Partial<CompareDetail>, type = 'CustomField') => describeDetail(withoutValue(key, fields), { type, name: 'Any' }, dev1, uat);

    it('are counted after a changed text, and named when nothing else differs', () => {
      const values = withoutValue('valueSet.valueSetDefinition.value');
      expect(describeItem(item({ details: [label, values] }), dev1, uat)).to.equal('Label: Lc Colour in dev1, Lc Pick in uat (and 1 more difference)');
      expect(describeItem(item({ details: [values] }), dev1, uat)).to.equal('Picklist values: not the same in dev1 and uat');
    });

    it('say plainly that only the order differs', () => {
      expect(describe('valueSet.valueSetDefinition.value', { otherOrderOnly: true })).to.equal('Picklist values: the same in dev1 and uat, but in another order');
    });

    it('do not say that the sections of a layout moved when only the fields inside one did', () => {
      expect(describe('layoutSections', { otherOrderOnly: true, otherOrderInside: true })).to.equal('Sections: the same in dev1 and uat, but what is inside is in another order');
    });

    it('say which side has them', () => {
      expect(describe('lookupFilter', { status: 'added' })).to.equal('Lookup filter: set in dev1, not set in uat');
      expect(describe('lookupFilter', { status: 'removed' })).to.equal('Lookup filter: not set in dev1, set in uat');
    });

    it('have the names that an admin knows', () => {
      const nameOf = (key: string, type?: string) => describe(key, {}, type).split(':')[0];
      expect(['valueSet', 'customValue', 'standardValue', 'picklistValues'].map((key) => nameOf(key))).to.deep.equal(Array(4).fill('Picklist values'));
      expect(['filter', 'filters', 'criteriaItems', 'dashboardFilters'].map((key) => nameOf(key))).to.deep.equal(Array(4).fill('Filters'));
      expect(nameOf('columns', 'Report')).to.equal('Columns');
      expect(['layoutSections', 'sections'].map((key) => nameOf(key))).to.deep.equal(['Sections', 'Sections']);
      expect(nameOf('assignments', 'Flow')).to.equal('Flow steps (Assignments)');
      expect(nameOf('recordLookups', 'Flow')).to.equal('Flow steps (Get Records)');
      expect(nameOf('start', 'Flow')).to.equal('Start of the flow');
      expect(nameOf('assignments', 'Skill'), 'only a flow has flow steps').to.equal('Assignments');
      expect(nameOf('permissionSets', 'PermissionSetGroup')).to.equal('Permission sets');
      expect(nameOf('Tier__c.picklistValues')).to.equal('Picklist values (Tier__c)');
    });

    it('have no value in the columns of a report', () => {
      expect(describeValue(withoutValue('columns'), null, 'Report')).to.equal('');
    });
  });

  it('says that the files differ too when a setting is named first', () => {
    const label = detail('property', 'masterLabel', 'One', 'Two');
    expect(describeItem(item({ type: 'LightningComponentBundle', contentDiffers: true, details: [label] }), dev1, uat)).to.equal('Master label: One in dev1, Two in uat, and the content differs');
    expect(describeItem(item({ type: 'LightningComponentBundle', contentDiffers: true, details: [label, label] }), dev1, uat)).to.equal(
      'Master label: One in dev1, Two in uat (and 1 more difference), and the content differs'
    );
  });

  describe('the status of a flow', () => {
    const project: CompareSide = { kind: 'local', label: 'your project' };
    const describeStatusOf = (source: string | null, target: string | null, sourceSide = dev1) => describeDetail(detail('property', 'status', source, target), { type: 'Flow', name: 'Onboarding' }, sourceSide, uat);
    const WORDS = { Active: 'active', Draft: 'a draft', Obsolete: 'inactive', InvalidDraft: 'a draft with errors' };
    const statuses = Object.entries(WORDS);

    it('is the one of the latest version, and an older one can still be active, whatever the two statuses', () => {
      for (const [source, sourceWords] of statuses) {
        for (const [target, targetWords] of statuses.filter(([status]) => status !== source)) {
          const inactive = [...(source === 'Active' ? [] : ['dev1']), ...(target === 'Active' ? [] : ['uat'])].join(' and in ');
          expect(describeStatusOf(source, target)).to.equal(`The latest version is ${sourceWords} in dev1, and ${targetWords} in uat. An older version can still be active in ${inactive}`);
        }
      }
    });

    it('speaks of the only version that a project has', () => {
      expect(describeStatusOf('Active', 'Draft', project)).to.equal('The version in your project is active, and the latest version in uat is a draft. An older version can still be active in uat');
      expect(describeStatusOf('Draft', 'Active', project)).to.equal('The version in your project is a draft, and the latest version in uat is active');
    });

    it('keeps a status that it does not know, and says when there is none', () => {
      expect(describeStatusOf('Paused', 'Active')).to.equal('The latest version is Paused in dev1, and active in uat. An older version can still be active in dev1');
      expect(describeStatusOf(null, 'Active', project)).to.equal('The version in your project is without a status, and the latest version in uat is active');
    });

    it('has the same words in a report column, and is left alone on other types', () => {
      const status = detail('property', 'status', 'Obsolete', 'Active');
      expect(describeValue(status, 'Obsolete', 'Flow')).to.equal('inactive');
      expect(describeSales(status)).to.equal('Status: Obsolete in dev1, Active in uat');
    });
  });

  it('names the items inside another one that were not compared, after its own differences', () => {
    const label = detail('property', 'label', 'One', 'Two');
    expect(describeItem(item({ type: 'CustomObject', details: [label], childrenNotCompared: ['FieldSet:Lc__c.Set'] }), dev1, uat)).to.equal(
      'Label: One in dev1, Two in uat. These items inside it were not compared: FieldSet:Lc__c.Set'
    );
  });

  it('calls the help text by its name in Setup', () => {
    expect(describeSales(detail('property', 'inlineHelpText', null, 'With the code'))).to.equal('Help text: not set in dev1, With the code in uat');
  });

  it('shows a setting that is on or off as such, but never changes a text', () => {
    expect(describeSales(detail('property', 'isNavTabPersistenceDisabled', null, 'true'))).to.equal('Is nav tab persistence disabled: not set in dev1, on in uat');
    expect(describeSales(detail('property', 'active', 'true', 'false'))).to.equal('Active: on in dev1, off in uat');
    expect(describeSales(detail('property', 'value', 'true', 'false'))).to.equal('Value: true in dev1, false in uat');
    expect(describeSales(detail('property', 'mode', 'true', 'maybe')), 'one side is not on or off').to.equal('Mode: true in dev1, maybe in uat');
    expect(describeValue(detail('property', 'active', 'true', 'false'), 'false', 'ValidationRule')).to.equal('off');
  });

  it('says that only the API version differs', () => {
    const apiVersion = detail('property', 'apiVersion', '61.0', '62.0');
    expect(describeItem(item({ type: 'ApexClass', apiVersionOnly: true, details: [apiVersion] }), dev1, uat)).to.equal(
      'Only the API version differs: 61.0 in dev1, 62.0 in uat'
    );
    expect(describeSales(apiVersion)).to.equal('API version: 61.0 in dev1, 62.0 in uat');
  });

  it('counts the access differences about items that were not picked', () => {
    expect(describeItem(item({ unlistedEntries: 12 }), dev1, uat)).to.equal('12 access differences concern items that you did not pick');
    expect(describeItem(item({ unlistedEntries: 1 }), dev1, uat)).to.equal('1 access difference concerns items that you did not pick');
  });

  it('does not show two values that look the same', () => {
    expect(describeSales(detail('property', 'consumerSecret', '***', '***'))).to.equal('Consumer secret differs between dev1 and uat');
    const start = 'x'.repeat(100);
    expect(describeSales(detail('property', 'description', `${start}a`, `${start}b`))).to.equal('Description differs between dev1 and uat');
  });

  it('treats an empty value as not set', () => {
    expect(describeSales(detail('property', 'description', '', 'Theirs'))).to.equal('Description: not set in dev1, Theirs in uat');
    expect(describeSales(detail('property', 'description', 'Mine', ''))).to.equal('Description: Mine in dev1, not set in uat');
    expect(describeSales(detail('property', 'description', '', null))).to.equal('Description differs between dev1 and uat');
    expect(describeSales(detail('property', 'description', null, ''))).to.equal('Description differs between dev1 and uat');
  });

  it('keeps a value on one short line in a sentence', () => {
    expect(describeSales(detail('property', 'formula', 'A &&\r\n  B', 'C'))).to.equal('Formula: A && B in dev1, C in uat');
    expect(describeSales(detail('property', 'description', 'a'.repeat(100), 'b'))).to.equal(`Description: ${'a'.repeat(77)}... in dev1, b in uat`);
  });

  it('lists the rights when one of them can not be said as a verb', () => {
    const access = (source: string, target: string) => describeSales(detail('objectPermissions', 'Account', source, target));
    expect(access('read, view all', 'read')).to.equal('Sales has these rights on Account: read, View All in dev1, read in uat');
    expect(access('read', 'read, modify all')).to.equal('Sales has these rights on Account: read in dev1, read, Modify All in uat');
    expect(access('read, purge', 'none')).to.equal('Sales has these rights on Account: read, purge in dev1, none in uat');
    expect(access('none', 'view all fields')).to.equal('Sales has these rights on Account: none in dev1, View All Fields in uat');
  });

  it('adds the differences about items that were not picked to the sentence of a profile', () => {
    const label = detail('property', 'label', 'Tier', 'Level');
    expect(describeItem(item({ details: [label], unlistedEntries: 12 }), dev1, uat)).to.equal(
      'Label: Tier in dev1, Level in uat. Also, 12 access differences concern items that you did not pick'
    );
    expect(describeItem(item({ details: [label, label], unlistedEntries: 1 }), dev1, uat)).to.equal(
      'Label: Tier in dev1, Level in uat (and 1 more difference). Also, 1 access difference concerns items that you did not pick'
    );
  });

  it('says what the other org gives beyond a profile of the project', () => {
    const project: CompareSide = { kind: 'local', label: 'your project' };
    expect(describeItem(item({ status: 'same', notInSource: 3 }), project, uat)).to.equal('The same. uat also gives 3 accesses that are not in your project');
    expect(describeItem(item({ status: 'same', notInSource: 1 }), project, uat)).to.equal('The same. uat also gives 1 access that is not in your project');
    expect(describeItem(item({ status: 'same', notInSource: 0 }), project, uat)).to.equal('The same');
    const changed = (notInSource: number) => describeItem(item({ status: 'changed', details: [detail('property', 'label', 'A', 'B')], notInSource }), project, uat);
    expect(changed(0)).to.equal('Label: A in your project, B in uat');
    expect(changed(1)).to.equal('Label: A in your project, B in uat. Also, uat gives 1 access that is not in your project');
    expect(changed(3)).to.equal('Label: A in your project, B in uat. Also, uat gives 3 accesses that are not in your project');
  });

  it('does not give an exact count when the list of differences was cut', () => {
    const differences = Array.from({ length: MAX_DETAILS }, () => detail('property', 'label', 'A', 'B'));
    expect(describeItem(item({ type: 'Flow', details: differences }), dev1, uat)).to.equal(`Label: A in dev1, B in uat (and at least ${MAX_DETAILS - 1} more differences)`);
    expect(describeItem(item({ details: differences }), dev1, uat), 'profiles are not cut').to.equal(`Label: A in dev1, B in uat (and ${MAX_DETAILS - 1} more differences)`);
  });

  it('names the object of a layout when it is not the one of the record type', () => {
    expect(describeSales(detail('layoutAssignments', 'Case.Support', 'CaseClose-A', 'CaseClose-B'))).to.equal(
      'Sales uses the page layout A for Case.Support (CaseClose) in dev1, and B in uat'
    );
    expect(describeSales(detail('layoutAssignments', 'Case.Support', 'none', 'Case-B'))).to.equal(
      'Sales uses the page layout B for Case.Support in uat, but none is assigned in dev1'
    );
  });

  it('says user permissions and custom settings in plain words', () => {
    expect(describeSales(detail('userPermissions', 'ApiEnabled', 'on', 'none'))).to.equal('Sales has the user permission API enabled in dev1, but not in uat');
    const entries: [string, string][] = [
      ['customPermissions', 'the custom permission'],
      ['customMetadataTypeAccesses', 'the custom metadata type'],
      ['customSettingAccesses', 'the custom setting'],
    ];
    for (const [tag, thing] of entries) {
      expect(describeSales(detail('property', `${tag}.Approve`, 'on', 'none'))).to.equal(`Sales has ${thing} Approve in dev1, but not in uat`);
    }
  });

  it('says that only the API version differs when one side has none', () => {
    const only = (source: string | null, target: string | null) =>
      describeItem(item({ type: 'ApexClass', apiVersionOnly: true, details: [detail('property', 'apiVersion', source, target)] }), dev1, uat);
    expect(only('61.0', null)).to.equal('Only the API version differs: 61.0 in dev1, not set in uat');
    expect(only(null, '62.0')).to.equal('Only the API version differs: not set in dev1, 62.0 in uat');
  });

  it('compares the rights on fields and objects in words', () => {
    const access = (source: string, target: string) => describeSales(detail('fieldPermissions', 'Account.Rating', source, target));
    expect(access('read, edit', 'read')).to.equal('Sales can read and edit Account.Rating in dev1, but only read it in uat');
    expect(access('read', 'read, edit')).to.equal('Sales can only read Account.Rating in dev1, but read and edit it in uat');
    expect(access('read, edit', 'none')).to.equal('Sales can read and edit Account.Rating in dev1, but has no access to it in uat');
    expect(access('none', 'read')).to.equal('Sales has no access to Account.Rating in dev1, but can read it in uat');
    expect(describeSales(detail('objectPermissions', 'Account', 'read, create, edit', 'read, delete'))).to.equal(
      'Sales can read, create and edit Account in dev1, and read and delete it in uat'
    );
  });

  it('says which side has an access that is only on or off', () => {
    const things: [string, string][] = [
      ['classAccesses', 'the Apex class'],
      ['pageAccesses', 'the Visualforce page'],
      ['flowAccesses', 'the flow'],
      ['applicationVisibilities', 'the app'],
      ['userPermissions', 'the user permission'],
      ['recordTypeVisibilities', 'the record type'],
      ['tabVisibilities', 'the tab'],
      ['tabSettings', 'the tab'],
    ];
    for (const [kind, thing] of things) {
      expect(describeSales(detail(kind, 'Thing', 'on', 'off'))).to.equal(`Sales has ${thing} Thing in dev1, but not in uat`);
      expect(describeSales(detail(kind, 'Thing', 'none', 'on'))).to.equal(`Sales has ${thing} Thing in uat, but not in dev1`);
    }
  });

  it('compares the settings of an app, tab or record type that both sides give', () => {
    expect(describeSales(detail('recordTypeVisibilities', 'Case.Support', 'on, default', 'on'))).to.equal(
      'Sales has the record type Case.Support set to enabled and default in dev1, and to enabled in uat'
    );
    expect(describeSales(detail('tabVisibilities', 'standard-Account', 'DefaultOn', 'DefaultOff'))).to.equal(
      'Sales has the tab standard-Account set to shown by default in dev1, and to hidden by default in uat'
    );
    expect(describeSales(detail('applicationVisibilities', 'Sales_App', 'on, default', 'on'))).to.equal(
      'Sales has the app Sales_App set to enabled and default in dev1, and to enabled in uat'
    );
  });

  it('names the page layout each side uses', () => {
    const layout = (source: string, target: string) => describeSales(detail('layoutAssignments', 'Account', source, target));
    expect(layout('Account-A', 'Account-B')).to.equal('Sales uses the page layout A for Account in dev1, and B in uat');
    expect(layout('Account-A', 'none')).to.equal('Sales uses the page layout A for Account in dev1, but none is assigned in uat');
    expect(layout('none', 'Account-B')).to.equal('Sales uses the page layout B for Account in uat, but none is assigned in dev1');
  });

  it('shows property names as words, and a value that only one side has', () => {
    expect(describeSales(detail('property', 'fieldManageability', 'DeveloperControlled', 'Locked'))).to.equal(
      'Field manageability: DeveloperControlled in dev1, Locked in uat'
    );
    expect(describeSales(detail('property', 'description', 'Mine', null))).to.equal('Description: Mine in dev1, not set in uat');
    expect(describeSales(detail('property', 'description', null, 'Theirs'))).to.equal('Description: not set in dev1, Theirs in uat');
    expect(describeSales(detail('property', 'Step_1.label', 'A', 'B'))).to.equal('Label (Step_1): A in dev1, B in uat');
  });

  it('does not show the internal form of a list of settings', () => {
    const list = JSON.stringify([{ startAddress: '1.1.1.1' }]);
    const sentence = 'The values of Login IP ranges differ between dev1 and uat';
    expect(describeSales(detail('property', 'loginIpRanges', list, null))).to.equal(sentence);
    expect(describeSales(detail('property', 'loginIpRanges', `...${list.slice(2)}`, list))).to.equal(sentence);
    expect(describeValue(detail('property', 'loginIpRanges', list, null), list, 'Profile')).to.equal('');
    expect(describeValue(detail('property', 'loginIpRanges', list, null), null, 'Profile')).to.equal('');
  });

  it('shows an empty value as not set in a report column', () => {
    expect(describeValue(detail('property', 'description', '', 'Theirs'), '', 'Profile')).to.equal('not set');
  });

  it('keeps the capitals of an abbreviation in the name of a user permission', () => {
    expect(describeSales(detail('userPermissions', 'EditHTMLTemplates', 'on', 'none'))).to.equal('Sales has the user permission Edit HTML templates in dev1, but not in uat');
  });

  it('puts the reasons of both sides on one line in a sentence', () => {
    const reason = 'dev1: No access.\r\nuat: Session expired';
    expect(describeItem(item({ status: 'notCompared', reason }), dev1, uat)).to.equal('Could not be compared: dev1: No access; uat: Session expired');
  });

  it('translates the words "API version"', async () => {
    await inLanguage('fr', () => expect(describeSales(detail('property', 'apiVersion', '61.0', '62.0'))).to.match(/^Version d'API\s?: 61\.0/));
  });

  it('agrees in gender with the feminine words of Brazilian Portuguese', async () => {
    const kinds = ['classAccesses', 'pageAccesses', 'tabSettings', 'userPermissions'];
    const differences = [
      ...kinds.map((kind) => detail(kind, 'Thing', 'on, default', 'on')),
      ...['customPermissions', 'customSettingAccesses'].map((tag) => detail('property', `${tag}.Thing`, 'on, default', 'on')),
    ];
    await inLanguage('pt-BR', () => {
      for (const difference of differences) {
        expect(describeSales(difference), `${difference.kind} ${difference.key}`).to.contain('Thing definida como');
      }
    });
  });

  it('addresses the reader as the rules of each language ask', () => {
    const textsOf = (language: string) => Object.entries(fs.readJsonSync(`src/i18n/${language}.json`) as Record<string, string>).filter(([key]) => key.startsWith('orgCompare'));
    const matching = (language: string, pattern: RegExp) => textsOf(language).filter(([, text]) => pattern.test(text)).map(([key]) => key);
    expect(matching('nl', /\b(u|uw)\b/i), 'formal address in Dutch').to.deep.equal([]);
    expect(matching('pl', /\b(Twoj|Twoi|Twój|swoj|sprawdź|wybierz|zaloguj)/i), 'personal address in Polish').to.deep.equal([]);
  });

  it('calls the project by a name that fits the Italian sentences', async () => {
    await inLanguage('it', () => {
      const project: CompareSide = { kind: 'local', label: t('orgCompareYourProject') };
      expect(describeItem(item({ status: 'added' }), project, uat)).to.equal('Solo in locale');
    });
  });

  it('describes every group of the picker in every language', () => {
    for (const locale of ['de', 'en', 'es', 'fr', 'it', 'ja', 'nl', 'pl', 'pt-BR']) {
      const texts = fs.readJsonSync(`src/i18n/${locale}.json`);
      const missing = COMPARE_GROUPS.flatMap((group) => [group.labelKey, group.descriptionKey]).filter((key) => !texts[key]);
      expect(missing, `texts missing in ${locale}`).to.deep.equal([]);
    }
  });

  it('has a name for every group of the picker', () => {
    expect(COMPARE_GROUPS.map((group) => t(group.labelKey))).to.deep.equal([
      'Objects and fields',
      'Page layouts and screens',
      'Automation',
      'User access',
      'Code',
      'Reports and dashboards',
      'Everything else',
    ]);
  });
});
