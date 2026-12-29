import type { RecordedFile, Recording } from './recording.js';
import { toBuffer, unzipFiles } from './recording.js';

const CLEAN_DATE = '2026-01-01T00:00:00.000Z';
const CLEAN_DAY = '2026-01-01';
const CLEAN_ID = '000000000000000AAA';

const DAY = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
const MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';
const TIME = '\\d{1,2}:\\d{2}:\\d{2}';

// What identifies an org or a person. Each one is replaced in a recording, and none may be left in it
const IDENTIFIERS: { what: string; pattern: RegExp; replacement: string }[] = [
  { what: 'a login URL with a token', pattern: /force:\/\/\S+/g, replacement: 'removed' },
  { what: 'a session token', pattern: /00D[A-Za-z0-9]{12,15}(?:!|%21)[A-Za-z0-9._]+/g, replacement: 'removed' },
  { what: 'a refresh token', pattern: /5Aep[A-Za-z0-9._]{20,}/g, replacement: 'removed' },
  { what: 'a signed token', pattern: /eyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, replacement: 'removed' },
  { what: 'an email address or a username', pattern: /[\w.+%-]+(?:@|%40|&#0*64;|&#x0*40;|\\u0040)[\w-]+(?:\.[\w-]+)*/gi, replacement: 'removed' },
  {
    what: 'the address of an org',
    pattern: /(?:https?:\/\/)?(?:[\w-]+\.)+(?:(?:salesforce|salesforce-sites|salesforce-setup|salesforce-experience|salesforce-scrt|salesforceliveagent|force|force-user-content|cloudforce|visualforce|documentforce|my\.site)\.com|salesforce\.mil|sfcrmproducts\.cn)(?![\w-])/gi,
    replacement: 'org.example',
  },
  { what: 'the id of an org', pattern: /(?<![A-Za-z0-9])00D[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?(?![A-Za-z0-9])/g, replacement: CLEAN_ID },
  // The first 3 characters give the object. Three digits at least, as no word has that many
  {
    what: 'the id of a record',
    pattern: /(?<![A-Za-z0-9])(?!0{15}AAA)(?=(?:[A-Za-z]*\d){3})(?:0[A-Za-z0-9]{2}|[1-9]\d[A-Za-z0-9]|[a-z][0-9A-Z][A-Za-z0-9])[A-Za-z0-9]{12}(?:[A-Z0-5]{3})?(?![A-Za-z0-9])/g,
    replacement: CLEAN_ID,
  },
  { what: 'a date with a time', pattern: /(?<!\d)(?!2026-01-01T00:00:00\.000Z)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, replacement: CLEAN_DATE },
  { what: 'a date', pattern: /(?<!\d)(?!2026-01-01)\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?!\d)/g, replacement: CLEAN_DAY },
  { what: 'a date in words', pattern: new RegExp(`${DAY},? (?:${MONTH} \\d{1,2}|\\d{1,2} ${MONTH})(?: \\d{4})?(?: ${TIME})?(?: [A-Z]{2,5}(?:[+-]\\d{4})?)?(?: \\d{4})?`, 'g'), replacement: CLEAN_DAY },
];

// Texts written in base64 are read too. A shorter one can not hold an identifier
const BASE64 = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{16,}={0,2}/g;
const PLAIN_TEXT = /^[\t\n\r\x20-\x7e\u00a0-\uffff]+$/;
const ZIP_SIGNATURE = 'PK\u0003\u0004';
const MAX_DEPTH = 4;
const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** What identifies an org or a person in a text, in plain words */
export function findIdentifiers(text: string): string[] {
  return listTexts(Buffer.from(text, 'utf8')).flatMap(findInText);
}

/** The same for a whole recording, with the content of its binary files and of its archives */
export function findIdentifiersInRecording(recording: Recording): string[] {
  return listRecordedTexts(recording).flatMap(findInText);
}

/** The given names that a recording still holds, whatever their case and what separates their words */
export function findNames(recording: Recording, names: string[]): string[] {
  const texts = listRecordedTexts(recording);
  return [...new Set(names)].filter((name) => {
    const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    // A single word can be part of an ordinary one
    const pattern = new RegExp(words.length > 1 ? words.join('[^\\p{L}\\p{N}]*') : `(?<!\\p{L})${words[0]}(?!\\p{L})`, 'iu');
    return words.length > 0 && texts.some((text) => pattern.test(text));
  });
}

/** Stops when a recording still identifies its org: names can not be found by a pattern, so the org gives its own */
export function refuseIdentifiers(recordings: Recording[], ownNames: string[]): void {
  const left = [...recordings.flatMap(findIdentifiersInRecording), ...recordings.flatMap((recording) => findNames(recording, ownNames)).map((name) => `a name of the org: ${name}`)];
  if (left.length > 0) {
    throw new Error(`The recordings still identify an org or a person:\n${[...new Set(left)].slice(0, 20).join('\n')}`);
  }
}

/** Replaces the given names, then everything that looks like an identifier. The same text always gives the same result */
export function cleanRecording(recording: Recording, replacements: Map<string, string>): Recording {
  const names = [...replacements].sort(([a], [b]) => b.length - a.length).map(([name, replacement]) => ({ pattern: new RegExp([...name].map(toEscapedForms).join(''), 'gi'), replacement }));
  const cleanText = (text: string) =>
    [...names, ...IDENTIFIERS].reduce((cleaned, { pattern, replacement }) => cleaned.replace(pattern, () => replacement), text).replace(BASE64, (encoded) => (findIdentifiers(encoded).length > 0 ? 'removed' : encoded));
  const cleanDeep = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return cleanText(value);
    }
    if (Array.isArray(value)) {
      return value.map(cleanDeep);
    }
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [cleanText(key), cleanDeep(entry)]));
    }
    return value;
  };
  // A binary file is kept as it is: refuseIdentifiers stops the recording when it holds an identifier
  const cleanFile = (content: RecordedFile): RecordedFile => (typeof content === 'string' ? cleanText(content) : content);
  const { files, ...calls } = recording;
  return { ...(cleanDeep(calls) as Omit<Recording, 'files'>), files: Object.fromEntries(Object.entries(files).map(([file, content]) => [cleanText(file), cleanFile(content)])) };
}

