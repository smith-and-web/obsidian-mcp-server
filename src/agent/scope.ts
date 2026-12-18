/**
 * What a scoped key may call and see. Read scope: read tools only, and every path argument and
 * every path in a result is checked against the key's allow and deny prefixes. Agent scope: the
 * same, plus a small write set whose policy lives in writes.ts.
 */

import type { ToolDefinition } from '../tools/definitions.js';
import type { Principal, ScopedKey } from './keys.js';

/** Read tools a scoped key can be given. Maintenance-shaped scans and reindex stay full-only. */
export const READ_TOOLS = new Set([
  'read-note',
  'read-multiple-notes',
  'read-section',
  'list-headings',
  'get-frontmatter',
  'get-notes-info',
  'list-vault',
  'list-tags',
  'find-notes-by-tag',
  'search-vault',
  'get-backlinks',
  'semantic-search',
  'similar-notes',
  'recommend-notes',
  'index-status',
]);

/** Writes an agent key can be given. Never: delete, move, rename, duplicate, overwrite, find-replace. */
export const AGENT_WRITE_TOOLS = new Set([
  'create-note',
  'append-to-section',
  'update-frontmatter',
]);

/** The agent's own ledger: list its changes and undo them. */
export const AGENT_LEDGER_TOOLS = new Set(['list-changes', 'undo-change']);

/** Tools a scoped key only gets when its `tools` list names them. */
const OPT_IN_TOOLS = new Set(['search-feedback']);

/** Never visible to a scoped key, whatever its allow list says. */
const BUILTIN_DENY = ['_agent_trash/'];

/** The tools this principal may call, from those the server offers. Null means all (full key). */
export function allowedTools(principal: Principal, offered: string[]): Set<string> | null {
  const key = principal.key;
  if (!key) return null;
  const scopeTools = new Set([
    ...READ_TOOLS,
    ...(key.scope === 'agent' ? [...AGENT_WRITE_TOOLS, ...AGENT_LEDGER_TOOLS] : []),
  ]);
  const wanted = key.tools
    ? key.tools.filter(t => scopeTools.has(t) || OPT_IN_TOOLS.has(t))
    : [...scopeTools];
  return new Set(wanted.filter(t => offered.includes(t)));
}

/** Vault-relative form of a path argument or result path. */
export function normalise(p: string): string {
  return p.replace(/^[/\\]+/, '');
}

/** May this key see (and, within its write rules, touch) this vault path? */
export function permits(key: ScopedKey, rawPath: string): boolean {
  const p = normalise(rawPath);
  if (p.includes('\0') || p.includes('\\')) return false;
  const segments = p.split('/');
  if (segments.some(s => s === '..' || s.startsWith('.'))) return false;
  if (BUILTIN_DENY.some(d => p.startsWith(d) || `${p}/` === d)) return false;
  if (key.deny.some(d => p.startsWith(d))) return false;
  return key.allow.some(a => p.startsWith(a));
}

/** A directory is visible when it is permitted or leads to an allowed prefix. */
export function directoryVisible(key: ScopedKey, rawDir: string): boolean {
  const dir = normalise(rawDir).replace(/\/+$/, '');
  if (dir === '') return true;
  if (permits(key, `${dir}/`)) return true;
  return (
    key.allow.some(a => a.startsWith(`${dir}/`)) && !key.deny.some(d => `${dir}/`.startsWith(d))
  );
}

const outside = (p: string) => new Error(`Path is outside this key's scope: ${p}`);

/** Refuse path arguments outside the key's scope, before the tool runs. */
export function checkArgs(key: ScopedKey, args: Record<string, unknown>): void {
  for (const field of ['path', 'from', 'to', 'source', 'destination']) {
    const value = args[field];
    if (typeof value === 'string' && !permits(key, value)) throw outside(value);
  }
  for (const field of ['paths', 'positive', 'negative']) {
    const value = args[field];
    const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
    for (const p of list) if (typeof p === 'string' && !permits(key, p)) throw outside(p);
  }
  if (typeof args.directory === 'string' && !directoryVisible(key, args.directory))
    throw outside(args.directory);
}

