import * as os from 'node:os';
import * as path from 'node:path';
import fs from '../utils/fsUtils.js';

const RUN_FOLDER_PREFIX = 'sfdx-hardis-org-compare-';
const MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;

/** The files of a run stay after it, to be opened: those of the runs of the last two days are kept */
export async function createRunFolder(): Promise<string> {
  await deleteOldRunFolders();
  return await fs.mkdtemp(path.join(os.tmpdir(), RUN_FOLDER_PREFIX));
}

async function deleteOldRunFolders(): Promise<void> {
  const names = await fs.readdir(os.tmpdir()).catch(() => []);
  const folders = names.filter((name) => name.startsWith(RUN_FOLDER_PREFIX)).map((name) => path.join(os.tmpdir(), name));
  await Promise.allSettled(
    folders.map(async (folder) => {
      // lstat tells a link from a real folder
      const stats = await fs.lstat(folder);
      if (stats.isDirectory() && Date.now() - stats.mtimeMs > MAX_AGE_MS) {
        await fs.remove(folder);
      }
    })
  );
}
