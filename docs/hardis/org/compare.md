---
title: "hardis:org:compare - Compare two orgs, or a project with an org"
description: "Shows what differs between two orgs, or between the project in the current folder and an org."
---
<!-- This file has been generated with command 'sf hardis:doc:plugin:generate'. Please do not update it manually or it may be overwritten -->
# hardis:org:compare

## Description


## Command Behavior

**Shows what differs between two orgs, or between the project in the current folder and an org.**

Nothing is deployed and nothing is changed: both sides are only read.

Without any flag, the command asks which orgs to compare, then what to compare. You tick groups with plain names (Objects and fields, Page layouts and screens, Automation, User access, Code, Reports and dashboards, Everything else), so you do not need to know the names of the metadata types.

Each item gets one of these results:

- **Only in dev1:** only the source has it (the name shown is the one of your org).
- **Different:** both sides have it, and a sentence says what differs, for example "Sales can read and edit Account.Rating in dev1, but only read it in uat".
- **Only in uat:** only the target has it.
- **The same:** counted, and listed only with `--include-same`.
- **Not compared:** it could not be read on one side. The reason is always given. The command never says that there is no difference when something you picked was left out or could not be compared.

For a flow, the comparison reads the latest version in an org, and the only one that a project holds. When the status differs and the latest version in an org is not active, the sentence says that an older version can still be active there. Two flows that are equal read "The same", even when another version is the active one in an org.

### Source and target

The source (`--source-org`) is where the changes come from. The target (`--target-org`) is where they would go. Give the alias or the username of orgs you are already logged in to.

Without `--source-org`, the source is the project in the current folder. Files matched by `.forceignore` are left out. The files that Salesforce does not store for a Lightning component (the `__tests__` folders, `jsconfig.json` and `.eslintrc.json`) are not compared. It is the same inside a static resource, although Salesforce stores them there.

### What to compare

These flags can be used together, and their choices are added up:

- `--group` takes the id of a group: `objects`, `screens`, `automation`, `access`, `code`, `reports` or `other`. It picks the same metadata types as the group with a plain name in the questions, and can be repeated. `--list-filters` shows what each group holds and, with `--json`, its types.
- `--metadata` takes a metadata type, or a type and a name. It can be repeated:
  - `Flow`: all the flows
  - `CustomObject:Account`: the Account object with its fields, record types, validation rules, list views...
  - `"ApexClass:Invoice*"`: the classes whose name starts with Invoice
  - `"Report:Sales/*"`: the reports of the folder Sales. `Report:Sales` finds nothing, because it is the name of a folder and not of a report. It is the same for dashboards, documents and email templates.
  - `"*"`: everything. It can take a long time.

  A name or a pattern that matches nothing gives a warning, so that a typing mistake is not taken for an absence of differences.
- `--manifest` takes what a `package.xml` lists. A type without any member gives a warning, as nothing is picked for it.
- `--filter` takes a filter you saved.

Profiles and permission sets are always read whole. Pick them with your fields, objects or classes to see who can use the items that are only on one side.

The items of installed packages are left out and counted, unless you add `--include-managed`. Your own fields on their objects are kept.

### Saved filters

A filter keeps a choice of metadata under a name, so that you can compare the same things again, between any orgs. Save one with `--save-filter "My filter"`, or when the command offers it after your choice. With `--save-filter`, `--group`, `--metadata`, `--manifest` or `--filter`, and without `--source-org` nor `--target-org`, the filter is saved and nothing is compared. A filter keeps the groups themselves: when a later version adds a metadata type to a group, the filter compares it too. A filter that already has the same name is replaced. `--list-filters` shows them and `--delete-filter "My filter"` deletes one. Filters are personal: they are stored on your computer, not in the project.

### Access that only the org gives

Deploying a profile of your project does not remove the access that the org gives on top of it, so this access is not a difference. When a compared profile has some, a warning gives the number of accesses and settings and the names of the profiles, and the command does not say that there is no difference.

### Reports

The command writes in `hardis-report/`:

- a CSV file with the differences, and its Excel copy (XLSX) in the `xls` sub-folder. A text of an org that Excel would run as a formula starts with an apostrophe there.
- a `package.xml` of the items that are only in the source or different, that you can use to deploy them. It does not include what is only in the target. When it leaves out the access to these items, a warning names the profiles and permission sets to check.

The names of the files hold the two sides, the day and the time (UTC), so a new comparison does not replace the files of an earlier one.

Use `--skip-report` to write no file.

### Agent Mode

Supports non-interactive execution with `--agent`:

```sh
sf hardis:org:compare --agent --source-org dev1 --target-org uat --metadata CustomObject:Account --metadata Profile
```

In agent mode:

- `--target-org` is required, with at least one of `--group`, `--metadata`, `--manifest` and `--filter`.
- `--source-org` is required when the current folder has no Salesforce project. Otherwise the source defaults to the project.
- No question is asked, and the choice is saved as a filter only with `--save-filter`. No org is needed to save a filter without comparing.

