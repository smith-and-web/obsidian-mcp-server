/**
 * MCP Tool Definitions
 * Schema definitions for all available tools
 */

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  annotations?: ToolAnnotations;
}

/** Optional on every write tool except create-note: the conditional-write guard. */
const expectedSha = {
  type: 'string',
  description:
    'sha256 returned by read-note, read-section, get-frontmatter or get-notes-info. When given, the write only happens if the note is unchanged since that read; otherwise the result is {conflict: true, reason, currentSha} and nothing is written. Re-read and retry on a conflict.',
};

export const toolDefinitions: ToolDefinition[] = [
  // ============================================
  // Note Operations
  // ============================================
  {
    name: 'read-note',
    description:
      'Read the contents of a note. Use frontmatterOnly=true to get just the YAML frontmatter as JSON (saves tokens on large files). If the server has a read limit and the note is over it, the result is an outline (frontmatter plus every heading with its token size) instead of the content: then use read-section for the parts you need, or full=true for the whole note.',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: {
          type: 'string',
          description:
            'The requestId of the search that led to this read, if any. Pass it when reading a note found by semantic-search, similar-notes or search-vault.',
        },
        path: { type: 'string', description: 'Path to the note' },
        frontmatterOnly: {
          type: 'boolean',
          description: 'Return only frontmatter as JSON instead of full content (default: false)',
        },
        full: {
          type: 'boolean',
          description:
            'Return the whole note even if it is over the server read limit (default: false). Prefer read-section for large notes.',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'read-multiple-notes',
    description:
      'Read multiple notes in a single request. Much more efficient than multiple read-note calls. Supports frontmatterOnly option for token-efficient auditing. Notes over the server read limit come back as outlines, as in read-note.',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: {
          type: 'string',
          description:
            'The requestId of the search that led to this read, if any. Pass it when reading a note found by semantic-search, similar-notes or search-vault.',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of note paths to read',
        },
        frontmatterOnly: {
          type: 'boolean',
          description: 'Return only frontmatter as JSON instead of full content (default: false)',
        },
        full: {
          type: 'boolean',
          description:
            'Return the whole note even if it is over the server read limit (default: false). Prefer read-section for large notes.',
        },
      },
      required: ['paths'],
    },
  },
  {
    name: 'create-note',
    description: 'Create a new note',
    inputSchema: {
      type: 'object',
      properties: {
        ifAbsent: {
          type: 'boolean',
          description:
            'Only create the note if it does not exist; an existing note is left alone and the result is {conflict: true, reason: "exists"}. Default false (overwrite).',
        },
        path: { type: 'string', description: 'Path for the new note' },
        content: { type: 'string', description: 'Content of the note' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit-note',
    description: 'Edit an existing note',
    inputSchema: {
      type: 'object',
      properties: {
        expectedSha,
        path: { type: 'string', description: 'Path to the note' },
        content: { type: 'string', description: 'New content' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'delete-note',
    description: 'Delete a note. Requires confirm parameter matching the filename for safety.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the note' },
        confirm: {
          type: 'string',
          description: 'Must match the filename (e.g., "note.md") to confirm deletion',
        },
      },
      required: ['path', 'confirm'],
    },
  },
  {
    name: 'move-note',
    description: 'Move a note to a different location',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Current path' },
        to: { type: 'string', description: 'New path' },
      },
      required: ['from', 'to'],
    },
  },
  {
    name: 'duplicate-note',
    description:
      'Create a copy of an existing note with a new name/path. The original note is preserved.',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Path to the source note to duplicate' },
        destination: { type: 'string', description: 'Path for the new duplicated note' },
      },
      required: ['source', 'destination'],
    },
  },
  {
    name: 'write-note',
    description:
      "Write content to a note with multiple modes: overwrite (replace all), append (add to end), or prepend (add to beginning). Creates the file if it doesn't exist (for overwrite mode).",
    inputSchema: {
      type: 'object',
      properties: {
        expectedSha,
        path: { type: 'string', description: 'Path to the note' },
        content: { type: 'string', description: 'Content to write' },
        mode: {
          type: 'string',
          enum: ['overwrite', 'append', 'prepend'],
          description: "Write mode: 'overwrite' (default), 'append', or 'prepend'",
        },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'get-notes-info',
    description:
      'Get file info (size, dates, frontmatter presence) for one or more notes without reading full content. Efficient for scanning/auditing large vaults.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          oneOf: [
            { type: 'string', description: 'Single note path' },
            { type: 'array', items: { type: 'string' }, description: 'Array of note paths' },
          ],
          description: 'Path(s) to get info for',
        },
      },
      required: ['paths'],
    },
  },

  // ============================================
  // Directory Operations
  // ============================================
  {
    name: 'create-directory',
    description: 'Create a new directory',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path for the new directory' },
      },
      required: ['path'],
    },
  },
  {
    name: 'delete-directory',
    description:
      'Delete a directory. By default only deletes empty directories. Use recursive=true to delete non-empty directories.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the directory to delete' },
        recursive: {
          type: 'boolean',
          description: 'Delete non-empty directories and all contents (default: false)',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'rename-directory',
    description: 'Rename or move a directory and all its contents to a new location',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Current directory path' },
        to: { type: 'string', description: 'New directory path' },
      },
      required: ['from', 'to'],
    },
  },
  {
    name: 'list-vault',
    description: 'List all files in the vault',
    inputSchema: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Optional directory to list' },
      },
    },
  },

  // ============================================
  // Frontmatter Operations
  // ============================================
  {
    name: 'get-frontmatter',
    description:
      'Get the YAML frontmatter from a note as structured JSON. Returns the parsed frontmatter object and the raw YAML string.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the note' },
      },
      required: ['path'],
    },
  },
  {
    name: 'update-frontmatter',
    description:
      "Update specific fields in a note's YAML frontmatter without touching the content. Edits in place: fields you do not change keep their exact text (dates, quoting, list style, comments). Set a field to null to remove it. Refuses to change frontmatter that is not valid YAML.",
    inputSchema: {
      type: 'object',
      properties: {
        expectedSha,
        path: { type: 'string', description: 'Path to the note' },
        updates: {
          type: 'object',
          description: "Object with fields to update (e.g., {status: 'complete', priority: 1})",
        },
        createIfMissing: {
          type: 'boolean',
          description: "Create frontmatter if note doesn't have one (default: true)",
        },
      },
      required: ['path', 'updates'],
    },
  },

  // ============================================
  // Tag Operations
  // ============================================
  {
    name: 'add-tags',
    description:
      "Add tags to a note. By default adds to YAML frontmatter tags array (creates if missing). Use location='inline' for #tag syntax at end of file.",
    inputSchema: {
      type: 'object',
      properties: {
        expectedSha,
        path: { type: 'string', description: 'Path to the note' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tags to add (without # prefix)',
        },
        location: {
          type: 'string',
          enum: ['frontmatter', 'inline'],
          description: "Where to add tags: 'frontmatter' (default) or 'inline'",
        },
      },
      required: ['path', 'tags'],
    },
  },
  {
    name: 'remove-tags',
    description:
      'Remove tags from a note. By default removes from both frontmatter and inline locations.',
    inputSchema: {
      type: 'object',
      properties: {
        expectedSha,
        path: { type: 'string', description: 'Path to the note' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tags to remove (without # prefix)',
        },
        location: {
          type: 'string',
          enum: ['frontmatter', 'inline', 'both'],
          description: "Where to remove from: 'frontmatter', 'inline', or 'both' (default)",
        },
      },
      required: ['path', 'tags'],
    },
  },
  {
    name: 'list-tags',
    description:
      'List all tags in the vault (or directory) with usage counts. Finds both inline #tags and frontmatter tags.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Limit to specific directory (optional)' },
        includeFiles: {
          type: 'boolean',
          description: 'Include list of files for each tag (default: false)',
        },
      },
    },
  },
  {
    name: 'find-notes-by-tag',
    description: 'Find all notes that have a specific tag (inline or in frontmatter).',
    inputSchema: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: 'Tag to search for (without # prefix)' },
        directory: { type: 'string', description: 'Limit search to specific directory (optional)' },
        matchExact: {
          type: 'boolean',
          description: 'Require exact match vs partial match (default: false)',
        },
      },
      required: ['tag'],
    },
  },
  {
    name: 'search-missing-tag',
    description:
      'Find all notes that are MISSING a specific tag. Useful for auditing tag compliance.',
    inputSchema: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: 'Tag that should be present (without # prefix)' },
        directory: { type: 'string', description: 'Limit search to specific directory (optional)' },
      },
      required: ['tag'],
    },
  },
  {
    name: 'audit-tags',
    description:
      'Audit a folder for tag compliance. Returns files that are missing any of the required tags.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Directory to audit' },
        requiredTags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of tags that should be present in each file',
        },
      },
      required: ['directory', 'requiredTags'],
    },
  },

  // ============================================
  // Search Operations
  // ============================================
  {
    name: 'search-vault',
    description:
      'Search notes in the vault with structured results including line numbers and context. For a known note title, use searchContent: false and searchFilenames: true, optionally with directory. Check filesMatched or the returned paths for filename hits; totalMatches counts content matches. If the server has an output budget, long results are trimmed and marked truncated: narrow with directory or a more specific query.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        directory: { type: 'string', description: 'Limit search to specific directory (optional)' },
        searchContent: {
          type: 'boolean',
          description:
            'Search within file content (default: true). Set false for a filename-only lookup.',
        },
        searchFilenames: { type: 'boolean', description: 'Search in filenames (default: true)' },
        caseSensitive: { type: 'boolean', description: 'Case-sensitive search (default: false)' },
        maxResults: {
          type: 'number',
          description: 'Maximum number of files to return (default: 100)',
        },
        includeContext: {
          type: 'boolean',
          description: 'Include surrounding lines for context (default: true)',
        },
        contextLines: {
          type: 'number',
          description: 'Number of context lines before/after match (default: 2)',
        },
      },
      required: ['query'],
    },
  },

  // ============================================
  // Link Operations
  // ============================================
  {
    name: 'get-backlinks',
    description:
      'Find all notes that link TO a specific note (reverse link lookup). Useful for understanding note relationships.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the note to find backlinks for' },
        directory: { type: 'string', description: 'Limit search to specific directory (optional)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'find-broken-links',
    description:
      "Find wiki-links [[like this]] that don't resolve to any existing note in the vault.",
    inputSchema: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Limit search to specific directory (optional)' },
      },
    },
  },

  // ============================================
  // Section Operations
  // ============================================
  {
    name: 'append-to-file',
    description:
      'Append content to the end of a file without reading it first (efficient for large files)',
    inputSchema: {
      type: 'object',
      properties: {
        expectedSha,
        path: { type: 'string', description: 'Path to the note' },
        content: { type: 'string', description: 'Content to append' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'append-to-section',
    description:
      'Append content to the end of a specific markdown section. Consecutive list items stay together, and a subsequent heading is separated by a blank line.',
    inputSchema: {
      type: 'object',
      properties: {
        expectedSha,
        path: { type: 'string', description: 'Path to the note' },
        heading: {
          type: 'string',
          description:
            "A unique Markdown heading (e.g., '### Thinking Style') or unique bare heading text",
        },
        content: { type: 'string', description: 'Content to append to the section' },
      },
      required: ['path', 'heading', 'content'],
    },
  },
  {
    name: 'replace-section',
    description: 'Replace all content under a specific markdown heading',
    inputSchema: {
      type: 'object',
      properties: {
        expectedSha,
        path: { type: 'string', description: 'Path to the note' },
        heading: {
          type: 'string',
          description:
            "A unique Markdown heading (e.g., '### Thinking Style') or unique bare heading text",
        },
        content: { type: 'string', description: 'New content for the section' },
      },
      required: ['path', 'heading', 'content'],
    },
  },
  {
    name: 'insert-at-marker',
    description: 'Insert content before or after a specific text marker',
    inputSchema: {
      type: 'object',
      properties: {
        expectedSha,
        path: { type: 'string', description: 'Path to the note' },
        marker: { type: 'string', description: 'Text marker to find' },
        content: { type: 'string', description: 'Content to insert' },
        position: {
          type: 'string',
          enum: ['before', 'after'],
          description: 'Insert before or after the marker (default: after)',
        },
      },
      required: ['path', 'marker', 'content'],
    },
  },
  {
    name: 'read-section',
    description:
      'Read only the content under a specific markdown heading (efficient for large files)',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: {
          type: 'string',
          description:
            'The requestId of the search that led to this read, if any. Pass it when reading a note found by semantic-search, similar-notes or search-vault.',
        },
        path: { type: 'string', description: 'Path to the note' },
        heading: {
          type: 'string',
          description:
            "Full Markdown heading (e.g., '### Thinking Style') or unique heading text (e.g., 'Thinking Style').",
        },
      },
      required: ['path', 'heading'],
    },
  },
  {
    name: 'list-headings',
    description: 'List all markdown headings in a note, optionally filtered by level',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the note' },
        level: {
          type: 'number',
          description: 'Optional: Filter by heading level (1-6)',
          minimum: 1,
          maximum: 6,
        },
      },
      required: ['path'],
    },
  },

  // ============================================
  // Find and Replace
  // ============================================
  {
    name: 'find-replace',
    description:
      'Find and replace text across one or multiple files. Supports regex, whole word matching, and dry-run mode. Extremely efficient for bulk replacements.',
    inputSchema: {
      type: 'object',
      properties: {
        expectedSha,
        path: { type: 'string', description: 'Path to file or directory' },
        find: { type: 'string', description: 'Text or regex pattern to find' },
        replace: { type: 'string', description: 'Replacement text' },
        useRegex: { type: 'boolean', description: 'Treat find as regex pattern (default: false)' },
        caseSensitive: { type: 'boolean', description: 'Case sensitive matching (default: true)' },
        wholeWord: { type: 'boolean', description: 'Match whole words only (default: false)' },
        recursive: {
          type: 'boolean',
          description: 'Search subdirectories if path is a directory (default: false)',
        },
        dryRun: {
          type: 'boolean',
          description: 'Preview changes without modifying files (default: false)',
        },
      },
      required: ['path', 'find', 'replace'],
    },
  },
];

