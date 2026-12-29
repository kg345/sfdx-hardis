import { expect } from 'chai';
import * as os from 'node:os';
import * as path from 'node:path';
import fs from '../../../src/common/utils/fsUtils.js';
import { deleteSavedFilter, getSavedFilter, listSavedFilters, saveFilter, SavedFilter } from '../../../src/common/orgCompare/savedFilters.js';

const accounts: SavedFilter = { name: 'Accounts', picks: [{ type: 'CustomObject', pattern: 'Account' }], includeManaged: false };
const flows: SavedFilter = { name: 'flows', picks: [{ type: 'Flow', pattern: '*' }], includeManaged: true };

async function failureOf(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return { message: 'no error was thrown' };
}

const errorMessage = async (promise: Promise<unknown>): Promise<string> => (await failureOf(promise)).message;

describe('orgCompare saved filters', () => {
  let folder: string;
  let file: string;

  beforeEach(async () => {
    folder = await fs.mkdtemp(path.join(os.tmpdir(), 'compare-filters-'));
    file = path.join(folder, 'missing-folder', 'filters.json');
  });

  afterEach(async () => {
    await fs.remove(folder);
  });

  it('lists nothing when there is no file', async () => {
    expect(await listSavedFilters(file), 'A missing file should give an empty list').to.deep.equal([]);
  });

  it('saves filters in the versioned format, sorted by name ignoring case', async () => {
    await saveFilter(flows, file);
    await saveFilter({ ...accounts, name: '  Accounts  ' }, file);
    expect(await listSavedFilters(file), 'Saved filters should be listed by name with trimmed names').to.deep.equal([accounts, flows]);
    expect(await fs.readJson(file), 'The file content is not in the expected format').to.deep.equal({ version: 1, filters: [accounts, flows] });
    expect(await fs.readdir(path.dirname(file)), 'No temporary file should be left behind').to.deep.equal(['filters.json']);
  });

  it('replaces a filter saved under the same name', async () => {
    await saveFilter(accounts, file);
    await saveFilter({ ...flows, name: ' ACCOUNTS ' }, file);
    expect(await listSavedFilters(file), 'The second save should replace the first').to.deep.equal([{ ...flows, name: 'ACCOUNTS' }]);
  });

  it('writes nothing but the name, the picks and the choice about managed items', async () => {
    await saveFilter({ ...accounts, targetOrg: 'acme-prod' } as SavedFilter, file);
    expect((await fs.readJson(file)).filters, 'Something else was written to the file').to.deep.equal([accounts]);
  });

  it('keeps the ticked groups, and still loads a file written without them', async () => {
    await saveFilter(accounts, file);
    const withGroups = { ...flows, groups: ['objects', 'access'] };
    expect(await saveFilter(withGroups, file)).to.deep.equal(withGroups);
    expect(await listSavedFilters(file), 'the groups were lost, or added to a filter without any').to.deep.equal([accounts, withGroups]);
  });

  it('gives a stable code to its errors, with what the screen needs', async () => {
    await saveFilter(accounts, file);
    const unknown = await failureOf(getSavedFilter('nothing', file));
    expect([unknown.name, unknown.data]).to.deep.equal(['OrgCompareUnknownFilter', { name: 'nothing', savedFilters: ['Accounts'] }]);
    await fs.writeFile(file, '{broken');
    const damaged = await failureOf(saveFilter(flows, file));
    expect([damaged.name, damaged.data]).to.deep.equal(['OrgCompareFiltersDamaged', { file }]);
    const unreadable = await failureOf(listSavedFilters(folder));
    expect([unreadable.name, unreadable.data]).to.deep.equal(['OrgCompareFiltersNotRead', { file: folder }]);
  });

  it('explains an unknown filter when nothing is saved', async () => {
    expect(await errorMessage(getSavedFilter('nothing', file))).to.equal('There is no saved filter named nothing. No filter is saved yet');
  });

  it('rejects an empty name', async () => {
    expect(await errorMessage(saveFilter({ ...accounts, name: '   ' }, file)), 'A blank name should be refused').to.include('name');
    expect(await fs.pathExists(file), 'Nothing should be written for a blank name').to.equal(false);
  });

  it('gets and deletes a filter ignoring case and outer spaces', async () => {
    await saveFilter(accounts, file);
    await saveFilter(flows, file);
    expect(await getSavedFilter(' accounts ', file), 'The filter should be found').to.deep.equal(accounts);
    expect(await deleteSavedFilter(' FLOWS ', file), 'Deleting an existing filter should return true').to.equal(true);
    expect(await listSavedFilters(file), 'Only the other filter should remain').to.deep.equal([accounts]);
  });

  it('returns false when deleting an unknown name', async () => {
    expect(await deleteSavedFilter('nothing', file), 'There is nothing to delete').to.equal(false);
  });

  it('lists the existing names when getting an unknown filter', async () => {
    await saveFilter(accounts, file);
    await saveFilter(flows, file);
    expect(await errorMessage(getSavedFilter('nothing', file)), 'The error should list the saved names').to.include('Accounts, flows');
  });

  for (const content of ['{broken', '[]', '{"version":2,"filters":[]}', '{"version":1,"filters":[{"name":"x"}]}', '{"version":1,"filters":[{"name":"x","picks":[],"includeManaged":false,"groups":[1]}]}']) {
    it(`leaves a damaged file untouched: ${content}`, async () => {
      file = path.join(folder, 'filters.json');
      await fs.writeFile(file, content);
      const calls = [() => listSavedFilters(file), () => saveFilter(accounts, file), () => deleteSavedFilter('x', file)];
      for (const call of calls) {
        expect(await errorMessage(call()), 'The error should name the damaged file').to.include(file);
      }
      expect(await fs.readFile(file, 'utf8'), 'The damaged file was modified').to.equal(content);
    });
  }
});