It is the same with `--json` and in CI jobs, where the orgs must already be authenticated. The exit code is 0 when differences are found.

<details markdown="1">
<summary>Technical explanations</summary>

- Both sides are listed first with the Metadata API, always fresh. The items are then retrieved in a temporary folder of the system, and compared in both directions. The files stay there, so that they can be opened: the folders older than two days are deleted at the next run. They hold metadata of the orgs: on a CI runner shared with others, delete the `sfdx-hardis-org-compare-*` folders at the end of the job.
- An item is reported on one side only when the other side is proven not to have it. A listing or a retrieve that fails gives "Not compared". When Salesforce refuses many items and names them one at a time, some items that it could return can be "Not compared" too, but never get a wrong result.
- Both orgs are read with the same API version: the lower of their two latest versions.
- The formatting of the files and the order of entries that have a name are not differences. Most empty tags directly under the item are not differences either, except those whose presence means something, such as the empty list of actions of a page layout. Inside another tag, an empty tag counts: this is how a list view is shared with all internal users.
- Profiles and permission sets are read whole with the `readMetadata` call, then compared entry by entry. Between two orgs, an entry that gives no access equals a missing entry. An entry missing from a Profile of the project is only counted, with a warning, because deploying the Profile does not remove it from the org.
- The `--json` result is `{ source, target, apiVersion, summary, items, ignoredCount, managedCount, allPicksCompared, warnings, warningDetails, reportFiles }`:
  - `summary` counts the items by `status`: `added` (only in the source), `changed`, `removed` (only in the target), `same` and `notCompared`.
  - `apiVersion` is the API version used for both sides, and the one of the `package.xml`.
  - `ignoredCount` counts the items left out by `.forceignore`, and `managedCount` those of installed packages.
  - `allPicksCompared` is false when something picked was left out or could not be compared: do not show "no difference" then.
  - `allPicksCompared` stays true when a profile of the org only has more access than the one of the project, as everything was compared. Look for the code `OrgCompareAccessNotInProject` in `warningDetails`: when it is there, do not show "no difference" either.
  - `reportFiles` lists the files that were written.
- Each item of `items` has its `type`, `name`, `status`, `description` (the plain sentence, in the language of the user), `sourceFile`, `targetFile` and `details`, and also:
  - `typeLabel` (the name of the type in Setup, or its metadata name when it has none here) and `statusLabel`, in the language of the user. `group` is the id of its group.
  - `files` lists every pair of files that differ as `{ source, target }`, the pair of `sourceFile` and `targetFile` first, with null for a side that does not have the file.
  - `files` is empty for an item that is the same, for one that is not compared, and when only the case of the name differs, even if `childrenNotCompared` names items inside it.
  - `detailCount` counts all the differences that belong in `details`, listed or not: `details` stops at 20 differences, except for profiles and permission sets.
  - `unlistedEntries` counts the access of a profile or permission set that differs for items you did not pick, when other metadata is picked too. It is not in `detailCount`: show it next to it, because the item is different even when `details` is empty. To list this access, compare only profiles and permission sets.
  - `notInSource` counts the entries of the org that a Profile of the project does not have. It is not in `detailCount`: show it as a note, not as differences, because deploying the Profile leaves them as they are, and the item can be the same.
  - `targetName` is there when only the case of the name differs in the target, with `nameCaseOnly` when nothing else differs.
  - `contentDiffers` is there when files that are not XML differ, and `childrenNotCompared` names the items inside a different one that were not compared.
- Each entry of `details` has its raw `source` and `target`, and the same values in plain words in `sourceText` and `targetText`. It has no `source` nor `target` value when the setting is not plain text, such as picklist values, and `otherOrderOnly` when only the order differs (with `otherOrderInside` when it is the order of what the entries hold).
- `warningDetails` gives each warning as `{ code, message, names }`, where `names` is there when the warning is about named picks, types or items, and holds them all. For a filters file that is damaged or can not be read, `names` holds the path of that file. After the warnings come `OrgCompareItemsIgnored` and `OrgCompareItemsManaged`, for the items that `ignoredCount` and `managedCount` count. The codes are stable: `OrgCompareAccessNotCompared` names the types to pick to compare access, `OrgCompareAccessNotInProject` the profiles that have more access in the org than in the project, `OrgCompareManifestTypesWithoutMembers` the types of the `package.xml` that list no member, and `OrgCompareStandardFieldsNotCompared` and `OrgComparePicksInsideOthers` name the picks to add.
- With `--json`, an error has a stable `name`, and what it is about in `data`: `OrgCompareLoginFailed` (`side` is source or target, `org`), `OrgCompareListingFailed` (`side`, `org`), `OrgCompareSameOrg` (`source`, `target`), `OrgCompareSourceMissing`, `OrgCompareTargetMissing`, `OrgCompareNothingPicked`, `OrgCompareUnknownType` (`type`), `OrgCompareUnknownGroup` (`group`, `validIds`), `OrgCompareUnknownFilter` (`name`, `savedFilters`), `OrgComparePickWithoutName` (`pick`), `OrgCompareManifestNotRead` (`file`), `OrgCompareFiltersDamaged` (`file`), `OrgCompareFiltersNotRead` (`file`) and `OrgCompareFilterWithoutName`.
- When `SFDX_HARDIS_PROGRESS_FILE` is set (the VS Code screen sets it), each step is appended to that file as one JSON line: `connecting`, `listingSource`, `listingTarget`, `itemsFoundSource`, `itemsFoundTarget`, `readingAccess`, `comparing` and `writingReports`. `readingAccess` and `writingReports` are there only when they are done. The whole profiles are read while the items are retrieved. When an org needs several batches, `comparing` comes again for each one with `current` and `total`, and `total` can change on the way.
- `--list-filters --json` returns `{ filters, groups, warnings, warningDetails }`, and each group has its `id`, `label`, `description` and `types`. A filter has a `name`, `picks`, `includeManaged`, and `groups` when it has some: the types of its groups are not in its `picks`. When the file of the filters is damaged, `filters` is empty and a warning says so. `--delete-filter --json` returns `{ deletedFilter }`. `--save-filter --json` without any org returns `{ savedFilter }`. None of them needs an org.
- The filters are stored in `~/.sfdx/sfdx-hardis-compare-filters.json`.
</details>


