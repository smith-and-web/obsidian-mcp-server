/**
 * Type definitions for Obsidian MCP Server
 */

// Frontmatter types
export interface Frontmatter {
  [key: string]: unknown;
}

export interface ParsedFrontmatter {
  frontmatter: Frontmatter | null;
  body: string;
  raw: string | null;
  /** Set when the note opens with a `---` block that is not valid YAML (first line of the parser error). */
  error?: string;
}

// Note operations
export interface ReadNoteOptions {
  frontmatterOnly?: boolean;
  /** Return the whole note even when it is over the read outline limit. */
  full?: boolean;
}

export interface ReadNoteResult {
  path: string;
  content?: string;
  hasFrontmatter?: boolean;
  frontmatter?: Frontmatter | null;
  raw?: string | null;
  /** Set when the note was over the read outline limit and only its outline is returned. */
  outline?: boolean;
  tokens?: number;
  sections?: Array<{ heading: string; line: number; tokens: number }>;
  hint?: string;
  /** sha256 of the note's full content; pass it back as expectedSha on a write. */
  sha?: string;
}

export interface ReadMultipleNotesResult {
  totalRequested: number;
  successful: number;
  failed: number;
  results: ReadNoteResult[];
  errors?: Array<{ path: string; error: string }>;
}

/** Conditional write: only commit if the note's current sha256 equals this. */
export interface ConditionalWriteOptions {
  expectedSha?: string;
  /** Server-side policy for a scoped key's write (never set from tool arguments). */
  guard?: WriteGuard;
}

/**
 * Policy and journal for a scoped agent write. `vet` sees the exact bytes before and after
 * and returns a reason to refuse (nothing is written). `journal` wraps the commit: it runs the
 * write and records it, and returns the change id, or null when the write did not happen. If
 * it throws after the write landed, the write is rolled back.
 */
export interface WriteGuard {
  vet(before: string | null, next: string): Promise<string | null>;
  journal(
    before: string | null,
    next: string,
    commit: () => Promise<boolean>
  ): Promise<number | null>;
}

/** Returned when a scoped key's write breaks its policy. Nothing was written. */
export interface WriteRefused {
  path: string;
  refused: true;
  reason: string;
}

/** A write that did not happen: a conflict, or a scoped key's policy refusal. */
export type WriteStop = WriteConflict | WriteRefused;

/**
 * Returned instead of a write result when nothing was written: the note no longer matches
 * expectedSha, it changed between the read and the rename, it is missing, or (create with
 * ifAbsent) it already exists. currentSha is null when the note does not exist.
 */
export interface WriteConflict {
  path: string;
  conflict: true;
  reason: 'sha-mismatch' | 'raced' | 'missing' | 'exists';
  currentSha: string | null;
}

export interface CreateNoteOptions {
  /** Fail with a conflict instead of overwriting an existing note. */
  ifAbsent?: boolean;
}

export interface WriteNoteOptions extends ConditionalWriteOptions {
  mode?: 'overwrite' | 'append' | 'prepend';
}

export interface WriteNoteResult {
  path: string;
  mode: string;
  written: boolean;
  sha?: string;
}

export interface DeleteNoteOptions {
  confirm?: string;
}

export interface DeleteNoteResult {
  path: string;
  deleted: boolean;
  error?: string;
}

export interface MoveNoteResult {
  from: string;
  to: string;
  moved: boolean;
}

export interface DuplicateNoteResult {
  source: string;
  destination: string;
  duplicated: boolean;
}

// File info
export interface NoteInfo {
  path: string;
  name: string;
  extension: string;
  size: number;
  modified: string;
  created: string;
  hasFrontmatter: boolean;
  sha?: string;
}

export interface GetNotesInfoResult {
  totalRequested: number;
  successful: number;
  failed: number;
  results: NoteInfo[];
  errors?: Array<{ path: string; error: string }>;
}

// Directory operations
export interface DirectoryResult {
  path: string;
  created?: boolean;
  deleted?: boolean;
  renamed?: boolean;
}

export interface DeleteDirectoryOptions {
  recursive?: boolean;
}

export interface ListVaultResult {
  directory: string;
  files: string[];
  directories: string[];
}

// Frontmatter operations
export interface GetFrontmatterResult {
  path: string;
  hasFrontmatter: boolean;
  frontmatter: Frontmatter | null;
  raw: string | null;
  sha?: string;
}

export interface UpdateFrontmatterOptions extends ConditionalWriteOptions {
  createIfMissing?: boolean;
}

