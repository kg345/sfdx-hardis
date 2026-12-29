# Org comparison: check with two real orgs

Proves that `sf hardis:org:compare` tells the truth about two real orgs. Real orgs do not answer like
hand-made fakes: they return clean rules in another order in each org, list items that they never return,
write names in another case, or leave empty tags out. This scenario seeds two blank scratch orgs with
known differences, checks the answers of the command against what the orgs really returned, and
records these answers for the unit tests. About 6 minutes, most of it waiting for deployments.

The feature: `src/common/orgCompare/` and `src/commands/hardis/org/compare.ts`. Run it when they
change in a way that the recordings can not show: a new call to Salesforce, a new type, a new API
version.

What it proves:

- **Every difference has a row, and every row a difference.** The files and the profiles that the orgs
  returned are compared again by a small separate implementation (`rules.ts`), entry by entry: the value
  that a row gives for a side must be the one of that side, and an identical item has a row too.
- **An org has no difference with a copy of itself.** Run on the recorded answers, as the command refuses
  to compare an org with itself.
- **The sides can be swapped**: same rows, same details, same counts, the other way round.
- **Every row is ready for the screen**: the name of its type, its group, the words of its status, the count of
  its differences and its files.
- **The recordings are faithful**: the same comparison run on the recorded answers gives the same rows,
  statuses and sentences as the live one.

## What this scenario contains

| File                         | Use                                                                                                                |
|------------------------------|--------------------------------------------------------------------------------------------------------------------|
| `scripts/orgcompare-e2e.sh`  | The run: steps `shared changes rules`, and `record` when asked for.                                                |
| `scripts/seeds.ts`           | The seeds: a project deployed to both orgs, then what an admin changed in each one. Every item starts with `Lc`.   |
| `scripts/write-seeds.ts`     | Writes the seeds as three Salesforce projects.                                                                     |
| `scripts/recordOrgs.ts`      | Asks both orgs what a comparison asks, keeps the items of the scenario, and refuses to name the orgs.              |
| `scripts/check-rules.ts`     | The five checks above. It only reads the orgs.                                                                     |
| `scripts/record.ts`          | Writes the recordings of the unit tests, in `test/fixtures/org-compare/`.                                          |

The rules, the replay and the cleaning are in `test/common/orgCompare/recorded/`, shared with the unit
tests (`test/common/orgCompare/recordedOrgs.test.ts`). The CI checks the types of these scripts with those of
the tests (`test/tsconfig.json`).

## Prerequisites

- Two blank scratch orgs that nobody uses, logged in with an alias. With or without a namespace: a
  namespace proves more, as permission sets are then read under another name.
- `yarn install` done in this working copy, and the `sf` CLI.

## Run it

```sh
SOURCE_ORG=<alias> TARGET_ORG=<alias> bash .claude/skills/e2e/scenarios/org-compare/scripts/orgcompare-e2e.sh
```

Run it in the background and watch the `[FAIL]` lines. `STEPS="rules"` checks two orgs that are already
seeded.

## What each step proves

| Step      | Proves                                                                                                                                                                                            |
|-----------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `shared`  | Deploys the same project to both orgs. `STEPS="shared rules"` on two blank orgs shows only the differences that the orgs had before: some standard apps in the profiles.                          |
| `changes` | Deploys to each org what its admin changed. The expected status and sentence of each change are in the table `USE_CASES` of `recordedOrgs.test.ts`.                                                |
| `rules`   | The five checks, then every row that is not identical, to read as an admin would: does the sentence say what was seeded?                                                                           |
| `record`  | Replaces the recordings. Run the unit tests after it, and read the diff: a new wording of Salesforce shows there.                                                                                 |

## Record again

1. Run the scenario with `STEPS="shared changes rules record"` on two blank orgs.
2. Run `npx mocha test/common/orgCompare/recordedOrgs.test.ts`.
3. Check that the recordings name nobody. The recorder replaces the namespace, the usernames, the ids, the
   addresses, the tokens and the dates, then reads the names of the org, of its My Domain and of its
   users, and writes nothing when one of them is left, also inside an archive or a text in base64. The
   unit tests can only look for ids, addresses, tokens and dates: they do not know the names. Search for
   the name of your company too: `git grep -i <name> test/fixtures/org-compare`.

To cover one more item, add it to `seeds.ts` (its name starts with `Lc`), its type to `RECORDED_TYPES`
and `SCENARIO_PICKS` in `recordOrgs.ts`, and its row to `USE_CASES`.

## Not covered here

- Managed packages: the seeds do not install any.
- Records shared from partner users: a blank org has none. A unit test changes a copy of the recording.
- A project against an org: the unit tests build the project from a recording, and
  `test/nuts-org/zOrgCompare.nut.ts` does it with a real org.
- Speed: these orgs are almost empty.

## Traps

- The orgs answer in no fixed order. A diff of two recordings of the same orgs shows moved listings:
  that is not a change.
- Two orgs of the same shape can still differ on standard apps in every profile. The rows say so, and
  the unit tests do not count on it.
- A flow deployed again as active replaces the draft of the seeds: after `shared`, always run `changes`.
- Deploying a profile without an entry does not remove the access. Seed an explicit `false`.
- A line break inside `<allInternalUsers></allInternalUsers>` is another value for Salesforce: the first
  deployment passes, the next one fails with "Cannot change SharedFrom when updating an existing Sharing
  Rule". It failed the second run of 2026-12-29; `seeds.ts` writes the tag on one line since.
- Never seed remote sites, named credentials, connected apps, users or org settings.

## Cleanup

Delete the two scratch orgs, unless the user wants to look at them:
`sf org delete scratch --target-org <alias> --no-prompt`.