// ============================================
// Semantic Search (optional; registered only when DATABASE_URL is set)
// ============================================
export const semanticToolDefinitions: ToolDefinition[] = [
  {
    name: 'semantic-search',
    description:
      'Search the vault by meaning. Hybrid vector + full-text retrieval over heading-aware chunks, fused with reciprocal rank fusion. Returns the best-matching chunks with their note path, heading path and a snippet. Use this before search-vault when you do not know the exact words; use search-vault for exact strings. Requires the pgvector index.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural-language query' },
        k: { type: 'number', description: 'Number of chunks to return (default: 8, max: 50)' },
        mode: {
          type: 'string',
          enum: ['hybrid', 'vector', 'text'],
          description: 'hybrid (default), vector only, or full-text only',
        },
        directory: { type: 'string', description: 'Limit to notes under this vault directory' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only notes carrying at least one of these frontmatter tags',
        },
        type: { type: 'string', description: "Only notes whose frontmatter 'type' equals this" },
        status: {
          type: 'string',
          description: "Only notes whose frontmatter 'status' equals this",
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'similar-notes',
    description:
      'Find notes most similar to a given note, by comparing whole-note embeddings. Useful for "what else do I have about this" and for spotting duplicates. Requires the pgvector index.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Vault-relative path of the note' },
        k: { type: 'number', description: 'Number of notes to return (default: 8, max: 50)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'index-status',
    description:
      'Report the state of the semantic index: embedding model, document and chunk counts, the last indexer run and how long ago it finished, and any notes whose frontmatter is not valid YAML (they are indexed without it). Check this when search results look stale.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'reindex-note',
    description:
      'Re-index one note now, bypassing the change detection. Use after a bulk edit, or to confirm the pipeline works end to end. Requires the pgvector index.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Vault-relative path of the note' },
      },
      required: ['path'],
    },
  },
];

