import fs from 'fs/promises';
import path from 'path';
import { confinedNotePath } from '../vault/confinedPath.js';
import type { ApplyStore, ChangeRow } from './applyStore.js';
import { replaceIfUnchanged, sha } from './write.js';

/** Change classes an agent key may write. None of them can graduate. */
export const AGENT_CLASSES = ['agent-log', 'agent-ref', 'agent-inbox', 'agent-status'];

/** Where undone agent creates go. Never deleted by the server; the indexer skips it. */
export const AGENT_TRASH = '_agent_trash';

export type UndoAction = 'restored' | 'block-removed' | 'trashed';

export interface UndoOutcome {
  code: 0 | 1;
  message?: string;
  action?: UndoAction;
  /** Vault path an undone create was moved to. */
  trashedTo?: string;
}

export interface UndoOptions {
  dry: boolean;
  log: (line: string) => void;
  /** Only undo this actor's own agent changes (a scoped key calling undo-change). */
  onlyActor?: string;
  now?: Date;
}

/**
 * Undo a change. Maintenance changes revert with every other change of the same finding (a
 * link-related fix edits two notes) and only when each note still holds exactly what
 * auto-apply wrote; the finding becomes a rejection. Agent changes (actor set) are undone alone:
 * restored exactly when the note is untouched, otherwise only the agent's block is removed, and
 * an agent's new note is moved to the agent trash. A later edit is never overwritten.
 */
export async function undoChange(
  store: ApplyStore,
  vaultPath: string,
  id: number,
  opts: UndoOptions
): Promise<UndoOutcome> {
  const change = await store.change(id);
  if (!change) return { code: 1, message: `no change ${id}` };
  if (opts.onlyActor !== undefined && (change.actor !== opts.onlyActor || !isAgentClass(change)))
    return { code: 1, message: `change ${id} is not one of this key's agent changes` };
  if (change.revertedAt) return { code: 1, message: `change ${id} was already reverted` };
  if (change.actor !== null) return undoAgentChange(store, vaultPath, change, opts);

  const group =
    change.findingId === null
      ? [change]
      : (await store.findingChanges(change.findingId)).filter(c => !c.revertedAt);
  const current = new Map<number, string>();
  for (const c of group) {
    let text: string;
    try {
      text = await fs.readFile(await confinedNotePath(vaultPath, c.path), 'utf8');
    } catch {
      return { code: 1, message: `cannot read ${c.path}` };
    }
    if (sha(text) !== c.afterSha)
      return {
        code: 1,
        message: `${c.path} changed after change ${c.id}; undo refused (restore it by hand or from a snapshot)`,
      };
    current.set(c.id, text);
  }
  for (const c of group)
    opts.log(`${opts.dry ? 'would restore' : 'restore'} ${c.path} (change ${c.id})`);
  if (opts.dry) return { code: 0 };
  const restored: typeof group = [];
  for (const c of group) {
    const r = await replaceIfUnchanged(vaultPath, c.path, current.get(c.id)!, c.beforeText);
    if (r !== 'written') {
      for (const done of restored.reverse())
        await replaceIfUnchanged(vaultPath, done.path, done.beforeText, current.get(done.id)!);
      return { code: 1, message: `${c.path}: ${r}; nothing was undone` };
    }
    restored.push(c);
  }
  await store.recordReverted(
    group.map(c => c.id),
    change.findingId,
    id
  );
  return { code: 0 };
}

function isAgentClass(change: ChangeRow): boolean {
  return change.actor !== null && AGENT_CLASSES.includes(change.class);
}

