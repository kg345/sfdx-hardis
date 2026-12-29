import { STANDARD_REGISTRY } from '../../../src/common/orgCompare/metadataRegistry.js';
import * as picks from '../../../src/common/orgCompare/picks.js';
import type { MetadataPick } from '../../../src/common/orgCompare/types.js';

/** What a comparison between two orgs knows about the metadata types */
export const parsePick = (text: string): MetadataPick => picks.parsePick(text, STANDARD_REGISTRY);
export const matchesPicks = (item: { type: string; name: string }, picked: MetadataPick[]): boolean => picks.matchesPicks(item, picked, STANDARD_REGISTRY);
export const pickedTypes = (picked: MetadataPick[]): string[] => picks.pickedTypes(picked, STANDARD_REGISTRY);
export const picksFromManifest = (file: string): ReturnType<typeof picks.picksFromManifest> => picks.picksFromManifest(file, STANDARD_REGISTRY);
export const typesOfGroup = (id: string): string[] => picks.typesOfGroup(id, STANDARD_REGISTRY);