/**
 * Tool list for a server instance: the core tools, plus the semantic tools
 * when a search service is configured.
 */
export function getToolDefinitions({
  semantic,
  learn = false,
  ledger = false,
}: {
  semantic: boolean;
  learn?: boolean;
  /** The change ledger is available (DATABASE_URL): offer list-changes and undo-change. */
  ledger?: boolean;
}): ToolDefinition[] {
  const ledgerTools = ledger ? ledgerToolDefinitions : [];
  if (!semantic) return ledgerTools.length ? [...toolDefinitions, ...ledgerTools] : toolDefinitions;
  return [
    ...toolDefinitions,
    ...semanticToolDefinitions,
    ...(learn ? [feedbackToolDefinition] : []),
    ...maintenanceToolDefinitions,
    ...ledgerTools,
  ];
}

const ledgerToolDefinitions: ToolDefinition[] = [
  {
    name: 'list-changes',
    description:
      'List journalled vault changes (agent writes and maintenance auto-apply) since a time, newest first: id, time, class, path, actor, block id and whether it was reverted. Use it for a digest of what agents changed; undo one with undo-change.',
    inputSchema: {
      type: 'object',
      properties: {
        since: {
          type: 'string',
          description: 'ISO 8601 time; changes after it are listed (default: 24 hours ago)',
        },
        actor: { type: 'string', description: 'Only changes by this key name' },
        class: { type: 'string', description: 'Only changes of this class, e.g. agent-log' },
        limit: { type: 'number', description: 'Maximum rows (default: 100, max: 500)' },
      },
    },
  },
  {
    name: 'undo-change',
    description:
      "Undo one journalled change by id. If the note is unchanged since, it is restored exactly. If it was edited since, an agent change is undone only by removing the agent's own block (when that block is still byte-identical); otherwise the undo is refused and nothing is written. An agent-created note is moved to _agent_trash, never deleted. Use dry: true to see what would happen.",
    inputSchema: {
      type: 'object',
      properties: {
        changeId: { type: 'number', description: 'Change id from list-changes or a write result' },
        dry: { type: 'boolean', description: 'Report what would happen without writing' },
      },
      required: ['changeId'],
    },
  },
];