function findInText(text: string): string[] {
  return IDENTIFIERS.flatMap(({ what, pattern }) => [...text.matchAll(pattern)].map(([found]) => `${what}: ${found}`)).filter((found) => !found.endsWith(CLEAN_ID));
}

function listRecordedTexts({ files, ...calls }: Recording): string[] {
  return [Buffer.from(JSON.stringify(calls), 'utf8'), ...Object.entries(files).flatMap(([file, content]) => [Buffer.from(file, 'utf8'), toBuffer(content)])].flatMap((content) => listTexts(content));
}

/** A pattern for a character as it is, or as XML, a script or a URL writes it */
function toEscapedForms(character: string): string {
  const code = character.codePointAt(0) as number;
  const name = Object.keys(XML_ENTITIES).find((entity) => XML_ENTITIES[entity] === character);
  const forms = [`&#0*${code};`, `&#x0*${code.toString(16)};`, `\\\\u${code.toString(16).padStart(4, '0')}`, encodeBytes(character), character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')];
  // An escaped text can be escaped again: &amp;amp;
  return `(?:${[...(name ? [`&(?:amp;)*${name};`] : []), ...forms].join('|')})`;
}

function encodeBytes(character: string): string {
  return [...Buffer.from(character, 'utf8')].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('');
}

function decodeEscapes(text: string): string {
  const toCharacter = (escaped: string, code: number) => (code <= 0x10ffff ? String.fromCodePoint(code) : escaped);
  const decoded = text
    .replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => Buffer.from(encoded.replace(/%/g, ''), 'hex').toString('utf8'))
    .replace(/\\u([0-9a-f]{4})/gi, (escaped, code) => toCharacter(escaped, parseInt(code, 16)))
    .replace(/&#(\d+);/g, (escaped, code) => toCharacter(escaped, Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (escaped, code) => toCharacter(escaped, parseInt(code, 16)))
    .replace(/&(amp|lt|gt|quot|apos);/g, (_escaped, name) => XML_ENTITIES[name]);
  // Each round is shorter than the one before
  return decoded === text ? text : decodeEscapes(decoded);
}

/** Every text that a content holds: as it is, without its escapes, in UTF-16, in base64, and in the files of an archive */
function listTexts(content: Buffer, depth = 0): string[] {
  if (depth > MAX_DEPTH) {
    return [];
  }
  if (content.toString('latin1', 0, 4) === ZIP_SIGNATURE) {
    return Object.entries(unzipFiles(content)).flatMap(([name, entry]) => [name, ...listTexts(entry, depth + 1)]);
  }
  const text = content.toString('utf8');
  // Either byte order, and from either byte
  const wide = content.includes(0) ? [content, content.subarray(1)].map((bytes) => bytes.toString('utf16le')) : [];
  const decoded = decodeEscapes(text);
  const inBase64 = [...text.matchAll(BASE64)].map(([encoded]) => Buffer.from(encoded, 'base64')).filter(isReadable);
  return [...new Set([text, decoded, ...wide]), ...inBase64.flatMap((bytes) => listTexts(bytes, depth + 1))];
}

// Most long words are also valid base64, of bytes that mean nothing
function isReadable(content: Buffer): boolean {
  return content.toString('latin1', 0, 4) === ZIP_SIGNATURE || PLAIN_TEXT.test(content.toString('utf8').replace(/\ufffd/g, '\0')) || (content.includes(0) && PLAIN_TEXT.test(content.toString('latin1').replace(/\0/g, '')));
}
