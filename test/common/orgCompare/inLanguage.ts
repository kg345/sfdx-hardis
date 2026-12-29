import { reinitI18n } from '../../../src/common/utils/i18n.js';

/** Runs a check in a language, then goes back to the one of the test run */
export async function inLanguage<T>(language: string, check: () => T | Promise<T>): Promise<T> {
  const previousLanguage = process.env.SFDX_HARDIS_LANG;
  process.env.SFDX_HARDIS_LANG = language;
  reinitI18n();
  try {
    return await check();
  } finally {
    if (previousLanguage === undefined) {
      delete process.env.SFDX_HARDIS_LANG;
    } else {
      process.env.SFDX_HARDIS_LANG = previousLanguage;
    }
    reinitI18n();
  }
}