/** MCP tool annotations: a hint for clients that honour them, never a security boundary. */
const READ_ONLY = new Set([
  'read-note',
  'read-multiple-notes',
  'get-notes-info',
  'list-vault',
  'get-frontmatter',
  'list-tags',
  'find-notes-by-tag',
  'search-missing-tag',
  'audit-tags',
  'search-vault',
  'get-backlinks',
  'find-broken-links',
  'read-section',
  'list-headings',
  'semantic-search',
  'similar-notes',
  'index-status',
  'recommend-notes',
  'list-changes',
]);
/** Writes that can lose existing content (overwrite, delete, move, rewrite, undo). */
const DESTRUCTIVE = new Set([
  'create-note',
  'edit-note',
  'write-note',
  'delete-note',
  'move-note',
  'delete-directory',
  'rename-directory',
  'update-frontmatter',
  'remove-tags',
  'replace-section',
  'find-replace',
  'undo-change',
]);
/** Calling these twice with the same arguments leaves the vault as calling once does. */
const IDEMPOTENT = new Set([
  'edit-note',
  'delete-note',
  'create-directory',
  'update-frontmatter',
  'add-tags',
  'remove-tags',
  'replace-section',
  'reindex-note',
  'maintenance-decision',
]);

function annotate(defs: ToolDefinition[]): void {
  for (const d of defs) {
    const readOnly = READ_ONLY.has(d.name);
    d.annotations = readOnly
      ? { readOnlyHint: true, openWorldHint: false }
      : {
          readOnlyHint: false,
          destructiveHint: DESTRUCTIVE.has(d.name),
          idempotentHint: IDEMPOTENT.has(d.name),
          openWorldHint: false,
        };
  }
}

