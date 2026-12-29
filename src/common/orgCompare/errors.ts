import { SfError } from '@salesforce/core';

/** Read by the VS Code screen: a published code must not change */
export type CompareErrorCode =
  | 'OrgCompareFilterWithoutName'
  | 'OrgCompareFiltersDamaged'
  | 'OrgCompareFiltersNotRead'
  | 'OrgCompareListingFailed'
  | 'OrgCompareLoginFailed'
  | 'OrgCompareManifestNotRead'
  | 'OrgCompareNothingPicked'
  | 'OrgComparePickWithoutName'
  | 'OrgCompareSameOrg'
  | 'OrgCompareSourceMissing'
  | 'OrgCompareTargetMissing'
  | 'OrgCompareUnknownFilter'
  | 'OrgCompareUnknownGroup'
  | 'OrgCompareUnknownType';

/** The code is the name of the error, which --json also gives as its code */
export function compareError(name: CompareErrorCode, message: string, data?: Record<string, unknown>, cause?: Error): SfError {
  return SfError.create({ name, message, data: data as any, cause });
}
