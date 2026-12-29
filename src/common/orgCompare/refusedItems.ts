import { normalizeKey } from '../utils/orgCompareUtils.js';
import type { ListedItem } from './types.js';

type NamedItem = Pick<ListedItem, 'type' | 'name'>;

// What Salesforce answers when it names the item it refuses. Any other text names no item for sure
const REFUSALS: { text: RegExp; toItem: (match: RegExpMatchArray) => NamedItem }[] = [
  { text: /metadata of type:(\w+) and file name:(.+?)\.?$/, toItem: ([, type, name]) => ({ type, name }) },
  { text: /^Not a registered filter type: (\S+) \(see /, toItem: ([, name]) => ({ type: 'CustomObject', name }) },
  { text: /^You do not have the proper permissions to access (\w+)Settings\.?$/, toItem: ([, name]) => ({ type: 'Settings', name }) },
];

const REFUSED_TYPE = /^You do not have the proper permissions to access (\w+)\.?$/;

/** The types that a refusal names without saying which item it is about */
export function findRefusedTypes(problem: string): Set<string> {
  return new Set(problem.split('\n').flatMap((line) => line.match(REFUSED_TYPE)?.[1] ?? []));
}

/** Among these items, those that a refusal names with their type and their name, by normalizeKey, with the text of the refusal */
export function findRefusedItems(problem: string | null, items: NamedItem[]): Map<string, string> {
  const askedKeys = new Set(items.map(({ type, name }) => normalizeKey(type, name)));
  const askedTypes = new Set(items.map(({ type }) => type));
  const refusals = new Map<string, string>();
  for (const line of new Set(problem?.split('\n') ?? [])) {
    for (const { text, toItem } of REFUSALS) {
      const match = line.match(text);
      const item = match && toItem(match);
      const key = item && normalizeKey(item.type, item.name);
      // "access LeadConvertSettings" can also be about the type that has this name
      const isAmbiguous = item?.type === 'Settings' && askedTypes.has(`${item.name}Settings`);
      if (key && askedKeys.has(key) && !isAmbiguous) {
        refusals.set(key, [refusals.get(key), line].filter(Boolean).join('\n'));
      }
    }
  }
  return refusals;
}