async function undoAgentChange(
  store: ApplyStore,
  vaultPath: string,
  change: ChangeRow,
  opts: UndoOptions
): Promise<UndoOutcome> {
  let current: string;
  try {
    current = await fs.readFile(await confinedNotePath(vaultPath, change.path), 'utf8');
  } catch {
    return { code: 1, message: `cannot read ${change.path}` };
  }
  const untouched = sha(current) === change.afterSha;

  if (change.beforeSha === '') {
    // The agent created this note. Move it aside rather than delete it, and only if untouched:
    // an edited note has become Josh's.
    if (!untouched)
      return {
        code: 1,
        message: `${change.path} was edited after change ${change.id}; undo refused (move it by hand)`,
      };
    const day = (opts.now ?? new Date()).toISOString().slice(0, 10);
    const target = await freeTrashPath(
      vaultPath,
      `${AGENT_TRASH}/${day}/${change.path}`,
      change.id
    );
    opts.log(
      `${opts.dry ? 'would move' : 'move'} ${change.path} to ${target} (change ${change.id})`
    );
    if (opts.dry) return { code: 0, action: 'trashed', trashedTo: target };
    const from = await confinedNotePath(vaultPath, change.path);
    const to = await confinedNotePath(vaultPath, target, true);
    if ((await fs.readFile(from, 'utf8')) !== current)
      return { code: 1, message: `${change.path}: raced; nothing was undone` };
    await fs.rename(from, to);
    await store.recordReverted([change.id], null, change.id);
    return { code: 0, action: 'trashed', trashedTo: target };
  }

  let next: string;
  let action: UndoAction;
  if (untouched) {
    next = change.beforeText;
    action = 'restored';
  } else if (change.blockId && change.insertedText) {
    const removed = removeBlock(current, change.insertedText, change.blockId);
    if (typeof removed !== 'string')
      return {
        code: 1,
        message: `${change.path} changed after change ${change.id} and ${removed.reason}; undo refused`,
      };
    next = removed;
    action = 'block-removed';
  } else {
    return {
      code: 1,
      message: `${change.path} changed after change ${change.id}; undo refused (restore it by hand)`,
    };
  }
  opts.log(
    `${opts.dry ? 'would' : 'will'} ${action === 'restored' ? 'restore' : 'remove the block from'} ${change.path} (change ${change.id})`
  );
  if (opts.dry) return { code: 0, action };
  const r = await replaceIfUnchanged(vaultPath, change.path, current, next);
  if (r !== 'written') return { code: 1, message: `${change.path}: ${r}; nothing was undone` };
  await store.recordReverted([change.id], null, change.id);
  return { code: 0, action };
}

/**
 * Remove an agent's inserted block from a note that changed since. Only when the block's lines
 * are still present byte for byte, exactly once, and no line outside them carries `^blockId`.
 */
export function removeBlock(
  content: string,
  inserted: string,
  blockId: string
): string | { reason: string } {
  const want = inserted.replace(/(\r?\n)+$/, '').split(/\r?\n/);
  const lines = content.split('\n');
  const bare = (line: string) => line.replace(/\r$/, '');
  const tag = new RegExp(`(^|\\s)\\^${blockId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  const starts: number[] = [];
  for (let i = 0; i + want.length <= lines.length; i++)
    if (want.every((w, j) => bare(lines[i + j]) === w)) starts.push(i);
  if (starts.length === 0) return { reason: 'its block was edited or removed' };
  if (starts.length > 1) return { reason: 'its block appears more than once' };
  const [start] = starts;
  const end = start + want.length;
  const carriers = lines.map((l, i) => (tag.test(bare(l)) ? i : -1)).filter(i => i >= 0);
  if (!carriers.some(i => i >= start && i < end))
    return { reason: `its block no longer carries ^${blockId}` };
  if (carriers.some(i => i < start || i >= end))
    return { reason: `another line carries ^${blockId}` };
  return [...lines.slice(0, start), ...lines.slice(end)].join('\n');
}

/** A trash path that does not exist yet: the change id is added when the name is taken. */
async function freeTrashPath(vaultPath: string, wanted: string, id: number): Promise<string> {
  for (const candidate of [wanted, wanted.replace(/\.md$/, ` (change ${id}).md`)]) {
    try {
      await fs.access(path.join(vaultPath, candidate));
    } catch {
      return candidate;
    }
  }
  throw new Error(`trash path for change ${id} is taken: ${wanted}`);
}
