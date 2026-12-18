/**
 * Scoped API keys (SCOPED_KEYS_FILE). Each entry names a key by the sha256 of its value (the
 * file never holds a key) and limits what the key's sessions can see and change. The main
 * API_KEY keeps full scope.
 */

import fs from 'fs/promises';
import { createHash, timingSafeEqual } from 'node:crypto';
import { AGENT_CLASSES } from '../maintain/undo.js';

export type Scope = 'full' | 'read' | 'agent';

export interface ScopedKey {
  name: string;
  sha256: string;
  scope: 'read' | 'agent';
  /** Vault path prefixes this key may see (and, for agent scope, write). '' allows every path. */
  allow: string[];
  deny: string[];
  /** Narrows the scope's tool set; search-feedback is only available when listed here. */
  tools?: string[];
  changeClasses: string[];
  createPrefixes: string[];
  appendHeading?: string;
  frontmatterKeys: string[];
  /** False keeps this key's reads and searches out of heat, trails, co-read and the report. */
  learn: boolean;
}

export interface Principal {
  /** The key's name, or 'full' for the main key (and when auth is off). */
  name: string;
  scope: Scope;
  key: ScopedKey | null;
}

export const FULL: Principal = { name: 'full', scope: 'full', key: null };

const FIELDS = new Set([
  'name',
  'sha256',
  'scope',
  'allow',
  'deny',
  'tools',
  'changeClasses',
  'createPrefixes',
  'appendHeading',
  'frontmatterKeys',
  'learn',
]);

const strings = (value: unknown, field: string, name: string): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string'))
    throw new Error(`key "${name}": ${field} must be a list of strings`);
  return value as string[];
};

const prefixes = (value: unknown, field: string, name: string): string[] =>
  strings(value, field, name).map(p => {
    if (p.startsWith('/') || p.includes('\\') || p.split('/').includes('..'))
      throw new Error(`key "${name}": ${field} entry "${p}" must be a vault-relative prefix`);
    return p;
  });

/** Parse and validate the scoped keys file. Throws with the first problem found. */
export function parseScopedKeys(text: string): ScopedKey[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(raw)) throw new Error('expected a JSON list of keys');
  const names = new Set<string>();
  const hashes = new Set<string>();
  return raw.map((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error(`entry ${i + 1} is not an object`);
    const e = entry as Record<string, unknown>;
    const name = e.name;
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || name === 'full')
      throw new Error(
        `entry ${i + 1}: name must be lowercase letters, digits, - or _ (not "full")`
      );
    for (const field of Object.keys(e))
      if (!FIELDS.has(field)) throw new Error(`key "${name}": unknown field "${field}"`);
    if (names.has(name)) throw new Error(`key "${name}" appears twice`);
    names.add(name);
    if (typeof e.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(e.sha256))
      throw new Error(`key "${name}": sha256 must be the 64-character hex digest of the key`);
    const sha256 = e.sha256.toLowerCase();
    if (hashes.has(sha256)) throw new Error(`key "${name}": sha256 is used by another key`);
    hashes.add(sha256);
    if (e.scope !== 'read' && e.scope !== 'agent')
      throw new Error(`key "${name}": scope must be "read" or "agent"`);
    const allow = prefixes(e.allow, 'allow', name);
    if (!allow.length) throw new Error(`key "${name}": allow needs at least one prefix`);
    const changeClasses = strings(e.changeClasses, 'changeClasses', name);
    const createPrefixes = prefixes(e.createPrefixes, 'createPrefixes', name);
    const frontmatterKeys = strings(e.frontmatterKeys, 'frontmatterKeys', name);
    if (e.appendHeading !== undefined && typeof e.appendHeading !== 'string')
      throw new Error(`key "${name}": appendHeading must be a string`);
    const appendHeading = e.appendHeading?.trim();
    if (appendHeading !== undefined && !/^#{1,6} \S/.test(appendHeading))
      throw new Error(
        `key "${name}": appendHeading must be a literal heading such as "## Agent log"`
      );
    if (e.scope === 'read') {
      if (changeClasses.length || createPrefixes.length || frontmatterKeys.length || appendHeading)
        throw new Error(`key "${name}": write settings need scope "agent"`);
    } else {
      const unknown = changeClasses.find(c => !AGENT_CLASSES.includes(c));
      if (unknown)
        throw new Error(
          `key "${name}": change class "${unknown}" is not one of ${AGENT_CLASSES.join(', ')}`
        );
      if (!changeClasses.length) throw new Error(`key "${name}": agent scope needs changeClasses`);
    }
    if (e.learn !== undefined && typeof e.learn !== 'boolean')
      throw new Error(`key "${name}": learn must be true or false`);
    return {
      name,
      sha256,
      scope: e.scope,
      allow,
      deny: prefixes(e.deny, 'deny', name),
      ...(e.tools !== undefined ? { tools: strings(e.tools, 'tools', name) } : {}),
      changeClasses,
      createPrefixes,
      ...(appendHeading ? { appendHeading } : {}),
      frontmatterKeys,
      learn: e.learn ?? true,
    };
  });
}

/** Read SCOPED_KEYS_FILE; no file configured means no scoped keys. */
export async function loadScopedKeys(file: string | undefined): Promise<ScopedKey[]> {
  if (!file) return [];
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    throw new Error(`SCOPED_KEYS_FILE: cannot read ${file}: ${(err as Error).message}`);
  }
  try {
    return parseScopedKeys(text);
  } catch (err) {
    throw new Error(`SCOPED_KEYS_FILE: ${(err as Error).message}`);
  }
}

/**
 * The scoped key whose hash matches a presented token. Every entry is compared, in constant
 * time, whatever matches, so timing does not reveal which key (or how much of one) matched.
 */
export function matchScopedKey(token: string, keys: ScopedKey[]): ScopedKey | null {
  const presented = createHash('sha256').update(token).digest();
  let found: ScopedKey | null = null;
  for (const key of keys) {
    if (timingSafeEqual(presented, Buffer.from(key.sha256, 'hex')) && !found) found = key;
  }
  return found;
}

export function principalOf(key: ScopedKey): Principal {
  return { name: key.name, scope: key.scope, key };
}