## Reports

The command writes these reports in the `hardis-report` folder of the project: a CSV file, and its Excel copy (XLSX) in the `xls` sub-folder.

### Org comparison

One row per item that differs and one per difference inside it, in plain words, with the value on each side and the reason when an item could not be compared.

Files: `org-compare-*.csv`, `xls/org-compare-*.xlsx`

## Parameters

| Name            |  Type   | Description                                                                                                                                            | Default | Required | Options |
|:----------------|:-------:|:-------------------------------------------------------------------------------------------------------------------------------------------------------|:-------:|:--------:|:-------:|
| agent           | boolean | Run in non-interactive mode for agents and automation                                                                                                  |         |          |         |
| debug<br/>-d    | boolean | Activate debug mode (more logs)                                                                                                                        |         |          |         |
| delete-filter   | option  | Delete the saved filter that has this name, without comparing                                                                                          |         |          |         |
| filter          | option  | Name of a saved filter that says what to compare                                                                                                       |         |          |         |
| flags-dir       | option  | Import flag values from a directory.                                                                                                                   |         |          |         |
| group           | option  | Id of a group to compare: objects, screens, automation, access, code, reports or other. Can be repeated                                                |         |          |         |
| include-managed | boolean | Also compare the items of managed packages                                                                                                             |         |          |         |
| include-same    | boolean | Also list the items that are the same on both sides                                                                                                    |         |          |         |
| json            | boolean | Format output as json.                                                                                                                                 |         |          |         |
| list-filters    | boolean | Show the saved filters and the ready-made groups of metadata, without comparing                                                                        |         |          |         |
| manifest        | option  | Path of a package.xml that lists what to compare                                                                                                       |         |          |         |
| metadata        | option  | What to compare: Type, Type:Name or "Type:Pattern*" (for example CustomObject:Account). Can be repeated. "*" compares everything                       |         |          |         |
| save-filter     | option  | Save what is picked as a filter with this name, replacing the filter that already has it. Without --source-org and --target-org, only saves the filter |         |          |         |
| skip-report     | boolean | Do not write the CSV, Excel and package.xml files                                                                                                      |         |          |         |
| skipauth        | boolean | Skip authentication check when a default username is required                                                                                          |         |          |         |
| source-org      | option  | Alias or username of the org the changes come from. Without it, the project in the current folder is compared                                          |         |          |         |
| target-org      | option  | Alias or username of the org to compare with                                                                                                           |         |          |         |
| websocket       | option  | Websocket host:port for VsCode SFDX Hardis UI integration                                                                                              |         |          |         |

## Examples

```shell
$ sf hardis:org:compare
```

```shell
$ sf hardis:org:compare --source-org dev1 --target-org uat
```

```shell
$ sf hardis:org:compare --source-org dev1 --target-org uat --group objects --group access
```

```shell
$ sf hardis:org:compare --source-org dev1 --target-org uat --metadata CustomObject:Account --metadata Profile --metadata PermissionSet
```

```shell
$ sf hardis:org:compare --target-org uat --manifest manifest/package.xml
```

```shell
$ sf hardis:org:compare --source-org dev1 --target-org uat --metadata "Report:Sales/*" --save-filter "Sales reports"
```

```shell
$ sf hardis:org:compare --source-org dev1 --target-org uat --filter "Sales reports"
```

```shell
$ sf hardis:org:compare --metadata Flow --metadata Profile --save-filter "Flows and access"
```

```shell
$ sf hardis:org:compare --list-filters
```

```shell
$ sf hardis:org:compare --agent --source-org dev1 --target-org uat --metadata Flow --json
```


