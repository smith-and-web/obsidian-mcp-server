import fs from 'fs/promises';
import path from 'path';
import { createHash } from 'crypto';
import { confinedNotePath } from '../vault/confinedPath.js';

export const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export type WriteResult = 'written' | 'raced' | 'missing';

/**
 * Commit `next` to `absPath` only if the file still holds `expected` (or, when `expected` is
 * null, does not exist yet). Stages a temp file next to it with exclusive creation, re-checks
 * size and mtime, re-runs `recheck` (path confinement), then renames over the note. The content
 * comparison is what decides; mtime only narrows the window between the last check and the
 * rename, which matters on network mounts where mtime is coarse.
 */
export async function commitFile(
  absPath: string,
  expected: string | null,
  next: string,
  recheck: () => Promise<unknown> = async () => undefined
): Promise<WriteResult> {
  if (expected === null) {
    try {
      await fs.writeFile(absPath, next, { encoding: 'utf8', flag: 'wx' });
      return 'written';
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return 'raced';
      throw err;
    }
  }
  let stat;
  let current: string;
  try {
    stat = await fs.stat(absPath);
    current = await fs.readFile(absPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
  if (current !== expected) return 'raced';
  const temp = path.join(path.dirname(absPath), `.${path.basename(absPath)}.apply.tmp`);
  let staged = false;
  try {
    await fs.writeFile(temp, next, { encoding: 'utf8', flag: 'wx', mode: stat.mode });
    staged = true;
    const again = await fs.stat(absPath);
    if (again.mtimeMs !== stat.mtimeMs || again.size !== stat.size) return 'raced';
    await recheck();
    await fs.rename(temp, absPath);
    staged = false;
    return 'written';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return 'raced';
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  } finally {
    if (staged) await fs.rm(temp, { force: true });
  }
}

/**
 * Replace a note's content only if it still equals `expected`: stage a temp file next to it,
 * re-check size and mtime, then rename. Mirrors atomicFrontmatterEdit for whole-note edits.
 */
export async function replaceIfUnchanged(
  vaultPath: string,
  rel: string,
  expected: string,
  next: string
): Promise<WriteResult> {
  const absPath = await confinedNotePath(vaultPath, rel);
  return commitFile(absPath, expected, next, () => confinedNotePath(vaultPath, rel));
}
