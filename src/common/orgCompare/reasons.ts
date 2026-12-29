import { t } from '../utils/i18n.js';
import { maskCredentialsInText } from '../utils/secretMaskingUtils.js';

/** The message of anything thrown, without the credentials it may hold */
export function safeErrorMessage(error: unknown): string {
  return maskCredentialsInText((error as Error)?.message || String(error));
}

/** Some languages decline the name of the project, so the side is part of the translated text */
export function reasonOnSide(label: string, reason: string): string {
  return t('orgCompareReasonOnSide', { label, reason });
}
