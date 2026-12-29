import type { FilePair } from './compareContent.js';
import type { CompareErrorCode } from './errors.js';

export type CompareStatus = 'added' | 'changed' | 'removed' | 'same' | 'notCompared';
export interface MetadataPick { type: string; pattern: string }            // pattern '*' = all
export interface ListedItem {
  type: string; name: string; managed: boolean; fileName?: string;
  problem?: string; // why its content can not be told apart from the one of another item
}
export interface ItemListing {
  items: ListedItem[]; failedTypes: Map<string, string>; ignoredCount: number;
  leftOutKeys?: Set<string>; // managed and ignored items that the listing rules took out, by ignoringCase
  otherCaseItems?: ListedItem[]; // items that the picks would name if they ignored case
  unavailableTypes?: Set<string>; // the failed types that the org does not support at all
  ignoredItems?: ListedItem[]; // items left out by the .forceignore of the project, included in ignoredCount
}
// source and target are both null for a setting that is not plain text, such as a list
export interface CompareDetail {
  kind: string; key: string; status: CompareStatus | 'notInSource'; source: string | null; target: string | null; description?: string;
  sourceText?: string; targetText?: string; // the values as a person reads them, set by runOrgCompare
  otherOrderOnly?: boolean; // both sides have the same entries, in another order
  otherOrderInside?: boolean; // with otherOrderOnly: the entries keep their places, what they hold does not
}
export interface CompareItem {
  type: string; name: string; status: CompareStatus; description: string;
  sourceFile: string | null; targetFile: string | null; details: CompareDetail[];
  typeLabel?: string; group?: string; statusLabel?: string; // words for the screen, always set by runOrgCompare
  detailCount?: number; // the differences that belong in details, also those past its limit, always set by runOrgCompare
  files?: FilePair[]; // the files that differ, the pair to open first, always set by runOrgCompare
  reason?: string; accessChanges?: number;
  unlistedEntries?: number; // access that differs, about items that were not picked: to show next to detailCount, which leaves it out
  notInSource?: number; // entries that a Profile of the project does not have: to show as a note, never as differences
  accessChangedIn?: { type: string; name: string }[]; // profiles and permission sets behind accessChanges
  apiVersionOnly?: boolean;
  contentDiffers?: boolean; // files that are not XML differ, or something that no detail tells
  childrenNotCompared?: string[]; // items inside this one that differ and have no result of their own, such as "FieldSet:Account.Main"
  targetName?: string; // the name in the target, when only its case differs from the one in the source
  nameCaseOnly?: boolean; // the content is the same, only the case of the name differs
}
export interface CompareSide { kind: 'org' | 'local'; label: string }
/** Read by the VS Code screen: a published code must not change */
export type CompareWarningCode =
  | 'OrgCompareAccessNotCompared'
  | 'OrgCompareAccessNotInPackage'
  | 'OrgCompareAccessNotInProject'
  | 'OrgCompareAccessUnknown'
  | 'OrgCompareItemsIgnored'
  | 'OrgCompareItemsManaged'
  | 'OrgCompareManifestTypesWithoutMembers'
  | 'OrgComparePicksIgnored'
  | 'OrgComparePicksInsideOthers'
  | 'OrgComparePicksManaged'
  | 'OrgComparePicksMaybeFolders'
  | 'OrgComparePicksNotFound'
  | 'OrgComparePicksNotInProject'
  | 'OrgComparePicksNotListed'
  | 'OrgComparePicksNothingInside'
  | 'OrgComparePicksOnlyInParts'
  | 'OrgComparePicksUnknownType'
  | 'OrgCompareStandardFieldsNotCompared'
  | 'OrgCompareTypesNotAvailable';
export interface CompareWarning {
  code: CompareWarningCode | CompareErrorCode; message: string;
  names?: string[]; // all the names, where the message can give the first ones only
}
export interface CompareResult {
  source: CompareSide; target: CompareSide; apiVersion: string; summary: Record<CompareStatus, number>; items: CompareItem[]; ignoredCount: number;
  managedCount: number; // items of installed packages left out, those also ignored apart
  allPicksCompared: boolean; // false when something picked was left out or could not be compared, even if no difference was found
  warnings: string[];
  warningDetails: CompareWarning[]; // the warnings, then the counts of the ignored and managed items
  reportFiles: string[];
}
