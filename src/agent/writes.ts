/**
 * The write policy for agent-scope keys. Every rule is enforced here, on the exact bytes about
 * to be written, so an agent's prompt cannot widen it. Each allowed write is journalled in
 * brain_changes in the same step, and can be undone with undo-change.
 */

import fs from 'fs/promises';
import YAML from 'yaml';
import type { ApplyStore } from '../maintain/applyStore.js';
import { loadGuardPatterns, staticGuard } from '../maintain/guard.js';
import { sha } from '../maintain/write.js';
import { confinedVaultPath } from '../vault/confinedPath.js';
import { parseFrontmatter } from '../vault/frontmatter.js';
import type { VaultManager } from '../vault/VaultManager.js';
import type { WriteGuard, WriteRefused } from '../types/index.js';
import type { ScopedKey } from './keys.js';
import { normalise, permits } from './scope.js';

export interface AgentConfig {
  /** AGENT_WRITES=true; anything else keeps every agent write refused. */
  enabled: boolean;
  /** AGENT_WRITES_FLAG_FILE: while this file exists, agent writes are frozen. Required. */
  flagFile: string | null;
  /** AGENT_MIN_AGE_MINUTES: notes modified more recently than this are left alone. */
  minAgeMinutes: number;
  /** AGENT_DAILY_CAP: writes per key in any 24 hours. */
  dailyCap: number;
  /** MAINTAIN_GUARD_PATTERNS_FILE, else LEARN_REDACT_PATTERNS_FILE. Required. */
  guardPatternsFile: string;
  /** MAINTAIN_EXCLUDE_TAGS: notes with one of these tags are never edited. */
  excludeTags: string[];
}

export function readAgentConfig(env: NodeJS.ProcessEnv): AgentConfig {
  const int = (name: string, fallback: number, max: number) => {
    const raw = env[name] ?? String(fallback);
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0 || value > max)
      throw new Error(`Invalid ${name}=${raw}: expected an integer from 0 to ${max}`);
    return value;
  };
  return {
    enabled: env.AGENT_WRITES === 'true',
    flagFile: env.AGENT_WRITES_FLAG_FILE || null,
    minAgeMinutes: int('AGENT_MIN_AGE_MINUTES', 15, 10080),
    dailyCap: int('AGENT_DAILY_CAP', 30, 10000),
    guardPatternsFile: env.MAINTAIN_GUARD_PATTERNS_FILE || env.LEARN_REDACT_PATTERNS_FILE || '',
    excludeTags: (env.MAINTAIN_EXCLUDE_TAGS ?? 'code-graph')
      .split(',')
      .map(t => t.trim())
      .filter(Boolean),
  };
}

export interface AgentDeps {
  vault: VaultManager;
  vaultPath: string;
  ledger: ApplyStore | null;
  config: AgentConfig;
  now?: () => Date;
}

/** Why agent writes are stopped right now, or null. Fails closed on anything unexpected. */
export async function killSwitch(config: AgentConfig): Promise<string | null> {
  if (!config.enabled) return 'agent writes are off (AGENT_WRITES is not true)';
  if (!config.flagFile) return 'agent writes need AGENT_WRITES_FLAG_FILE';
  try {
    await fs.stat(config.flagFile);
    return 'agent writes are frozen (flag file present)';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return `agent writes are frozen (cannot check the flag file: ${(err as NodeJS.ErrnoException).code})`;
  }
}

const refuse = (path: string, reason: string): WriteRefused => ({ path, refused: true, reason });

/** `^id` at the end of the last non-blank line: the block id the agent's text must carry. */
export function blockIdOf(content: string): string | null {
  const last = content
    .split(/\r?\n/)
    .filter(l => l.trim())
    .pop();
  return last?.match(/(?:^|\s)\^([A-Za-z0-9-]+)\s*$/)?.[1] ?? null;
}

function agentOptOut(content: string): boolean {
  const { frontmatter } = parseFrontmatter(content);
  const flag = frontmatter?.agent;
  return flag === false || (typeof flag === 'string' && flag.trim().toLowerCase() === 'no');
}

function sensitive(text: string, patterns: RegExp[]): boolean {
  return patterns.some(re => {
    re.lastIndex = 0;
    return re.test(text);
  });
}

/**
 * Run one agent write tool for a scoped agent key. Returns the tool's result (with changeId),
 * a conflict, or a refusal; nothing is written unless every rule passes.
 */
