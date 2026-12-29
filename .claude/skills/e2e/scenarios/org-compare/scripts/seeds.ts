// The metadata of the two-org check: the same project for both orgs, then what an admin changed in each one.
// Every item starts with "Lc" or is a small change on a standard item, so that it is easy to find and to remove.
import AdmZip from 'adm-zip';

export type SeedFiles = Record<string, string | Buffer>;

export const API_VERSION = '66.0';

const text = (tag: string, value: string | number | boolean) => `<${tag}>${value}</${tag}>`;
const tags = (values: Record<string, string | number | boolean>) => Object.entries(values).map(([tag, value]) => text(tag, value)).join('');
const xml = (root: string, body: string, attributes = '') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="http://soap.sforce.com/2006/04/metadata"${attributes}>\n${body.replace(/><(?!\/)/g, '>\n<')}\n</${root}>\n`;

const field = (name: string, label: string, type: string, body = '') => xml('CustomField', `${tags({ fullName: name, label, type })}${body}`);
const apex = (folder: string, extension: string, type: string, name: string, code: string, version = API_VERSION): SeedFiles => ({
  [`${folder}/${name}.${extension}`]: code,
  [`${folder}/${name}.${extension}-meta.xml`]: xml(type, tags({ apiVersion: version, status: 'Active' })),
});
const apexClass = (name: string, code: string) => apex('classes', 'cls', 'ApexClass', name, code);
const labels = (values: Record<string, string>) =>
  xml('CustomLabels', Object.entries(values).map(([name, value]) => `<labels>${tags({ fullName: name, language: 'en_US', protected: false, shortDescription: name, value })}</labels>`).join(''));
const fieldAccess = (name: string, readable: boolean, editable: boolean) => `<fieldPermissions>${tags({ editable, field: name, readable })}</fieldPermissions>`;
const classAccess = (name: string, enabled: boolean) => `<classAccesses>${tags({ apexClass: name, enabled })}</classAccesses>`;
const appAccess = (visible: boolean) => `<applicationVisibilities>${tags({ application: 'Lc_App', default: false, visible })}</applicationVisibilities>`;
const objectAccess = (allowCreate: boolean, allowDelete: boolean, viewAllRecords: boolean) =>
  `<objectPermissions>${tags({ allowCreate, allowDelete, allowEdit: true, allowRead: true, modifyAllRecords: false, object: 'Lc_Thing__c', viewAllRecords })}</objectPermissions>`;

const picklist = (values: string[], label = 'Lc Pick') =>
  field(
    'Lc_Pick__c',
    label,
    'Picklist',
    `<required>false</required><valueSet><restricted>true</restricted><valueSetDefinition><sorted>false</sorted>${values.map((value) => `<value>${tags({ fullName: value, default: false, label: value })}</value>`).join('')}</valueSetDefinition></valueSet>`
  );
const layout = (fields: string[]) => {
  const items = fields.map((name) => `<layoutItems>${tags({ behavior: name === 'Name' ? 'Required' : 'Edit', field: name })}</layoutItems>`).join('');
  const section = `<layoutSections>${tags({ customLabel: false, detailHeading: false, editHeading: true, label: 'Information' })}<layoutColumns>${items}</layoutColumns><layoutColumns/><style>TwoColumnsTopToBottom</style></layoutSections>`;
  return xml('Layout', `${section}${tags({ showEmailCheckbox: false, showHighlightsPanel: false, showInteractionLogPanel: false, showRunAssignmentRulesCheckbox: false, showSubmitAndAttachButton: false })}`);
};
const sharedProfile = (numberIsEditable: boolean, layoutName: string, moreFields = '') =>
  xml(
    'Profile',
    `${appAccess(true)}${classAccess('LcCalc', true)}<custom>true</custom>${moreFields}${fieldAccess('Account.Lc_Shared__c', true, true)}${fieldAccess('Lc_Thing__c.Lc_Number__c', true, numberIsEditable)}${fieldAccess('Lc_Thing__c.Lc_Date__c', true, true)}` +
      `<layoutAssignments><layout>Lc_Thing__c-${layoutName}</layout></layoutAssignments>${objectAccess(true, false, false)}<tabVisibilities>${tags({ tab: 'Lc_Thing__c', visibility: 'DefaultOn' })}</tabVisibilities><userLicense>Salesforce</userLicense>`
  );
const sharedPermissionSet = (more = '') => xml('PermissionSet', `${more}${fieldAccess('Lc_Thing__c.Lc_Text__c', true, true)}${tags({ hasActivationRequired: false, label: 'Lc PS' })}${objectAccess(false, false, false)}`);
const validationRule = (active: boolean) =>
  xml('ValidationRule', tags({ fullName: 'Lc_Rule', active, errorConditionFormula: 'Lc_Number__c &lt; 0', errorMessage: 'The number can not be negative' }));
const report = (columns: string[]) =>
  xml(
    'Report',
    `${columns.map((name) => `<columns>${text('field', name)}</columns>`).join('')}${tags({ format: 'Tabular', name: 'Lc Report' })}<params>${tags({ name: 'co', value: 1 })}</params>` +
      `${tags({ reportType: 'CustomEntity$Lc_Thing__c', scope: 'organization', showDetails: true, showGrandTotal: true, showSubTotals: true })}<timeFrameFilter>${tags({ dateColumn: 'CUST_CREATED_DATE', interval: 'INTERVAL_CUSTOM' })}</timeFrameFilter>`
  );
const flow = (assignedValue: string, status: string) =>
  xml(
    'Flow',
    `<apiVersion>${API_VERSION}</apiVersion><assignments>${tags({ name: 'Set_It', label: 'Set It', locationX: 50, locationY: 50 })}<assignmentItems>${tags({ assignToReference: 'out', operator: 'Assign' })}<value>${text('stringValue', assignedValue)}</value></assignmentItems></assignments>` +
      `${tags({ environments: 'Default', interviewLabel: 'Lc Flow', label: 'Lc Flow', processType: 'AutoLaunchedFlow' })}<start>${tags({ locationX: 0, locationY: 0 })}<connector>${text('targetReference', 'Set_It')}</connector></start>${text('status', status)}` +
      `<variables>${tags({ name: 'out', dataType: 'String', isCollection: false, isInput: false, isOutput: true })}</variables>`
  );
const lightningComponent = (greeting: string): SeedFiles => ({
  'lwc/lcHello/lcHello.js': `import { LightningElement } from 'lwc';\n\nexport default class LcHello extends LightningElement {\n    greeting = '${greeting}';\n}\n`,
  'lwc/lcHello/lcHello.html': '<template>\n    <p>{greeting}</p>\n</template>\n',
  'lwc/lcHello/lcHello.js-meta.xml': xml('LightningComponentBundle', `${tags({ apiVersion: API_VERSION, isExposed: true, masterLabel: 'Lc Hello' })}<targets>${text('target', 'lightning__AppPage')}</targets>`),
});
const auraComponent = (color: string): SeedFiles => ({
  'aura/LcAura/LcAura.cmp': '<aura:component>\n    <p>Lc Aura</p>\n</aura:component>\n',
  'aura/LcAura/LcAura.css': `.THIS p {\n    color: ${color};\n}\n`,
  'aura/LcAura/LcAura.cmp-meta.xml': xml('AuraDefinitionBundle', tags({ apiVersion: API_VERSION, description: 'Lc Aura' })),
});
const styles = (color: string): SeedFiles => ({
  'staticresources/LcRes.css': `.lc { color: ${color}; }\n`,
  'staticresources/LcRes.resource-meta.xml': xml('StaticResource', tags({ cacheControl: 'Public', contentType: 'text/css' })),
});
const calculator = (formula: string) => apexClass('LcCalc', `public with sharing class LcCalc {\n    public static Integer twice(Integer n) {\n        return ${formula};\n    }\n}\n`);
const linesClass = "public with sharing class LcLines {\n    public static String hi() {\n        return 'hi';\n    }\n}\n";
const triggerCode = "trigger LcThingTrigger on Lc_Thing__c (before insert) {\n    for (Lc_Thing__c t : Trigger.new) {\n        t.Lc_Text__c = t.Lc_Text__c == null ? 'new' : t.Lc_Text__c;\n    }\n}\n";
const trigger = (version: string) => apex('triggers', 'trigger', 'ApexTrigger', 'LcThingTrigger', triggerCode, version);
const folder = (type: string, name: string) => xml(type, tags({ accessType: 'Public', name, publicFolderAccess: 'ReadWrite' }));

/** The project that both orgs receive first */
export function sharedProject(): SeedFiles {
  const thing = 'objects/Lc_Thing__c/';
  const lookup = tags({ deleteConstraint: 'SetNull', referenceTo: 'Account', relationshipLabel: 'Lc Things', relationshipName: 'Lc_Things' });
  return {
    [`${thing}Lc_Thing__c.object-meta.xml`]: xml(
      'CustomObject',
      `${tags({ deploymentStatus: 'Deployed', enableReports: true, label: 'Lc Thing' })}<nameField>${tags({ label: 'Lc Thing Name', type: 'Text' })}</nameField>${tags({ pluralLabel: 'Lc Things', sharingModel: 'ReadWrite' })}`
    ),
    [`${thing}fields/Lc_Text__c.field-meta.xml`]: field('Lc_Text__c', 'Lc Text', 'Text', text('length', 80)),
    [`${thing}fields/Lc_Number__c.field-meta.xml`]: field('Lc_Number__c', 'Lc Number', 'Number', tags({ precision: 10, scale: 2 })),
    [`${thing}fields/Lc_Date__c.field-meta.xml`]: field('Lc_Date__c', 'Lc Date', 'Date'),
    [`${thing}fields/Lc_Account__c.field-meta.xml`]: field('Lc_Account__c', 'Lc Account', 'Lookup', lookup),
    [`${thing}fields/Lc_Pick__c.field-meta.xml`]: picklist(['Red', 'Green', 'Blue']),
    [`${thing}recordTypes/Lc_Main.recordType-meta.xml`]: xml(
      'RecordType',
      `${tags({ fullName: 'Lc_Main', active: true, label: 'Lc Main' })}<picklistValues>${text('picklist', 'Lc_Pick__c')}${['Red', 'Green'].map((value) => `<values>${tags({ fullName: value, default: false })}</values>`).join('')}</picklistValues>`
    ),
    [`${thing}validationRules/Lc_Rule.validationRule-meta.xml`]: validationRule(true),
    [`${thing}listViews/Lc_List.listView-meta.xml`]: xml('ListView', '<fullName>Lc_List</fullName><columns>NAME</columns><columns>Lc_Number__c</columns><filterScope>Everything</filterScope><label>Lc List</label>'),
    'objects/Account/fields/Lc_Shared__c.field-meta.xml': field('Lc_Shared__c', 'Tier', 'Text', text('length', 40)),
    'layouts/Lc_Thing__c-Lc Thing Layout.layout-meta.xml': layout(['Name', 'Lc_Text__c', 'Lc_Number__c']),
    'layouts/Lc_Thing__c-Lc Other Layout.layout-meta.xml': layout(['Name']),
    'layouts/Lc_Thing__c-Lc Both 100%25 Layout.layout-meta.xml': layout(['Name']),
    ...calculator('n * 2'),
    ...apexClass('LcLines', linesClass),
    ...trigger(API_VERSION),
    ...lightningComponent('Hello'),
    ...auraComponent('red'),
    ...styles('red'),
    'labels/CustomLabels.labels-meta.xml': labels({ Lc_One: 'One', Lc_Two: 'Two', Lc_Three: 'Three' }),
    'flows/Lc_Flow.flow-meta.xml': flow('x', 'Active'),
    'reports/LcFolder.reportFolder-meta.xml': folder('ReportFolder', 'LcFolder'),
    'reports/LcFolder/Lc_Report.report-meta.xml': report(['CUST_NAME', 'Lc_Thing__c.Lc_Number__c']),
    'documents/LcDocs.documentFolder-meta.xml': folder('DocumentFolder', 'LcDocs'),
    'documents/LcDocs/Lc_Doc.txt': 'A document\n',
    'documents/LcDocs/Lc_Doc.txt-meta.xml': xml('Document', tags({ internalUseOnly: false, name: 'Lc Doc', public: false })),
    'tabs/Lc_Thing__c.tab-meta.xml': xml('CustomTab', tags({ customObject: true, motif: 'Custom53: Bell' })),
    'applications/Lc_App.app-meta.xml': xml(
      'CustomApplication',
      `${tags({ defaultLandingTab: 'standard-home', formFactors: 'Large', isNavAutoTempTabsDisabled: false, isNavPersonalizationDisabled: false, label: 'Lc App', navType: 'Standard' })}<tabs>standard-home</tabs><tabs>Lc_Thing__c</tabs>${text('uiType', 'Lightning')}`
    ),
    'permissionsets/Lc_PS.permissionset-meta.xml': sharedPermissionSet(),
    'profiles/Lc Shared Profile.profile-meta.xml': sharedProfile(true, 'Lc Thing Layout'),
  };
}

/** What was changed in the source org */
export function sourceChanges(namespace: string | null): SeedFiles {
  return {
    ...changesOfBoth(namespace, true),
    'objects/Account/fields/Lc_OnlyA__c.field-meta.xml': field('Lc_OnlyA__c', 'Only A', 'Text', text('length', 40)),
    'profiles/Lc Shared Profile.profile-meta.xml': sharedProfile(true, 'Lc Thing Layout', fieldAccess('Account.Lc_OnlyA__c', true, true)),
    'permissionsets/Lc_PS.permissionset-meta.xml': sharedPermissionSet(fieldAccess('Account.Lc_OnlyA__c', true, false)),
    'layouts/Lc_Thing__c-Lc %2850%25%29 R%26D Layout.layout-meta.xml': layout(['Name']),
    ...apexClass('LcCase', 'public class LcCase { }\n'),
  };
}

/** What was changed in the target org */
export function targetChanges(namespace: string | null): SeedFiles {
  return {
    ...changesOfBoth(namespace, false),
    'objects/Account/fields/Lc_Shared__c.field-meta.xml': field('Lc_Shared__c', 'Level', 'Text', text('length', 40)),
    'objects/Lc_Thing__c/fields/Lc_Pick__c.field-meta.xml': picklist(['Blue', 'Red', 'Green']),
    'objects/Lc_Thing__c/validationRules/Lc_Rule.validationRule-meta.xml': validationRule(false),
    'objects/Lc_Thing__c/fieldSets/Lc_Set.fieldSet-meta.xml': xml(
      'FieldSet',
      `<fullName>Lc_Set</fullName><availableFields>${tags({ field: 'Lc_Text__c', isFieldManaged: false, isRequired: false })}</availableFields>${tags({ description: 'Set', label: 'Lc Set' })}`
    ),
    'layouts/Lc_Thing__c-Lc Thing Layout.layout-meta.xml': layout(['Name', 'Lc_Number__c', 'Lc_Text__c']),
    'profiles/Lc Shared Profile.profile-meta.xml': sharedProfile(false, 'Lc Other Layout'),
    'permissionsets/Lc_PS.permissionset-meta.xml': sharedPermissionSet(classAccess('LcCalc', true)),
    'permissionsets/Lc_PSB.permissionset-meta.xml': xml('PermissionSet', `${fieldAccess('Lc_Thing__c.Lc_Text__c', true, false)}${tags({ hasActivationRequired: false, label: 'Lc PSB' })}`),
    ...calculator('n + n'),
    ...apexClass('LcLines', linesClass.replace(/\n/g, '\r\n')),
    ...apexClass('LcOnlyB', 'public with sharing class LcOnlyB {\n    public static Integer one() {\n        return 1;\n    }\n}\n'),
    ...apexClass('LCCASE', 'public class LCCASE { }\n'),
    ...trigger('65.0'),
    ...lightningComponent('Bonjour'),
    ...styles('blue'),
    'flows/Lc_Flow.flow-meta.xml': flow('changed', 'Draft'),
    'reports/LcFolder/Lc_Report.report-meta.xml': report(['CUST_NAME', 'Lc_Thing__c.Lc_Number__c', 'Lc_Thing__c.Lc_Text__c']),
  };
}

// Items that both orgs have, each with its own value
function changesOfBoth(namespace: string | null, isSource: boolean): SeedFiles {
  const either = <T>(inSource: T, inTarget: T) => (isSource ? inSource : inTarget);
  const longText = '0123456789'.repeat(28);
  const inOrg = (name: string) => (namespace ? `${namespace}__${name}` : name);
  const loginRange = `<loginIpRanges>${tags({ description: 'Office', endAddress: either('10.0.0.9', '10.0.0.99'), startAddress: '10.0.0.1' })}</loginIpRanges>`;
  return {
    ...auraComponent(either('red', 'blue')),
    'staticresources/LcZip.resource': zipOf(either(2020, 2024), either(['a.txt', 'b/c.txt'], ['b/c.txt', 'a.txt'])),
    'staticresources/LcZip.resource-meta.xml': xml('StaticResource', tags({ cacheControl: 'Public', contentType: 'application/zip' })),
    'labels/CustomLabels.labels-meta.xml': labels({
      ...either<Record<string, string>>({}, { Lc_Two: 'Deux', Lc_Extra: 'Extra' }),
      Lc_Long: longText + either(' first', ' second'),
      Lc_Num: either('1.0', '1.00'),
      Lc_Zero: either('007', '7'),
      Lc_Entity: either('a &amp;lt; b', 'a &lt; b'),
      Lc_Lines: either('one\ntwo', 'one two'),
      Lc_Space: either('a  b', 'a b'),
    }),
    'globalValueSets/Lc_Gvs.globalValueSet-meta.xml': xml(
      'GlobalValueSet',
      `<customValue>${tags({ fullName: 'One', default: false, label: 'One' })}</customValue>${tags({ masterLabel: either('Lc Gvs', 'Lc Gvs B'), sorted: false })}`
    ),
    'objects/Lc_Conf__mdt/Lc_Conf__mdt.object-meta.xml': xml('CustomObject', tags({ label: 'Lc Conf', pluralLabel: 'Lc Confs', visibility: 'Public' })),
    'objects/Lc_Conf__mdt/fields/Lc_Val__c.field-meta.xml': field('Lc_Val__c', 'Lc Val', 'Text', tags({ fieldManageability: 'DeveloperControlled', length: 50 })),
    'customMetadata/Lc_Conf.One.md-meta.xml': xml(
      'CustomMetadata',
      `${tags({ label: 'One', protected: false })}<values><field>Lc_Val__c</field><value xsi:type="xsd:string">${either('alpha', 'beta')}</value></values>`,
      ' xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"'
    ),
    'objects/Account/fields/Phone.field-meta.xml': xml('CustomField', `<fullName>Phone</fullName>${either('', '<inlineHelpText>With the country code</inlineHelpText>')}<trackFeedHistory>false</trackFeedHistory>`),
    'objects/Lc_Thing__c/webLinks/Lc_Link.webLink-meta.xml': xml(
      'WebLink',
      tags({
        fullName: 'Lc_Link', availability: 'online', displayType: 'link', encodingKey: 'UTF-8', hasMenubar: false, hasScrollbars: true, hasToolbar: false, height: 600, isResizable: true, linkType: 'url',
        masterLabel: 'Lc Link', openType: 'newWindow', position: 'none', protected: false, showsLocation: false, showsStatus: false, url: `https://example.com/${either('a', 'b')}`,
      })
    ),
    'workflows/Lc_Thing__c.workflow-meta.xml': xml(
      'Workflow',
      `<fieldUpdates>${tags({ fullName: 'Lc_Update', field: 'Lc_Text__c', literalValue: either('x', 'y'), name: 'Lc Update', notifyAssignee: false, operation: 'Literal', protected: false, reevaluateOnChange: false })}</fieldUpdates>`
    ),
    'objects/Lc_Priv__c/Lc_Priv__c.object-meta.xml': xml(
      'CustomObject',
      `${tags({ deploymentStatus: 'Deployed', description: either('First text', 'Second text'), label: 'Lc Priv' })}<nameField>${tags({ label: 'Lc Priv Name', type: 'Text' })}</nameField>${tags({ pluralLabel: 'Lc Privs', sharingModel: 'Private' })}`
    ),
    'groups/Lc_Group.group-meta.xml': xml('Group', tags({ doesIncludeBosses: false, name: 'Lc Group' })),
    'sharingRules/Lc_Priv__c.sharingRules-meta.xml': xml(
      'SharingRules',
      `<sharingCriteriaRules>${tags({ fullName: 'Lc_Share', accessLevel: either('Read', 'Edit'), label: 'Lc Share' })}<sharedTo><allInternalUsers></allInternalUsers></sharedTo><criteriaItems>${tags({ field: 'Name', operation: 'equals', value: 'x' })}</criteriaItems><includeRecordsOwnedByAll>true</includeRecordsOwnedByAll></sharingCriteriaRules>` +
        `<sharingOwnerRules>${tags({ fullName: 'Lc_Owner', accessLevel: 'Read', label: 'Lc Owner' })}<sharedTo><group>Lc_Group</group></sharedTo><sharedFrom><allInternalUsers></allInternalUsers></sharedFrom></sharingOwnerRules>`
    ),
    'customPermissions/Lc_Perm.customPermission-meta.xml': xml('CustomPermission', tags({ isLicensed: false, label: 'Lc Perm' })),
    'profiles/Lc Rights.profile-meta.xml': xml(
      'Profile',
      `${appAccess(isSource)}${either(classAccess('LcCalc', false), '')}<custom>true</custom>${loginRange}${objectAccess(true, !isSource, !isSource)}` +
        `<recordTypeVisibilities>${tags({ default: true, recordType: 'Lc_Thing__c.Lc_Main', visible: true })}</recordTypeVisibilities><tabVisibilities>${tags({ tab: 'Lc_Thing__c', visibility: either('DefaultOn', 'Hidden') })}</tabVisibilities><userLicense>Salesforce</userLicense>` +
        `<userPermissions>${tags({ enabled: true, name: 'ViewRoles' })}</userPermissions><userPermissions>${tags({ enabled: isSource, name: 'ViewSetup' })}</userPermissions>`
    ),
    'permissionsets/Lc_PS2.permissionset-meta.xml': xml(
      'PermissionSet',
      `${either('', `<customPermissions>${tags({ enabled: true, name: 'Lc_Perm' })}</customPermissions>`)}${tags({ hasActivationRequired: false, label: either('Lc PS2', 'Lc PS2 renamed') })}${objectAccess(true, false, false)}` +
        `${either(`<recordTypeVisibilities>${tags({ recordType: 'Lc_Thing__c.Lc_Main', visible: true })}</recordTypeVisibilities>`, '')}<tabSettings>${tags({ tab: 'Lc_Thing__c', visibility: either('Visible', 'Available') })}</tabSettings>`
    ),
    // Salesforce wants the namespace of the org here, even for its own permission sets
    'permissionsetgroups/Lc_PSG.permissionsetgroup-meta.xml': xml(
      'PermissionSetGroup',
      `${tags({ hasActivationRequired: false, label: 'Lc PSG' })}${either(['Lc_PS2'], ['Lc_PS2', 'Lc_PS']).map((name) => text('permissionSets', inOrg(name))).join('')}`
    ),
    'email/LcMail.emailFolder-meta.xml': folder('EmailFolder', 'LcMail'),
    'email/LcMail/Lc_Mail.email': `Hello ${either('one', 'two')}\n`,
    'email/LcMail/Lc_Mail.email-meta.xml': xml('EmailTemplate', tags({ available: true, encodingKey: 'UTF-8', name: 'Lc Mail', style: 'none', subject: 'Hi', type: 'text', uiType: 'Aloha' })),
  };
}

// The same files with other dates and in another order: not a difference
function zipOf(year: number, names: string[]): Buffer {
  const zip = new AdmZip(undefined, { noSort: true });
  for (const name of names) {
    zip.addFile(name, Buffer.from(`content of ${name}`)).header.time = new Date(year, 0, 1);
  }
  return zip.toBuffer();
}
