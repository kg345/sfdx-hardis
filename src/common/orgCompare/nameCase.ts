import type { RegistryAccess } from '@salesforce/source-deploy-retrieve';
import { normalizeKey } from '../utils/orgCompareUtils.js';
import type { ItemListing, ListedItem } from './types.js';

/** An item of one side or both. targetName is set when only the case of the names differs */
export interface MatchedItem extends ListedItem {
  targetName?: string;
}

/** Salesforce ignores the case of names: two spellings, one on each side, are one item that a deployment replaces */
export function matchItems(source: ListedItem[], target: ListedItem[]): MatchedItem[] {
  const items = new Map<string, MatchedItem>([...source, ...target].map((item) => [keyOf(item), item]));
  const sourceItems = new Map(source.map((item) => [keyOf(item), item]));
  const targetItems = new Map(target.map((item) => [keyOf(item), item]));
  for (const [sourceKey, targetKey] of pairKeysInOtherCase([...sourceItems.keys()], [...targetItems.keys()])) {
    items.set(sourceKey, { ...(sourceItems.get(sourceKey) as ListedItem), targetName: (targetItems.get(targetKey) as ListedItem).name });
    items.delete(targetKey);
  }
  return [...items.values()];
}

/** The keys of one side only that are equal without case, when each has a single match */
export function pairKeysInOtherCase(source: string[], target: string[]): Map<string, string> {
  const [sourceKeys, targetKeys] = [new Set(source), new Set(target)];
  const sourceOnly = groupIgnoringCase([...sourceKeys].filter((key) => !targetKeys.has(key)));
  const targetOnly = groupIgnoringCase([...targetKeys].filter((key) => !sourceKeys.has(key)));
  const pairs = new Map<string, string>();
  for (const [key, matches] of sourceOnly) {
    const targetMatches = targetOnly.get(key) ?? [];
    if (matches.length === 1 && targetMatches.length === 1) {
      pairs.set(matches[0], targetMatches[0]);
    }
  }
  return pairs;
}

/** A pick names an item in one spelling: the item with the other spelling is picked too, with its children */
export function followPicksInOtherCase(source: ItemListing, target: ItemListing, registry: RegistryAccess): [ItemListing, ItemListing] {
  return [withOtherCaseItems(source, target, registry), withOtherCaseItems(target, source, registry)];
}

export function ignoringCase({ type, name }: Pick<ListedItem, 'type' | 'name'>): string {
  return keyOf({ type, name }).toLowerCase();
}

function withOtherCaseItems(listing: ItemListing, otherSide: ItemListing, registry: RegistryAccess): ItemListing {
  const ownKeys = new Set(listing.items.map(ignoringCase));
  const otherKeys = new Set(otherSide.items.map(ignoringCase));
  const isOnOtherSide = ({ type, name }: ListedItem) => {
    const parentType = registry.getParentType(type);
    return otherKeys.has(ignoringCase({ type, name })) || (parentType !== undefined && otherKeys.has(ignoringCase({ type: parentType.name, name: name.split('.')[0] })));
  };
  const candidates = new Map((listing.otherCaseItems ?? []).filter((item) => !ownKeys.has(ignoringCase(item)) && isOnOtherSide(item)).map((item) => [keyOf(item), item]));
  const singleKeys = new Set([...groupIgnoringCase([...candidates.keys()]).values()].filter((keys) => keys.length === 1).flat());
  return { ...listing, items: [...listing.items, ...[...candidates].filter(([key]) => singleKeys.has(key)).map(([, item]) => item)] };
}

function groupIgnoringCase(keys: string[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const key of keys) {
    groups.set(key.toLowerCase(), [...(groups.get(key.toLowerCase()) ?? []), key]);
  }
  return groups;
}

function keyOf({ type, name }: Pick<ListedItem, 'type' | 'name'>): string {
  return normalizeKey(type, name);
}