export async function agentWrite(
  tool: string,
  args: Record<string, unknown>,
  key: ScopedKey,
  deps: AgentDeps
): Promise<unknown> {
  const rawPath = typeof args.path === 'string' ? args.path : '';
  const path = normalise(rawPath);
  const stop = await killSwitch(deps.config);
  if (stop) return refuse(path, stop);
  const ledger = deps.ledger;
  if (!ledger) return refuse(path, 'agent writes need the change ledger (DATABASE_URL)');
  const loaded = await loadGuardPatterns(deps.config.guardPatternsFile);
  if ('error' in loaded) return refuse(path, `agent writes are off: ${loaded.error}`);
  const patterns = loaded.patterns;

  const changeClass = args.changeClass;
  if (typeof changeClass !== 'string' || !key.changeClasses.includes(changeClass))
    return refuse(path, `changeClass must be one of ${key.changeClasses.join(', ')}`);
  if (!path.endsWith('.md')) return refuse(path, 'agent writes only touch .md notes');
  if (!permits(key, path)) return refuse(path, "path is outside this key's scope");
  const now = deps.now?.() ?? new Date();
  if (
    (await ledger.agentChangesSince(key.name, new Date(now.getTime() - 86400000))) >=
    deps.config.dailyCap
  )
    return refuse(path, `daily cap of ${deps.config.dailyCap} agent writes reached`);

  const requestId =
    typeof args.requestId === 'string' && args.requestId.length <= 200 ? args.requestId : null;
  const content = typeof args.content === 'string' ? args.content : '';
  let inserted: string;
  let blockId: string | null = null;

  if (tool === 'create-note') {
    if (!key.createPrefixes.some(p => path.startsWith(p)))
      return refuse(path, "new notes may only be created under this key's createPrefixes");
    inserted = content;
  } else if (tool === 'append-to-section') {
    if (!key.appendHeading || String(args.heading ?? '').trim() !== key.appendHeading)
      return refuse(path, `appends may only go under "${key.appendHeading ?? '(no heading set)'}"`);
    blockId = blockIdOf(content);
    if (!blockId) return refuse(path, 'appended text must end with a block id (^id)');
    inserted = content;
  } else if (tool === 'update-frontmatter') {
    const updates = args.updates;
    if (!updates || typeof updates !== 'object' || Array.isArray(updates))
      return refuse(path, 'updates must be an object');
    const fields = Object.keys(updates);
    const bad = fields.find(f => !key.frontmatterKeys.includes(f));
    if (!fields.length || bad)
      return refuse(
        path,
        `only these frontmatter fields may change: ${key.frontmatterKeys.join(', ')}`
      );
    inserted = YAML.stringify(updates);
  } else {
    return refuse(path, `${tool} is not an agent write`);
  }
  if (tool !== 'create-note' && typeof args.expectedSha !== 'string')
    return refuse(path, 'agent edits need expectedSha from a read');
  if (sensitive(inserted, patterns)) return refuse(path, 'the text matches a guard pattern');

  const guard: WriteGuard = {
    vet: async (before, next) => {
      if (sensitive(next, patterns)) return 'the resulting note matches a guard pattern';
      if (before === null) return null;
      if (agentOptOut(before)) return 'the note is marked agent: no';
      if (blockId && before.includes(`^${blockId}`))
        return `block id ^${blockId} is already in the note`;
      const doc = (await ledger.docs([path])).get(path);
      const why = staticGuard(doc, before, 'body', deps.config.excludeTags, patterns);
      if (why) return `the note is protected (${why})`;
      const stat = await fs.stat(await confinedVaultPath(deps.vaultPath, path));
      if (now.getTime() - stat.mtimeMs < deps.config.minAgeMinutes * 60000)
        return `recent: modified within the last ${deps.config.minAgeMinutes} minutes`;
      return null;
    },
    journal: (before, next, commit) =>
      ledger.recordAgentChange(
        {
          actor: key.name,
          class: changeClass,
          path,
          blockId,
          insertedText: tool === 'append-to-section' ? content : null,
          requestId,
        },
        async () =>
          (await commit())
            ? {
                beforeSha: before === null ? '' : sha(before),
                beforeText: before ?? '',
                afterSha: sha(next),
              }
            : null
      ),
  };

  const expectedSha =
    typeof args.expectedSha === 'string' ? args.expectedSha.toLowerCase() : undefined;
  if (tool === 'create-note')
    return deps.vault.createNote(path, content, { ifAbsent: true, guard });
  if (tool === 'append-to-section')
    return deps.vault.appendToSection(path, key.appendHeading!, content, {
      expectedSha,
      guard,
      createHeading: true,
    });
  return deps.vault.updateFrontmatter(path, args.updates as Record<string, unknown>, {
    expectedSha,
    guard,
    createIfMissing: false,
  });
}
