/**
 * VaultManager - Core class for Obsidian vault operations
 */

import fs from 'fs/promises';
import path from 'path';
import YAML from 'yaml';
import {
  parseFrontmatter,
  serializeFrontmatter,
  editFrontmatter,
  setFrontmatterField,
  toYamlNode,
} from './frontmatter.js';
import { stripTableEscape } from '../index/chunker.js';

import type {
  Frontmatter,
  VaultManagerOptions,
  ReadNoteOptions,
  ReadNoteResult,
  ReadMultipleNotesResult,
  WriteNoteOptions,
  WriteNoteResult,
  WriteConflict,
  WriteRefused,
  WriteStop,
  WriteGuard,
  CreateNoteOptions,
  ConditionalWriteOptions,
  DeleteNoteOptions,
  DeleteNoteResult,
  MoveNoteResult,
  DuplicateNoteResult,
  GetNotesInfoResult,
  NoteInfo,
  DirectoryResult,
  DeleteDirectoryOptions,
  ListVaultResult,
  GetFrontmatterResult,
  UpdateFrontmatterOptions,
  UpdateFrontmatterResult,
  AddTagsOptions,
  RemoveTagsOptions,
  TagResult,
  ListTagsOptions,
  ListTagsResult,
  FindNotesByTagOptions,
  FindNotesByTagResult,
  SearchMissingTagResult,
  AuditTagsResult,
  SearchOptions,
  SearchFileResult,
  SearchMatch,
  BacklinkResult,
  BrokenLinksResult,
  AppendResult,
  SectionResult,
  InsertAtMarkerResult,
  ReadSectionResult,
  ListHeadingsResult,
  FindReplaceOptions,
  FindReplaceResult,
  FindReplaceFileResult,
  CompactKeyMap,
} from '../types/index.js';
import {
  applySearchBudget,
  estimateTokens,
  outlineOf,
  type BudgetedSearchResult,
} from './budget.js';
import { markdownHeadings, sectionRange, writeSection } from './sections.js';
import { confinedVaultPath } from './confinedPath.js';
import { commitFile, sha } from '../maintain/write.js';

/** A note read for a write: its absolute path and current content (null when absent). */
interface WriteTarget {
  abs: string;
  before: string | null;
}

/** A write that happened: the new sha, and the ledger id when a guard journalled it. */
interface Committed {
  sha: string;
  changeId?: number;
}

export class VaultManager {
  private vaultPath: string;
  private compactResponses: boolean;
  private readOutlineTokens: number;
  private searchBudgetTokens: number;
  private atomicWrites: boolean;

  constructor(vaultPath: string, options: VaultManagerOptions = {}) {
    this.vaultPath = vaultPath;
    this.compactResponses = options.compactResponses || false;
    this.readOutlineTokens = options.readOutlineTokens || 0;
    this.searchBudgetTokens = options.searchBudgetTokens || 0;
    this.atomicWrites = options.atomicWrites || false;
  }

  // ============================================
  // Conditional writes
  // ============================================

  /** Vault-relative path for a write: leading slashes dropped, as _resolve does for reads. */
  private _writeRel(relPath: string): string {
    if (typeof relPath !== 'string' || relPath.includes('\0')) throw new Error('Invalid path');
    return relPath.replace(/^[/\\]+/, '');
  }

  /** Absolute path for a write, realpath-confined so a symlink cannot lead outside the vault. */
  private async _writePath(relPath: string, createParents = false): Promise<string> {
    return confinedVaultPath(this.vaultPath, this._writeRel(relPath), createParents);
  }

  private _conflict(
    notePath: string,
    reason: WriteConflict['reason'],
    current: string | null
  ): WriteConflict {
    return {
      path: notePath,
      conflict: true,
      reason,
      currentSha: current === null ? null : sha(current),
    };
  }