const feedbackToolDefinition: ToolDefinition = {
  name: 'search-feedback',
  description:
    'Record how useful a search was. Call once after answering from semantic-search, similar-notes or search-vault results: pass the requestId, a rating (positive, negative, or neutral), and the paths you relied on. Use source "user" only when the user said the answer was right or wrong, with expectedPaths for the notes that should have been found.',
  inputSchema: {
    type: 'object',
    properties: {
      requestId: { type: 'string', description: 'requestId returned by the search' },
      rating: { type: 'string', enum: ['positive', 'negative', 'neutral'] },
      usedPaths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Vault paths the answer relied on',
      },
      expectedPaths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Paths that should have been found but were not',
      },
      note: { type: 'string', description: 'Optional short reason' },
      source: { type: 'string', enum: ['agent', 'user'], description: 'Default agent' },
    },
    required: ['requestId', 'rating'],
  },
};

const maintenanceToolDefinitions: ToolDefinition[] = [
  {
    name: 'recommend-notes',
    description:
      'Find notes like a set of example notes and unlike another set. Pass vault paths of notes that are good examples (positive) and optionally ones to steer away from (negative). Use it to decide where a new note or clipping belongs (positives: candidate hub notes) or to explore ("more like these, not like those").',
    inputSchema: {
      type: 'object',
      properties: {
        positive: {
          type: 'array',
          items: { type: 'string' },
          description: '1 to 10 vault paths to move towards',
        },
        negative: {
          type: 'array',
          items: { type: 'string' },
          description: 'Up to 10 vault paths to move away from',
        },
        k: { type: 'number', description: 'Number of notes to return (default: 10, max: 50)' },
        strategy: {
          type: 'string',
          enum: ['best_score', 'average_vector'],
          description: 'Default best_score',
        },
        type: { type: 'string', description: 'Only notes whose frontmatter type equals this' },
        directory: { type: 'string', description: 'Limit to notes under this vault directory' },
      },
      required: ['positive'],
    },
  },
  {
    name: 'maintenance-decision',
    description:
      "Record the user's decision on a brain maintenance finding (the f<id> items in the weekly maintenance report). Call it only when the user has said to accept or reject that finding. Accepting changes no note.",
    inputSchema: {
      type: 'object',
      properties: {
        finding: { type: 'string', description: 'Finding id, e.g. "f17" or "17"' },
        decision: { type: 'string', enum: ['accept', 'reject'] },
        note: { type: 'string', description: 'Optional short reason' },
      },
      required: ['finding', 'decision'],
    },
  },
];

annotate(toolDefinitions);
annotate(semanticToolDefinitions);
annotate([feedbackToolDefinition]);
annotate(maintenanceToolDefinitions);
annotate(ledgerToolDefinitions);