/**
 * Drop everything outside the key's scope from a tool result: list items that are notes
 * (objects with a `path`, or `.md` strings), every entry of a `files` list, and directories
 * that lead nowhere allowed. Totals that would count the dropped items are recomputed.
 */
export function filterResult(key: ScopedKey, value: unknown, field = ''): unknown {
  if (Array.isArray(value)) {
    return value
      .filter(item => {
        if (typeof item === 'string') {
          if (field === 'directories') return directoryVisible(key, item);
          if (field === 'files' || item.endsWith('.md')) return permits(key, item);
          return true;
        }
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { path?: unknown }).path === 'string'
        )
          return permits(key, (item as { path: string }).path);
        return true;
      })
      .map(item => filterResult(key, item, field));
  }
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = filterResult(key, v, k);
  return recount(out);
}

/** Recompute the totals a filtered result carries, so they do not reveal hidden notes. */
function recount(obj: Record<string, unknown>): Record<string, unknown> {
  const results = Array.isArray(obj.results)
    ? (obj.results as Array<Record<string, unknown>>)
    : null;
  if (results && 'filesMatched' in obj) {
    obj.filesMatched = results.length;
    if ('totalMatches' in obj)
      obj.totalMatches = results.reduce(
        (n, r) => n + (Array.isArray(r.matches) ? r.matches.length : 0),
        0
      );
  }
  if (Array.isArray(obj.backlinks) && 'totalBacklinks' in obj)
    obj.totalBacklinks = obj.backlinks.length;
  if (Array.isArray(obj.files) && 'totalFiles' in obj) obj.totalFiles = obj.files.length;
  if (Array.isArray(obj.tags) && 'totalTags' in obj) {
    const tags = (obj.tags as Array<{ tag: string; count: number; files?: string[] }>)
      .map(t => (Array.isArray(t.files) ? { ...t, count: t.files.length } : t))
      .filter(t => t.count > 0);
    obj.tags = tags;
    obj.totalTags = tags.length;
    if ('totalUsages' in obj) obj.totalUsages = tags.reduce((n, t) => n + t.count, 0);
  }
  return obj;
}

/**
 * The tool list a principal sees. Agent write tools advertise their server-enforced shape:
 * changeClass (from the key's classes) is required, and so is expectedSha on edits.
 */
export function scopeDefinitions(defs: ToolDefinition[], principal: Principal): ToolDefinition[] {
  const allowed = allowedTools(
    principal,
    defs.map(d => d.name)
  );
  if (!allowed) return defs;
  const key = principal.key!;
  return defs
    .filter(d => allowed.has(d.name))
    .map(d => {
      if (!AGENT_WRITE_TOOLS.has(d.name)) return d;
      const properties: Record<string, unknown> = {
        ...d.inputSchema.properties,
        changeClass: {
          type: 'string',
          enum: key.changeClasses,
          description: 'The kind of agent change this is; it is recorded in the change ledger.',
        },
        requestId: {
          type: 'string',
          description: 'Optional id of the run or request that made this change (ledger only).',
        },
      };
      const required = new Set([...(d.inputSchema.required ?? []), 'changeClass']);
      if (d.name !== 'create-note') required.add('expectedSha');
      if (d.name === 'create-note') delete properties.ifAbsent;
      const rules =
        d.name === 'create-note'
          ? ` For this key: only under ${key.createPrefixes.map(p => `"${p}"`).join(', ') || '(no prefixes)'}, and never over an existing note.`
          : d.name === 'append-to-section'
            ? ` For this key: only under the heading "${key.appendHeading ?? '(none)'}" (added at the end of the note if missing); content must end with a block id (^id).`
            : ` For this key: only the fields ${key.frontmatterKeys.map(k => `"${k}"`).join(', ') || '(none)'}.`;
      return {
        ...d,
        description: d.description + rules,
        inputSchema: { ...d.inputSchema, properties, required: [...required] },
      };
    });
}