export interface UpdateFrontmatterResult {
  path: string;
  updated: boolean;
  frontmatter: Frontmatter;
  sha?: string;
}

// Tag operations
export interface AddTagsOptions extends ConditionalWriteOptions {
  location?: 'frontmatter' | 'inline';
}

export interface RemoveTagsOptions extends ConditionalWriteOptions {
  location?: 'frontmatter' | 'inline' | 'both';
}

export interface TagResult {
  path: string;
  tags: string[];
  added?: string[];
  removed?: string[];
  location?: string;
  sha?: string;
}

export interface ListTagsOptions {
  directory?: string;
  includeFiles?: boolean;
}

export interface TagInfo {
  tag: string;
  count: number;
  files?: string[];
}

export interface ListTagsResult {
  directory: string;
  totalTags: number;
  totalUsages: number;
  tags: TagInfo[];
}

export interface FindNotesByTagOptions {
  directory?: string;
  matchExact?: boolean;
}

export interface FindNotesByTagResult {
  tag: string;
  directory: string;
  matchExact: boolean;
  totalFiles: number;
  files: string[];
}

export interface SearchMissingTagResult {
  tag: string;
  directory: string;
  totalFiles: number;
  files: string[];
}

export interface AuditTagsResult {
  directory: string;
  requiredTags: string[];
  totalFiles: number;
  compliant: number;
  nonCompliant: number;
  results: Array<{
    path: string;
    missingTags: string[];
  }>;
}

// Search operations
export interface SearchOptions {
  directory?: string;
  searchContent?: boolean;
  searchFilenames?: boolean;
  caseSensitive?: boolean;
  maxResults?: number;
  includeContext?: boolean;
  contextLines?: number;
}

export interface SearchMatch {
  line: number;
  content: string;
  context?: {
    before: Array<{ line: number; content: string }>;
    after: Array<{ line: number; content: string }>;
  };
}

export interface SearchFileResult {
  path: string;
  matches: SearchMatch[];
  filenameMatch?: boolean;
}

export interface SearchResult {
  query: string;
  options: SearchOptions;
  totalMatches: number;
  filesMatched: number;
  results: SearchFileResult[];
}

// Link operations
export interface BacklinkResult {
  path: string;
  directory: string;
  totalBacklinks: number;
  backlinks: Array<{
    path: string;
    lines: number[];
  }>;
}

export interface BrokenLink {
  link: string;
  line: number;
}

export interface BrokenLinksResult {
  directory: string;
  totalBrokenLinks: number;
  filesWithBrokenLinks: number;
  results: Array<{
    path: string;
    brokenLinks: BrokenLink[];
  }>;
}

// Section operations
export interface AppendResult {
  path: string;
  appended: boolean;
  sha?: string;
}

export interface SectionResult {
  path: string;
  heading: string;
  replaced?: boolean;
  appended?: boolean;
  sha?: string;
}

export interface InsertAtMarkerResult {
  path: string;
  marker: string;
  position: string;
  inserted: boolean;
  sha?: string;
}

export interface ReadSectionResult {
  path: string;
  heading: string;
  content: string;
  /** sha256 of the whole note, not the section: pass it back as expectedSha on a write. */
  sha?: string;
}

export interface HeadingInfo {
  level: number;
  text: string;
  line: number;
}

export interface ListHeadingsResult {
  path: string;
  headings: HeadingInfo[];
}

// Find and replace
export interface FindReplaceOptions extends ConditionalWriteOptions {
  useRegex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  recursive?: boolean;
  dryRun?: boolean;
}

export interface FindReplaceFileResult {
  path: string;
  replacements: number;
  sha?: string;
  conflict?: WriteConflict['reason'];
  currentSha?: string | null;
  matches?: Array<{
    line: number;
    before: string;
    after: string;
  }>;
}

export interface FindReplaceResult {
  find: string;
  replace: string;
  options: FindReplaceOptions;
  totalFiles: number;
  totalReplacements: number;
  dryRun: boolean;
  results: FindReplaceFileResult[];
}

// VaultManager options
export interface VaultManagerOptions {
  compactResponses?: boolean;
  /** read-note returns an outline above this many tokens unless full: true (0 = off). */
  readOutlineTokens?: number;
  /** search-vault output is trimmed to about this many tokens (0 = off). */
  searchBudgetTokens?: number;
  /**
   * Send every write through the conditional commit path (stage, re-check, rename) even when
   * the caller passes no expectedSha (ATOMIC_WRITES). Writes with expectedSha always use it.
   */
  atomicWrites?: boolean;
}

// Compact key mapping
export interface CompactKeyMap {
  [key: string]: string;
}