  /**
   * Read a note for a write and check expectedSha. Returns a conflict if the note does not
   * match. When the note is missing: a conflict if expectedSha was given, `before: null` if
   * `allowMissing`, otherwise the read error (today's behaviour for edits of a missing note).
   */
  private async _readForWrite(
    notePath: string,
    opts: ConditionalWriteOptions & { allowMissing?: boolean; createParents?: boolean } = {}
  ): Promise<WriteTarget | WriteConflict> {
    const abs = await this._writePath(notePath, opts.createParents);
    let before: string | null;
    try {
      before = await fs.readFile(abs, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if (opts.expectedSha !== undefined) return this._conflict(notePath, 'missing', null);
      if (!opts.allowMissing) throw err;
      before = null;
    }
    if (opts.expectedSha !== undefined && before !== null && sha(before) !== opts.expectedSha)
      return this._conflict(notePath, 'sha-mismatch', before);
    return { abs, before };
  }

  /**
   * Commit new content. Atomic (only if the note still holds `before`, staged and renamed) when
   * expectedSha was given or ATOMIC_WRITES is on; otherwise a plain write, as before 1.19.
   * Returns the new sha, or a conflict when the note changed under us.
   */
  private async _commit(
    notePath: string,
    target: WriteTarget,
    next: string,
    opts: ConditionalWriteOptions
  ): Promise<Committed | WriteStop> {
    if (opts.guard) return this._guardedCommit(notePath, target, next, opts.guard);
    if (opts.expectedSha === undefined && !this.atomicWrites) {
      await fs.writeFile(target.abs, next, 'utf-8');
      return { sha: sha(next) };
    }
    return this._atomicCommit(notePath, target, next);
  }

  private async _atomicCommit(
    notePath: string,
    target: WriteTarget,
    next: string
  ): Promise<Committed | WriteConflict> {
    const result = await commitFile(target.abs, target.before, next, () =>
      this._writePath(notePath)
    );
    if (result === 'written') return { sha: sha(next) };
    const reason = target.before === null ? 'exists' : result === 'missing' ? 'missing' : 'raced';
    return this._conflict(notePath, reason, await this._readOrNull(target.abs));
  }

  /**
   * A scoped key's write: vetted on the exact bytes, committed atomically, and journalled in
   * the same step. A journal failure after the write landed rolls the note back.
   */
  private async _guardedCommit(
    notePath: string,
    target: WriteTarget,
    next: string,
    guard: WriteGuard
  ): Promise<Committed | WriteStop> {
    const reason = await guard.vet(target.before, next);
    if (reason) return { path: notePath, refused: true, reason };
    let outcome: Committed | WriteConflict | null = null;
    let changeId: number | null;
    try {
      changeId = await guard.journal(target.before, next, async () => {
        outcome = await this._atomicCommit(notePath, target, next);
        return !VaultManager.isConflict(outcome);
      });
    } catch (err) {
      if (outcome && !VaultManager.isConflict(outcome)) await this._rollBack(target, next);
      throw err;
    }
    const done = outcome as Committed | WriteConflict | null;
    if (!done) throw new Error('write guard did not run the commit');
    if (VaultManager.isConflict(done)) return done;
    return changeId === null ? done : { ...done, changeId };
  }

  /** Undo a just-committed guarded write whose journal entry failed. */
  private async _rollBack(target: WriteTarget, next: string): Promise<void> {
    if (target.before !== null) {
      await commitFile(target.abs, next, target.before);
      return;
    }
    if ((await this._readOrNull(target.abs)) === next) await fs.rm(target.abs, { force: true });
  }

  /** A file's content, or null when it cannot be read (for a conflict's currentSha). */
  private async _readOrNull(abs: string): Promise<string | null> {
    try {
      return await fs.readFile(abs, 'utf-8');
    } catch {
      return null;
    }
  }

  /**
   * The new sha for a write result. Only conditional writes report it, so unconditional writes
   * keep their pre-1.19 result shape.
   */
  private _shaOut(
    opts: ConditionalWriteOptions,
    committed: Committed
  ): { sha?: string; changeId?: number } {
    return {
      ...(opts.expectedSha !== undefined || this.atomicWrites || opts.guard
        ? { sha: committed.sha }
        : {}),
      ...(committed.changeId !== undefined ? { changeId: committed.changeId } : {}),
    };
  }

  /** Whether a value returned by a write method is a conflict (nothing was written). */
  static isConflict(value: unknown): value is WriteConflict {
    return (
      typeof value === 'object' && value !== null && (value as WriteConflict).conflict === true
    );
  }

  /** Whether a write method returned without writing: a conflict or a policy refusal. */
  static stopped(value: unknown): value is WriteStop {
    return (
      VaultManager.isConflict(value) ||
      (typeof value === 'object' && value !== null && (value as WriteRefused).refused === true)
    );
  }

  /**
   * Resolve a vault-relative path to an absolute path, refusing anything that
   * escapes the vault root (`..` traversal, absolute paths, NUL bytes).
   * Leading slashes are treated as vault-relative for client compatibility.
   * Note: this is a lexical check; symlinks inside the vault are not followed-checked.
   */
  private _resolve(relPath: string): string {
    if (typeof relPath !== 'string' || relPath.includes('\0')) {
      throw new Error('Invalid path');
    }
    const root = path.resolve(this.vaultPath);
    const full = path.resolve(root, relPath.replace(/^[/\\]+/, ''));
    if (full !== root && !full.startsWith(root + path.sep)) {
      throw new Error(`Path escapes vault: ${relPath}`);
    }
    return full;
  }

  /**
   * Minify response object keys for token optimization (40-60% smaller)
   * Maps verbose keys to short keys when compact mode is enabled
   */

  private _compact<T>(obj: T): T {
    if (!this.compactResponses) return obj;

    const keyMap: CompactKeyMap = {
      path: 'p',
      content: 'c',
      frontmatter: 'fm',
      hasFrontmatter: 'hfm',
      directory: 'd',
      files: 'f',
      directories: 'ds',
      created: 'cr',
      updated: 'up',
      deleted: 'del',
      moved: 'mv',
      duplicated: 'dup',
      renamed: 'rn',
      appended: 'ap',
      replaced: 'rp',
      inserted: 'ins',
      tags: 't',
      added: 'add',
      removed: 'rm',
      location: 'loc',
      results: 'r',
      errors: 'e',
      totalFiles: 'tf',
      totalMatches: 'tm',
      filesMatched: 'fmd',
      matches: 'm',
      line: 'l',
      context: 'ctx',
      before: 'b',
      after: 'a',
      size: 'sz',
      modified: 'mod',
      name: 'n',
      extension: 'ext',
      successful: 'ok',
      failed: 'fail',
      totalRequested: 'req',
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const compact: Record<string, any> = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const [key, value] of Object.entries(obj as Record<string, any>)) {
      const newKey = keyMap[key] || key;
      if (Array.isArray(value)) {
        compact[newKey] = value.map(v =>
          typeof v === 'object' && v !== null ? this._compact(v) : v
        );
      } else if (typeof value === 'object' && value !== null) {
        compact[newKey] = this._compact(value);
      } else {
        compact[newKey] = value;
      }
    }
    return compact as T;
  }

  // Re-export frontmatter utilities as methods for backward compatibility
  parseFrontmatter(content: string) {
    return parseFrontmatter(content);
  }

  serializeFrontmatter(frontmatter: Frontmatter): string {
    return serializeFrontmatter(frontmatter);
  }

  // ============================================
  // Note CRUD Operations
  // ============================================

  async readNote(notePath: string, options: ReadNoteOptions = {}): Promise<ReadNoteResult> {
    const { frontmatterOnly = false, full = false } = options;
    const fullPath = this._resolve(notePath);
    const content = await fs.readFile(fullPath, 'utf-8');

    if (frontmatterOnly) {
      const { frontmatter, raw } = this.parseFrontmatter(content);
      return {
        path: notePath,
        hasFrontmatter: !!frontmatter,
        frontmatter: frontmatter || null,
        raw: raw || null,
        sha: sha(content),
      };
    }

    const tokens = estimateTokens(content);
    if (!full && this.readOutlineTokens > 0 && tokens > this.readOutlineTokens) {
      const { frontmatter } = this.parseFrontmatter(content);
      return {
        path: notePath,
        outline: true,
        tokens,
        frontmatter: frontmatter || null,
        sections: outlineOf(content),
        hint:
          `This note is about ${tokens} tokens, over this server's ${this.readOutlineTokens}-token read limit, ` +
          'so only its outline is returned. Read what you need with read-section (pass a heading exactly as ' +
          "listed; it includes that heading's subsections), or call read-note with full: true for the whole note.",
        sha: sha(content),
      };
    }

    return { path: notePath, content, sha: sha(content) };
  }

  async readMultipleNotes(
    paths: string[],
    options: ReadNoteOptions = {}
  ): Promise<ReadMultipleNotesResult> {
    const { frontmatterOnly = false, full = false } = options;
    const results: ReadNoteResult[] = [];
    const errors: Array<{ path: string; error: string }> = [];

    for (const notePath of paths) {
      try {
        const result = await this.readNote(notePath, { frontmatterOnly, full });
        results.push(result);
      } catch (err) {
        errors.push({ path: notePath, error: (err as Error).message });
      }
    }

    return {
      totalRequested: paths.length,
      successful: results.length,
      failed: errors.length,
      results,
      errors: errors.length > 0 ? errors : undefined,
    };
  }

  /**
   * Create a note (parents included). With ifAbsent the file is created exclusively and an
   * existing note is left alone (conflict `exists`); without it an existing note is overwritten,
   * as before 1.19.
   */
  async createNote(
    notePath: string,
    content: string,
    options: CreateNoteOptions & { guard?: WriteGuard } = {}
  ): Promise<{ path: string; created: boolean; sha?: string; changeId?: number } | WriteStop> {
    const fullPath = await this._writePath(notePath, true);
    if (options.guard) {
      const committed = await this._commit(
        notePath,
        { abs: fullPath, before: null },
        content,
        options
      );
      if (VaultManager.stopped(committed)) return committed;
      return { path: notePath, created: true, ...this._shaOut(options, committed) };
    }
    if (options.ifAbsent) {
      if ((await commitFile(fullPath, null, content)) !== 'written')
        return this._conflict(notePath, 'exists', await this._readOrNull(fullPath));
    } else {
      await fs.writeFile(fullPath, content, 'utf-8');
    }
    return { path: notePath, created: true, ...(options.ifAbsent ? { sha: sha(content) } : {}) };
  }

  /** Replace a note's whole content. Creates the note if missing unless expectedSha is given. */
  async editNote(
    notePath: string,
    content: string,
    options: ConditionalWriteOptions = {}
  ): Promise<{ path: string; updated: boolean; sha?: string } | WriteStop> {
    const target = await this._readForWrite(notePath, { ...options, allowMissing: true });
    if (VaultManager.isConflict(target)) return target;
    const committed = await this._commit(notePath, target, content, options);
    if (VaultManager.stopped(committed)) return committed;
    return { path: notePath, updated: true, ...this._shaOut(options, committed) };
  }

  async deleteNote(notePath: string, options: DeleteNoteOptions = {}): Promise<DeleteNoteResult> {
    const { confirm } = options;
    const fullPath = this._resolve(notePath);
    const filename = path.basename(notePath);

    // Safety: require confirmation matching the filename
    if (confirm !== filename) {
      return {
        path: notePath,
        deleted: false,
        error: `Safety check failed: confirm must match filename "${filename}". Pass confirm: "${filename}" to delete.`,
      };
    }

    await fs.unlink(fullPath);
    return this._compact({ path: notePath, deleted: true });
  }

  async moveNote(fromPath: string, toPath: string): Promise<MoveNoteResult> {
    const fullFromPath = this._resolve(fromPath);
    const fullToPath = this._resolve(toPath);
    const dir = path.dirname(fullToPath);
    await fs.mkdir(dir, { recursive: true });
    await fs.rename(fullFromPath, fullToPath);
    return { from: fromPath, to: toPath, moved: true };
  }

  async duplicateNote(sourcePath: string, destPath: string): Promise<DuplicateNoteResult> {
    const fullSourcePath = this._resolve(sourcePath);
    const fullDestPath = this._resolve(destPath);

    // Check source exists
    await fs.stat(fullSourcePath);

    // Check destination doesn't exist
    try {
      await fs.stat(fullDestPath);
      throw new Error(`Destination already exists: ${destPath}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    // Create parent directory if needed
    const dir = path.dirname(fullDestPath);
    await fs.mkdir(dir, { recursive: true });

    // Copy the file
    await fs.copyFile(fullSourcePath, fullDestPath);

    return this._compact({ source: sourcePath, destination: destPath, duplicated: true });
  }

  /**
   * Unified write operation with multiple modes
   */
  async writeNote(
    notePath: string,
    content: string,
    options: WriteNoteOptions = {}
  ): Promise<WriteNoteResult | WriteStop> {
    const { mode = 'overwrite', expectedSha } = options;
    const conditional = expectedSha !== undefined || this.atomicWrites;

    if (mode === 'append' && !conditional) {
      const fullPath = await this._writePath(notePath);
      await fs.appendFile(fullPath, content, 'utf-8');
      return this._compact({ path: notePath, mode, written: true });
    }

    const effective = mode === 'append' || mode === 'prepend' ? mode : 'overwrite';
    const target = await this._readForWrite(notePath, {
      expectedSha,
      // append creates a missing note (fs.appendFile did); prepend never did.
      allowMissing: effective !== 'prepend',
      createParents: effective === 'overwrite',
    });
    if (VaultManager.isConflict(target)) return target;
    const before = target.before ?? '';
    const next =
      effective === 'append'
        ? before + content
        : effective === 'prepend'
          ? content + before
          : content;
    const committed = await this._commit(notePath, target, next, { expectedSha });
    if (VaultManager.stopped(committed)) return committed;
    return this._compact({
      path: notePath,
      mode: effective,
      written: true,
      ...this._shaOut({ expectedSha }, committed),
    });
  }

  /**
   * Get file info without reading content (efficient for scanning)
   */
  async getNotesInfo(paths: string | string[]): Promise<GetNotesInfoResult> {
    const pathArray = Array.isArray(paths) ? paths : [paths];
    const results: NoteInfo[] = [];
    const errors: Array<{ path: string; error: string }> = [];

    for (const notePath of pathArray) {
      try {
        const fullPath = this._resolve(notePath);
        const stats = await fs.stat(fullPath);

        // Quick frontmatter check - read first 1KB to check for ---
        const fd = await fs.open(fullPath, 'r');
        const buffer = Buffer.alloc(1024);
        await fd.read(buffer, 0, 1024, 0);
        await fd.close();
        const preview = buffer.toString('utf-8');
        const hasFrontmatter = preview.trimStart().startsWith('---');
        const noteSha = sha(await fs.readFile(fullPath, 'utf-8'));

        results.push({
          path: notePath,
          name: path.basename(notePath, '.md'),
          extension: path.extname(notePath),
          size: stats.size,
          modified: stats.mtime.toISOString(),
          created: stats.birthtime.toISOString(),
          hasFrontmatter,
          sha: noteSha,
        });
      } catch (err) {
        errors.push({ path: notePath, error: (err as Error).message });
      }
    }

    const response: GetNotesInfoResult = {
      totalRequested: pathArray.length,
      successful: results.length,
      failed: errors.length,
      results,
      ...(errors.length > 0 && { errors }),
    };

    return this._compact(response);
  }

  // ============================================
  // Directory Operations
  // ============================================

  async createDirectory(dirPath: string): Promise<DirectoryResult> {
    const fullPath = this._resolve(dirPath);
    await fs.mkdir(fullPath, { recursive: true });
    return { path: dirPath, created: true };
  }

  async deleteDirectory(
    dirPath: string,
    options: DeleteDirectoryOptions = {}
  ): Promise<DirectoryResult & { recursive: boolean }> {
    const { recursive = false } = options;
    const fullPath = this._resolve(dirPath);

    const stats = await fs.stat(fullPath);
    if (!stats.isDirectory()) {
      throw new Error(`Path is not a directory: ${dirPath}`);
    }

    const entries = await fs.readdir(fullPath);
    if (entries.length > 0 && !recursive) {
      throw new Error(
        `Directory is not empty: ${dirPath}. Use recursive=true to delete non-empty directories.`
      );
    }

    if (recursive) {
      await fs.rm(fullPath, { recursive: true });
    } else {
      await fs.rmdir(fullPath);
    }

    return { path: dirPath, deleted: true, recursive };
  }

  async renameDirectory(
    fromPath: string,
    toPath: string
  ): Promise<{ from: string; to: string; renamed: boolean }> {
    const fullFromPath = this._resolve(fromPath);
    const fullToPath = this._resolve(toPath);

    const stats = await fs.stat(fullFromPath);
    if (!stats.isDirectory()) {
      throw new Error(`Source path is not a directory: ${fromPath}`);
    }

    try {
      await fs.stat(fullToPath);
      throw new Error(`Destination already exists: ${toPath}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    const parentDir = path.dirname(fullToPath);
    await fs.mkdir(parentDir, { recursive: true });
    await fs.rename(fullFromPath, fullToPath);

    return { from: fromPath, to: toPath, renamed: true };
  }

  async listVault(directory: string = ''): Promise<ListVaultResult> {
    const fullPath = this._resolve(directory);
    const entries = await fs.readdir(fullPath, { withFileTypes: true });

    const files: string[] = [];
    const dirs: string[] = [];

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;

      const relativePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        dirs.push(relativePath);
      } else if (entry.isFile()) {
        files.push(relativePath);
      }
    }

    return { directory, files, directories: dirs };
  }

  // ============================================
  // Frontmatter Operations
  // ============================================

  async getFrontmatter(notePath: string): Promise<GetFrontmatterResult> {
    const fullPath = this._resolve(notePath);
    const content = await fs.readFile(fullPath, 'utf-8');

    const { frontmatter, raw } = this.parseFrontmatter(content);

    if (!frontmatter) {
      return {
        path: notePath,
        hasFrontmatter: false,
        frontmatter: null,
        raw: null,
        sha: sha(content),
      };
    }

    return { path: notePath, hasFrontmatter: true, frontmatter, raw, sha: sha(content) };
  }

  async updateFrontmatter(
    notePath: string,
    updates: Frontmatter,
    options: UpdateFrontmatterOptions = {}
  ): Promise<UpdateFrontmatterResult | WriteStop> {
    const { createIfMissing = true, expectedSha } = options;
    const target = await this._readForWrite(notePath, { expectedSha });
    if (VaultManager.isConflict(target)) return target;
    const content = target.before!;

    // Edited in place: fields that are not updated keep their exact text (dates, quoting,
    // list style, comments). Null/undefined values delete the field.
    const edited = editFrontmatter(
      content,
      doc => {
        for (const [key, value] of Object.entries(updates)) setFrontmatterField(doc, key, value);
      },
      { createIfMissing }
    );
    if (!edited) {
      throw new Error(`No frontmatter found in ${notePath} and createIfMissing is false`);
    }

    const committed = await this._commit(notePath, target, edited.content, options);
    if (VaultManager.stopped(committed)) return committed;

    return {
      path: notePath,
      updated: true,
      frontmatter: edited.frontmatter,
      ...this._shaOut(options, committed),
    };
  }

  // ============================================
  // Tag Operations
  // ============================================

  async addTags(
    notePath: string,
    tags: string[],
    options: AddTagsOptions = {}
  ): Promise<TagResult | WriteStop> {
    const { location = 'frontmatter', expectedSha } = options;
    const target = await this._readForWrite(notePath, { expectedSha });
    if (VaultManager.isConflict(target)) return target;
    let content = target.before!;

    if (location === 'frontmatter') {
      let tagsToAdd: string[] = [];
      const edited = editFrontmatter(content, doc => {
        const existing = doc.get('tags', true);
        if (YAML.isSeq(existing)) {
          const have = existing.items.map(i => String(YAML.isScalar(i) ? i.value : i));
          tagsToAdd = tags.filter(t => !have.includes(t));
          for (const t of tagsToAdd) existing.add(toYamlNode(doc, t) as YAML.Node);
        } else {
          tagsToAdd = tags.filter((t, i) => tags.indexOf(t) === i);
          setFrontmatterField(doc, 'tags', tagsToAdd);
        }
      });
      const newContent = edited!.content;

      const committed = await this._commit(notePath, target, newContent, { expectedSha });
      if (VaultManager.stopped(committed)) return committed;
      return {
        path: notePath,
        tags: tagsToAdd,
        added: tagsToAdd,
        location: 'frontmatter',
        ...this._shaOut({ expectedSha }, committed),
      };
    } else {
      const tagString = tags.map(t => `#${t}`).join(' ');
      content += `\n\n${tagString}`;

      const committed = await this._commit(notePath, target, content, { expectedSha });
      if (VaultManager.stopped(committed)) return committed;
      return {
        path: notePath,
        tags,
        added: tags,
        location: 'inline',
        ...this._shaOut({ expectedSha }, committed),
      };
    }
  }

  async removeTags(
    notePath: string,
    tags: string[],
    options: RemoveTagsOptions = {}
  ): Promise<(TagResult & { removedFrom: string[] }) | WriteStop> {
    const { location = 'both', expectedSha } = options;
    const target = await this._readForWrite(notePath, { expectedSha });
    if (VaultManager.isConflict(target)) return target;
    let content = target.before!;

    const removedFrom: string[] = [];

    if (location === 'frontmatter' || location === 'both') {
      let removedAny = false;
      try {
        const edited = editFrontmatter(
          content,
          doc => {
            const seq = doc.get('tags', true);
            if (!YAML.isSeq(seq)) return;
            for (let i = seq.items.length - 1; i >= 0; i--) {
              const item = seq.items[i];
              if (tags.includes(String(YAML.isScalar(item) ? item.value : item))) {
                seq.items.splice(i, 1);
                removedAny = true;
              }
            }
          },
          { createIfMissing: false }
        );
        if (edited && removedAny) {
          removedFrom.push('frontmatter');
          content = edited.content;
        }
      } catch {
        // Frontmatter is not valid YAML: leave it alone (inline tags can still be removed).
      }
    }

    if (location === 'inline' || location === 'both') {
      const originalContent = content;
      for (const tag of tags) {
        const tagRegex = new RegExp(`#${tag}(?![a-zA-Z0-9_/-])\\s*`, 'g');
        content = content.replace(tagRegex, '');
      }
      if (content !== originalContent) {
        removedFrom.push('inline');
      }
    }

    const committed = await this._commit(notePath, target, content, { expectedSha });
    if (VaultManager.stopped(committed)) return committed;
    return {
      path: notePath,
      tags,
      removed: tags,
      removedFrom,
      ...this._shaOut({ expectedSha }, committed),
    };
  }

  async listTags(options: ListTagsOptions = {}): Promise<ListTagsResult> {
    const { directory = '', includeFiles = false } = options;
    const searchPath = directory ? this._resolve(directory) : this.vaultPath;

    const tagCounts: Record<string, number> = {};
    const tagFiles: Record<string, string[]> = {};

    await this._collectTagsFromDirectory(searchPath, directory, tagCounts, tagFiles);

    const sortedTags = Object.entries(tagCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([tag, count]) => {
        const result: { tag: string; count: number; files?: string[] } = { tag, count };
        if (includeFiles) {
          result.files = tagFiles[tag];
        }
        return result;
      });

    return {
      directory: directory || '(entire vault)',
      totalTags: sortedTags.length,
      totalUsages: Object.values(tagCounts).reduce((a, b) => a + b, 0),
      tags: sortedTags,
    };
  }

  private async _collectTagsFromDirectory(
    dir: string,
    basePath: string,
    tagCounts: Record<string, number>,
    tagFiles: Record<string, string[]>
  ): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.join(basePath, entry.name);

      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await this._collectTagsFromDirectory(fullPath, relativePath, tagCounts, tagFiles);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        try {
          const content = await fs.readFile(fullPath, 'utf-8');

          // Find inline tags
          const inlineTagRegex = /#([a-zA-Z0-9_/-]+)/g;
          let match;
          while ((match = inlineTagRegex.exec(content)) !== null) {
            const tag = match[1];
            tagCounts[tag] = (tagCounts[tag] || 0) + 1;
            if (!tagFiles[tag]) tagFiles[tag] = [];
            if (!tagFiles[tag].includes(relativePath)) {
              tagFiles[tag].push(relativePath);
            }
          }

          // Check frontmatter tags
          const { frontmatter } = this.parseFrontmatter(content);
          if (frontmatter && frontmatter.tags && Array.isArray(frontmatter.tags)) {
            for (const tag of frontmatter.tags as string[]) {
              tagCounts[tag] = (tagCounts[tag] || 0) + 1;
              if (!tagFiles[tag]) tagFiles[tag] = [];
              if (!tagFiles[tag].includes(relativePath)) {
                tagFiles[tag].push(relativePath);
              }
            }
          }
        } catch {
          // Skip files that can't be read
        }
      }
    }
  }

  async findNotesByTag(
    tag: string,
    options: FindNotesByTagOptions = {}
  ): Promise<FindNotesByTagResult> {
    const { directory = '', matchExact = false } = options;
    const searchPath = directory ? this._resolve(directory) : this.vaultPath;

    const matchingFiles: Array<{
      path: string;
      occurrences: Array<{ tag: string; line?: number; source: string }>;
    }> = [];
    await this._findNotesByTagInDirectory(searchPath, directory, tag, matchExact, matchingFiles);

    return {
      tag,
      directory: directory || '(entire vault)',
      matchExact,
      totalFiles: matchingFiles.length,
      files: matchingFiles.map(f => f.path),
    };
  }

  private async _findNotesByTagInDirectory(
    dir: string,
    basePath: string,
    tag: string,
    matchExact: boolean,
    matchingFiles: Array<{
      path: string;
      occurrences: Array<{ tag: string; line?: number; source: string }>;
    }>
  ): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.join(basePath, entry.name);

      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await this._findNotesByTagInDirectory(
          fullPath,
          relativePath,
          tag,
          matchExact,
          matchingFiles
        );
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        try {
          const content = await fs.readFile(fullPath, 'utf-8');
          let hasTag = false;
          const tagLocations: Array<{ tag: string; line?: number; source: string }> = [];

          // Check inline tags
          const inlineTagRegex = /#([a-zA-Z0-9_/-]+)/g;
          let match;
          while ((match = inlineTagRegex.exec(content)) !== null) {
            const foundTag = match[1];
            const matches = matchExact
              ? foundTag === tag
              : foundTag.toLowerCase().includes(tag.toLowerCase());

            if (matches) {
              hasTag = true;
              const beforeMatch = content.slice(0, match.index);
              const lineNumber = (beforeMatch.match(/\n/g) || []).length + 1;
              tagLocations.push({ tag: foundTag, line: lineNumber, source: 'inline' });
            }
          }

          // Check frontmatter tags
          const { frontmatter } = this.parseFrontmatter(content);
          if (frontmatter && frontmatter.tags && Array.isArray(frontmatter.tags)) {
            for (const fmTag of frontmatter.tags as string[]) {
              const matches = matchExact
                ? fmTag === tag
                : fmTag.toLowerCase().includes(tag.toLowerCase());

              if (matches) {
                hasTag = true;
                tagLocations.push({ tag: fmTag, source: 'frontmatter' });
              }
            }
          }

          if (hasTag) {
            matchingFiles.push({
              path: relativePath,
              occurrences: tagLocations,
            });
          }
        } catch {
          // Skip files that can't be read
        }
      }
    }
  }

  async searchMissingTag(
    tag: string,
    options: { directory?: string } = {}
  ): Promise<SearchMissingTagResult> {
    const { directory = '' } = options;
    const searchPath = directory ? this._resolve(directory) : this.vaultPath;

    const missingFiles: string[] = [];
    await this._findNotesMissingTagInDirectory(searchPath, directory, tag, missingFiles);

    return {
      tag,
      directory: directory || '(entire vault)',
      totalFiles: missingFiles.length,
      files: missingFiles,
    };
  }

  private async _findNotesMissingTagInDirectory(
    dir: string,
    basePath: string,
    tag: string,
    missingFiles: string[]
  ): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.join(basePath, entry.name);

      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await this._findNotesMissingTagInDirectory(fullPath, relativePath, tag, missingFiles);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        try {
          const content = await fs.readFile(fullPath, 'utf-8');
          let hasTag = false;

          const inlineTagRegex = /#([a-zA-Z0-9_/-]+)/g;
          let match;
          while ((match = inlineTagRegex.exec(content)) !== null) {
            if (match[1] === tag || match[1].startsWith(tag + '/')) {
              hasTag = true;
              break;
            }
          }

          if (!hasTag) {
            const { frontmatter } = this.parseFrontmatter(content);
            if (frontmatter && frontmatter.tags && Array.isArray(frontmatter.tags)) {
              hasTag = (frontmatter.tags as string[]).some(
                t => t === tag || t.startsWith(tag + '/')
              );
            }
          }

          if (!hasTag) {
            missingFiles.push(relativePath);
          }
        } catch {
          // Skip files that can't be read
        }
      }
    }
  }

  async auditTags(directory: string, requiredTags: string[]): Promise<AuditTagsResult> {
    const searchPath = directory ? this._resolve(directory) : this.vaultPath;

    const auditResults: Array<{
      path: string;
      missingTags: string[];
      existingTags: string[];
    }> = [];
    await this._auditTagsInDirectory(searchPath, directory || '', requiredTags, auditResults);

    const compliant = auditResults.filter(r => r.missingTags.length === 0);
    const nonCompliant = auditResults.filter(r => r.missingTags.length > 0);

    return {
      directory: directory || '(entire vault)',
      requiredTags,
      totalFiles: auditResults.length,
      compliant: compliant.length,
      nonCompliant: nonCompliant.length,
      results: nonCompliant.map(r => ({ path: r.path, missingTags: r.missingTags })),
    };
  }

  private async _auditTagsInDirectory(
    dir: string,
    basePath: string,
    requiredTags: string[],
    auditResults: Array<{ path: string; missingTags: string[]; existingTags: string[] }>
  ): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.join(basePath, entry.name);

      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await this._auditTagsInDirectory(fullPath, relativePath, requiredTags, auditResults);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        try {
          const content = await fs.readFile(fullPath, 'utf-8');
          const fileTags = new Set<string>();

          const inlineTagRegex = /#([a-zA-Z0-9_/-]+)/g;
          let match;
          while ((match = inlineTagRegex.exec(content)) !== null) {
            fileTags.add(match[1]);
          }

          const { frontmatter } = this.parseFrontmatter(content);
          if (frontmatter && frontmatter.tags && Array.isArray(frontmatter.tags)) {
            (frontmatter.tags as string[]).forEach(t => fileTags.add(t));
          }

          const missingTags = requiredTags.filter(
            reqTag => !Array.from(fileTags).some(t => t === reqTag || t.startsWith(reqTag + '/'))
          );

          auditResults.push({
            path: relativePath,
            missingTags,
            existingTags: Array.from(fileTags),
          });
        } catch {
          // Skip files that can't be read
        }
      }
    }
  }

  // ============================================
  // Search Operations
  // ============================================

  async searchVault(query: string, options: SearchOptions = {}): Promise<BudgetedSearchResult> {
    const {
      directory = '',
      searchContent = true,
      searchFilenames = true,
      caseSensitive = false,
      maxResults = 100,
      includeContext = true,
      contextLines = this.searchBudgetTokens > 0 ? 1 : 2,
    } = options;

    const results: SearchFileResult[] = [];
    const searchPath = directory ? this._resolve(directory) : this.vaultPath;

    await this._searchDirectoryEnhanced(searchPath, query, results, directory, {
      searchContent,
      searchFilenames,
      caseSensitive,
      maxResults,
      includeContext,
      contextLines,
    });

    return applySearchBudget(
      {
        query,
        options: { directory, searchContent, searchFilenames, caseSensitive },
        totalMatches: results.reduce((sum, r) => sum + (r.matches ? r.matches.length : 1), 0),
        filesMatched: results.length,
        results,
      },
      this.searchBudgetTokens
    );
  }

  private async _searchDirectoryEnhanced(
    dir: string,
    query: string,
    results: SearchFileResult[],
    basePath: string = '',
    options: Required<
      Pick<
        SearchOptions,
        | 'searchContent'
        | 'searchFilenames'
        | 'caseSensitive'
        | 'maxResults'
        | 'includeContext'
        | 'contextLines'
      >
    >
  ): Promise<void> {
    if (results.length >= options.maxResults) return;

    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const queryToMatch = options.caseSensitive ? query : query.toLowerCase();

    for (const entry of entries) {
      if (results.length >= options.maxResults) break;

      const fullPath = path.join(dir, entry.name);
      const relativePath = path.join(basePath, entry.name);

      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await this._searchDirectoryEnhanced(fullPath, query, results, relativePath, options);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const fileResult: SearchFileResult = { path: relativePath, matches: [] };

        if (options.searchFilenames) {
          const filenameToMatch = options.caseSensitive ? entry.name : entry.name.toLowerCase();
          if (filenameToMatch.includes(queryToMatch)) {
            fileResult.filenameMatch = true;
          }
        }

        if (options.searchContent) {
          try {
            const content = await fs.readFile(fullPath, 'utf-8');
            const contentToMatch = options.caseSensitive ? content : content.toLowerCase();

            if (contentToMatch.includes(queryToMatch)) {
              const lines = content.split('\n');

              for (let i = 0; i < lines.length; i++) {
                const lineToMatch = options.caseSensitive ? lines[i] : lines[i].toLowerCase();
                if (lineToMatch.includes(queryToMatch)) {
                  const match: SearchMatch = {
                    line: i + 1,
                    content: lines[i].trim(),
                  };

                  if (options.includeContext && options.contextLines > 0) {
                    const contextStart = Math.max(0, i - options.contextLines);
                    const contextEnd = Math.min(lines.length - 1, i + options.contextLines);
                    match.context = {
                      before: lines.slice(contextStart, i).map((l, idx) => ({
                        line: contextStart + idx + 1,
                        content: l.trim(),
                      })),
                      after: lines.slice(i + 1, contextEnd + 1).map((l, idx) => ({
                        line: i + 2 + idx,
                        content: l.trim(),
                      })),
                    };
                  }

                  fileResult.matches.push(match);
                }
              }
            }
          } catch {
            // Skip files that can't be read
          }
        }

        if (fileResult.filenameMatch || fileResult.matches.length > 0) {
          results.push(fileResult);
        }
      }
    }
  }

  // ============================================
  // Link Operations
  // ============================================

  async getBacklinks(
    notePath: string,
    options: { directory?: string } = {}
  ): Promise<BacklinkResult> {
    const { directory = '' } = options;
    const searchPath = directory ? this._resolve(directory) : this.vaultPath;

    const noteNameWithExt = path.basename(notePath);
    const noteName = noteNameWithExt.replace(/\.md$/, '');

    const backlinks: Array<{
      path: string;
      links: Array<{ link: string; line: number; context: string }>;
    }> = [];
    await this._findBacklinksInDirectory(searchPath, directory, noteName, notePath, backlinks);

    return {
      path: notePath,
      directory: directory || '(entire vault)',
      totalBacklinks: backlinks.reduce((sum, f) => sum + f.links.length, 0),
      backlinks: backlinks.map(b => ({
        path: b.path,
        lines: b.links.map(l => l.line),
      })),
    };
  }

  private async _findBacklinksInDirectory(
    dir: string,
    basePath: string,
    noteName: string,
    originalPath: string,
    backlinks: Array<{
      path: string;
      links: Array<{ link: string; line: number; context: string }>;
    }>
  ): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.join(basePath, entry.name);

      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await this._findBacklinksInDirectory(
          fullPath,
          relativePath,
          noteName,
          originalPath,
          backlinks
        );
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        if (relativePath === originalPath) continue;

        try {
          const content = await fs.readFile(fullPath, 'utf-8');
          const wikiLinkRegex = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
          const fileBacklinks: Array<{ link: string; line: number; context: string }> = [];
          let match;

          while ((match = wikiLinkRegex.exec(content)) !== null) {
            const linkTarget = stripTableEscape(match[1]).trim();
            const linkLower = linkTarget.toLowerCase();
            const noteNameLower = noteName.toLowerCase();

            if (
              linkLower === noteNameLower ||
              linkLower === noteNameLower + '.md' ||
              linkLower === originalPath.toLowerCase() ||
              linkLower === originalPath.toLowerCase().replace(/\.md$/, '')
            ) {
              const beforeMatch = content.slice(0, match.index);
              const lineNumber = (beforeMatch.match(/\n/g) || []).length + 1;
              const lines = content.split('\n');
              const lineContent = lines[lineNumber - 1].trim();

              fileBacklinks.push({
                link: linkTarget,
                line: lineNumber,
                context: lineContent,
              });
            }
          }

          if (fileBacklinks.length > 0) {
            backlinks.push({
              path: relativePath,
              links: fileBacklinks,
            });
          }
        } catch {
          // Skip files that can't be read
        }
      }
    }
  }

  async findBrokenLinks(options: { directory?: string } = {}): Promise<BrokenLinksResult> {
    const { directory = '' } = options;
    const searchPath = directory ? this._resolve(directory) : this.vaultPath;

    const existingNotes = new Set<string>();
    await this._collectNotePaths(this.vaultPath, '', existingNotes);

    const brokenLinks: Array<{
      path: string;
      brokenLinks: Array<{ link: string; line: number }>;
    }> = [];
    await this._findBrokenLinksInDirectory(searchPath, directory, existingNotes, brokenLinks);

    return {
      directory: directory || '(entire vault)',
      totalBrokenLinks: brokenLinks.reduce((sum, f) => sum + f.brokenLinks.length, 0),
      filesWithBrokenLinks: brokenLinks.length,
      results: brokenLinks,
    };
  }

  private async _collectNotePaths(
    dir: string,
    basePath: string,
    existingNotes: Set<string>
  ): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.join(basePath, entry.name);

      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await this._collectNotePaths(fullPath, relativePath, existingNotes);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const withoutExt = relativePath.slice(0, -3);
        const justName = entry.name.slice(0, -3);
        existingNotes.add(relativePath);
        existingNotes.add(withoutExt);
        existingNotes.add(justName);
        existingNotes.add(justName.toLowerCase());
        existingNotes.add(withoutExt.toLowerCase());
      }
    }
  }

  private async _findBrokenLinksInDirectory(
    dir: string,
    basePath: string,
    existingNotes: Set<string>,
    brokenLinks: Array<{ path: string; brokenLinks: Array<{ link: string; line: number }> }>
  ): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.join(basePath, entry.name);

      if (entry.isDirectory()) {
        if (entry.name.startsWith('.')) continue;
        await this._findBrokenLinksInDirectory(fullPath, relativePath, existingNotes, brokenLinks);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        try {
          const content = await fs.readFile(fullPath, 'utf-8');
          const wikiLinkRegex = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
          const fileBrokenLinks: Array<{ link: string; line: number }> = [];
          let match;

          while ((match = wikiLinkRegex.exec(content)) !== null) {
            const linkTarget = stripTableEscape(match[1]).trim();

            if (
              linkTarget.startsWith('http') ||
              linkTarget.startsWith('#') ||
              linkTarget.startsWith('!')
            ) {
              continue;
            }

            const linkLower = linkTarget.toLowerCase();
            const linkWithMd = linkTarget + '.md';
            const linkWithMdLower = linkWithMd.toLowerCase();

            const exists =
              existingNotes.has(linkTarget) ||
              existingNotes.has(linkLower) ||
              existingNotes.has(linkWithMd) ||
              existingNotes.has(linkWithMdLower);

            if (!exists) {
              const beforeMatch = content.slice(0, match.index);
              const lineNumber = (beforeMatch.match(/\n/g) || []).length + 1;

              fileBrokenLinks.push({
                link: linkTarget,
                line: lineNumber,
              });
            }
          }

          if (fileBrokenLinks.length > 0) {
            brokenLinks.push({
              path: relativePath,
              brokenLinks: fileBrokenLinks,
            });
          }
        } catch {
          // Skip files that can't be read
        }
      }
    }
  }

  // ============================================
  // Section Operations
  // ============================================

  /** Append a line to the end of a note (creates it if missing, unless expectedSha is given). */
  async appendToFile(
    notePath: string,
    content: string,
    options: ConditionalWriteOptions = {}
  ): Promise<AppendResult | WriteStop> {
    if (options.expectedSha === undefined && !this.atomicWrites) {
      const fullPath = await this._writePath(notePath);
      await fs.appendFile(fullPath, '\n' + content, 'utf-8');
      return { path: notePath, appended: true };
    }
    const target = await this._readForWrite(notePath, { ...options, allowMissing: true });
    if (VaultManager.isConflict(target)) return target;
    const next = (target.before ?? '') + '\n' + content;
    const committed = await this._commit(notePath, target, next, options);
    if (VaultManager.stopped(committed)) return committed;
    return { path: notePath, appended: true, ...this._shaOut(options, committed) };
  }

  /** Read a note, rewrite one section with `edit`, and commit it (unchanged notes are not written). */
  private async _editSection(
    notePath: string,
    options: ConditionalWriteOptions,
    edit: (content: string) => string
  ): Promise<Committed | WriteStop> {
    const target = await this._readForWrite(notePath, options);
    if (VaultManager.isConflict(target)) return target;
    const updated = edit(target.before!);
    if (updated === target.before) return { sha: sha(updated) };
    return this._commit(notePath, target, updated, options);
  }

  /**
   * Append under a heading. With createHeading, a literal heading (`## Agent log`) that the note
   * does not have yet is added at the end of the note with the content under it.
   */
  async appendToSection(
    notePath: string,
    heading: string,
    content: string,
    options: ConditionalWriteOptions & { createHeading?: boolean } = {}
  ): Promise<SectionResult | WriteStop> {
    const committed = await this._editSection(notePath, options, fileContent => {
      const literal = heading.trim();
      if (
        options.createHeading &&
        !markdownHeadings(fileContent).some(h => h.heading.trim() === literal)
      ) {
        const eol = fileContent.match(/\r?\n/)?.[0] ?? '\n';
        const body = fileContent.replace(/(?:\r?\n[ \t]*)+$/, '');
        const block = content.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, '');
        return `${body}${body ? eol + eol : ''}${literal}${eol}${block.replace(/\r?\n/g, eol)}${eol}`;
      }
      return writeSection(
        fileContent,
        sectionRange(fileContent, heading, notePath, 'write'),
        content,
        'append'
      );
    });
    if (VaultManager.stopped(committed)) return committed;
    return { path: notePath, heading, appended: true, ...this._shaOut(options, committed) };
  }

  async replaceSection(
    notePath: string,
    heading: string,
    newContent: string,
    options: ConditionalWriteOptions = {}
  ): Promise<SectionResult | WriteStop> {
    const committed = await this._editSection(notePath, options, fileContent =>
      writeSection(
        fileContent,
        sectionRange(fileContent, heading, notePath, 'write'),
        newContent,
        'replace'
      )
    );
    if (VaultManager.stopped(committed)) return committed;
    return { path: notePath, heading, replaced: true, ...this._shaOut(options, committed) };
  }

  async insertAtMarker(
    notePath: string,
    marker: string,
    content: string,
    position: 'before' | 'after' = 'after',
    options: ConditionalWriteOptions = {}
  ): Promise<InsertAtMarkerResult | WriteStop> {
    const target = await this._readForWrite(notePath, options);
    if (VaultManager.isConflict(target)) return target;
    const fileContent = target.before!;

    const markerIndex = fileContent.indexOf(marker);
    if (markerIndex === -1) {
      throw new Error(`Marker "${marker}" not found in ${notePath}`);
    }

    let insertPos: number;
    if (position === 'after') {
      insertPos = markerIndex + marker.length;
    } else {
      insertPos = markerIndex;
    }

    const newContent =
      fileContent.slice(0, insertPos) + '\n' + content + '\n' + fileContent.slice(insertPos);

    const committed = await this._commit(notePath, target, newContent, options);
    if (VaultManager.stopped(committed)) return committed;
    return {
      path: notePath,
      marker,
      inserted: true,
      position,
      ...this._shaOut(options, committed),
    };
  }

  async readSection(notePath: string, heading: string): Promise<ReadSectionResult> {
    const fullPath = this._resolve(notePath);
    const fileContent = await fs.readFile(fullPath, 'utf-8');

    const { start, end } = sectionRange(fileContent, heading, notePath);
    return {
      path: notePath,
      heading,
      content: fileContent.slice(start, end).trim(),
      sha: sha(fileContent),
    };
  }

  async listHeadings(notePath: string, level: number | null = null): Promise<ListHeadingsResult> {
    const fullPath = this._resolve(notePath);
    const fileContent = await fs.readFile(fullPath, 'utf-8');

    const headings = markdownHeadings(fileContent)
      .filter(heading => level === null || heading.level === level)
      .map(({ level, text, line }) => ({ level, text, line }));
    return { path: notePath, headings };
  }

  // ============================================
  // Find and Replace
  // ============================================

  async findReplace(
    targetPath: string,
    find: string,
    replace: string,
    options: FindReplaceOptions = {}
  ): Promise<FindReplaceResult> {
    const {
      useRegex = false,
      caseSensitive = true,
      wholeWord = false,
      recursive = false,
      dryRun = false,
      expectedSha,
    } = options;

    const fullPath = this._resolve(targetPath);
    const stats = await fs.stat(fullPath);
    const changes: FindReplaceFileResult[] = [];

    if (stats.isDirectory()) {
      if (expectedSha !== undefined)
        throw new Error('expectedSha applies to a single note, not a directory');
      await this._findReplaceInDirectory(
        fullPath,
        targetPath,
        find,
        replace,
        { useRegex, caseSensitive, wholeWord, recursive, dryRun },
        changes
      );
    } else {
      await this._findReplaceInFile(
        targetPath,
        find,
        replace,
        { useRegex, caseSensitive, wholeWord, dryRun, expectedSha },
        changes
      );
    }

    const filesModified = changes.filter(c => c.replacements > 0).length;
    const totalReplacements = changes.reduce((sum, c) => sum + c.replacements, 0);

    return {
      find,
      replace,
      options: { useRegex, caseSensitive, wholeWord, recursive, dryRun },
      totalFiles: filesModified,
      totalReplacements,
      dryRun,
      results: changes,
    };
  }

  private async _findReplaceInDirectory(
    dirPath: string,
    relativePath: string,
    find: string,
    replace: string,
    options: Required<Omit<FindReplaceOptions, 'recursive' | 'expectedSha' | 'guard'>> & {
      recursive: boolean;
    },
    changes: FindReplaceFileResult[]
  ): Promise<void> {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;

      const fullPath = path.join(dirPath, entry.name);
      const entryRelativePath = path.join(relativePath, entry.name);

      if (entry.isDirectory()) {
        if (options.recursive) {
          await this._findReplaceInDirectory(
            fullPath,
            entryRelativePath,
            find,
            replace,
            options,
            changes
          );
        }
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        await this._findReplaceInFile(entryRelativePath, find, replace, options, changes);
      }
    }
  }

  private async _findReplaceInFile(
    relativePath: string,
    find: string,
    replace: string,
    options: Omit<Required<FindReplaceOptions>, 'recursive' | 'expectedSha' | 'guard'> &
      ConditionalWriteOptions,
    changes: FindReplaceFileResult[]
  ): Promise<void> {
    const target = await this._readForWrite(relativePath, { expectedSha: options.expectedSha });
    if (VaultManager.isConflict(target)) {
      changes.push({
        path: relativePath,
        replacements: 0,
        conflict: target.reason,
        currentSha: target.currentSha,
      });
      return;
    }
    let content = target.before!;
    const originalContent = content;

    let pattern: RegExp;
    if (options.useRegex) {
      const flags = options.caseSensitive ? 'g' : 'gi';
      pattern = new RegExp(find, flags);
    } else {
      let escapedFind = find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

      if (options.wholeWord) {
        escapedFind = `\\b${escapedFind}\\b`;
      }

      const flags = options.caseSensitive ? 'g' : 'gi';
      pattern = new RegExp(escapedFind, flags);
    }

    const matches = content.match(pattern);
    const replacements = matches ? matches.length : 0;

    if (replacements > 0) {
      content = content.replace(pattern, replace);

      if (!options.dryRun) {
        const committed = await this._commit(relativePath, target, content, {
          expectedSha: options.expectedSha,
        });
        if (VaultManager.isConflict(committed)) {
          changes.push({
            path: relativePath,
            replacements: 0,
            conflict: committed.reason,
            currentSha: committed.currentSha,
          });
          return;
        }
      }

      changes.push({
        path: relativePath,
        replacements,
        matches: this._getReplacementPreview(originalContent, content, find, 3),
      });
    }
  }

  private _getReplacementPreview(
    oldContent: string,
    newContent: string,
    find: string,
    maxExamples: number = 3
  ): Array<{ line: number; before: string; after: string }> {
    const lines = oldContent.split('\n');
    const examples: Array<{ line: number; before: string; after: string }> = [];

    for (let i = 0; i < lines.length && examples.length < maxExamples; i++) {
      if (lines[i].toLowerCase().includes(find.toLowerCase())) {
        examples.push({
          line: i + 1,
          before: lines[i].trim(),
          after: newContent.split('\n')[i].trim(),
        });
      }
    }

    return examples;
  }
}
