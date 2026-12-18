import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { createHash } from 'node:crypto';
import { VaultManager } from '../src/vault/VaultManager.js';
import { parseScopedKeys, matchScopedKey, FULL, principalOf } from '../src/agent/keys.js';
import { permits, filterResult, scopeDefinitions, allowedTools } from '../src/agent/scope.js';
import { callTool } from '../src/agent/tools.js';
import { blockIdOf, killSwitch, readAgentConfig } from '../src/agent/writes.js';
import { authMiddleware, fullScopeOnly } from '../src/server/middleware.js';
import { createMCPServer } from '../src/server/mcp.js';
import { getToolDefinitions } from '../src/tools/definitions.js';
import { removeBlock } from '../src/maintain/undo.js';

const sha = text => createHash('sha256').update(text).digest('hex');
const READ_KEY = 'read-secret-value';
const AGENT_KEY = 'agent-secret-value';
const KEYS = parseScopedKeys(
  JSON.stringify([
    {
      name: 'recall',
      sha256: sha(READ_KEY),
      scope: 'read',
      allow: ['Projects/', 'Reference/'],
      deny: ['Reference/Private/'],
      learn: false,
    },
    {
      name: 'argus',
      sha256: sha(AGENT_KEY),
      scope: 'agent',
      allow: ['Projects/', 'Reference/', 'Inbox/', 'Journal/', 'Decisions/'],
      deny: ['Projects/Secret/'],
      changeClasses: ['agent-log', 'agent-ref', 'agent-inbox', 'agent-status'],
      createPrefixes: ['Inbox/', 'Reference/'],
      appendHeading: '## Agent log',
      frontmatterKeys: ['status'],
    },
  ])
);
const [RECALL, ARGUS] = KEYS;
const READ = principalOf(RECALL);
const AGENT = principalOf(ARGUS);

describe('scoped keys file', () => {
  const base = { name: 'k', sha256: 'a'.repeat(64), scope: 'read', allow: [''] };
  const parse = entries => () => parseScopedKeys(JSON.stringify(entries));
  it('accepts a valid file and defaults learn to true', () => {
    expect(parseScopedKeys(JSON.stringify([base]))[0]).toMatchObject({ learn: true, deny: [] });
    expect(RECALL.learn).toBe(false);
  });
  it.each([
    ['not a list', '{}', /JSON list/],
    ['an unknown field', [{ ...base, allowed: [''] }], /unknown field "allowed"/],
    ['a bad hash', [{ ...base, sha256: 'abc' }], /sha256/],
    ['the reserved name full', [{ ...base, name: 'full' }], /name/],
    ['a duplicate name', [base, { ...base, sha256: 'b'.repeat(64) }], /twice/],
    ['a reused hash', [base, { ...base, name: 'j' }], /used by another/],
    ['an empty allow list', [{ ...base, allow: [] }], /allow/],
    ['a traversal prefix', [{ ...base, allow: ['../x/'] }], /vault-relative/],
    ['write settings on a read key', [{ ...base, changeClasses: ['agent-log'] }], /scope "agent"/],
    ['an agent key with no classes', [{ ...base, scope: 'agent' }], /changeClasses/],
    [
      'an unknown change class',
      [{ ...base, scope: 'agent', changeClasses: ['link-related'] }],
      /not one of/,
    ],
    [
      'a heading that is not literal',
      [{ ...base, scope: 'agent', changeClasses: ['agent-log'], appendHeading: 'Agent log' }],
      /literal heading/,
    ],
  ])('rejects %s', (_, entries, message) => {
    expect(typeof entries === 'string' ? () => parseScopedKeys(entries) : parse(entries)).toThrow(
      message
    );
  });
  it('matches a token by its hash, and nothing else', () => {
    expect(matchScopedKey(READ_KEY, KEYS)?.name).toBe('recall');
    expect(matchScopedKey(AGENT_KEY, KEYS)?.name).toBe('argus');
    expect(matchScopedKey('nope', KEYS)).toBeNull();
    expect(matchScopedKey(sha(READ_KEY), KEYS)).toBeNull();
  });
});

describe('auth middleware with scoped keys', () => {
  const run = (options, authorization) => {
    const req = { headers: authorization ? { authorization } : {} };
    const res = { locals: {}, status: vi.fn(() => res), json: vi.fn() };
    const next = vi.fn();
    authMiddleware(options)(req, res, next);
    return { res, next };
  };
  it('resolves the main key, each scoped key, and refuses an unknown key', () => {
    const options = { apiKey: 'main', scopedKeys: KEYS };
    expect(run(options, 'Bearer main').res.locals.principal).toEqual(FULL);
    expect(run(options, `Bearer ${READ_KEY}`).res.locals.principal.scope).toBe('read');
    expect(run(options, `Bearer ${AGENT_KEY}`).res.locals.principal.name).toBe('argus');
    const unknown = run(options, 'Bearer other');
    expect(unknown.next).not.toHaveBeenCalled();
    expect(unknown.res.status).toHaveBeenCalledWith(401);
  });
  it('gives a scoped key its scope even when no API_KEY is set', () => {
    expect(run({ scopedKeys: KEYS }, `Bearer ${READ_KEY}`).res.locals.principal.name).toBe(
      'recall'
    );
    expect(run({ scopedKeys: KEYS }).res.locals.principal).toEqual(FULL);
  });
});

describe('vault-wide HTTP endpoints', () => {
  it('refuse scoped keys and allow the main key', () => {
    const check = principal => {
      const res = { locals: { principal }, status: vi.fn(() => res), json: vi.fn() };
      const next = vi.fn();
      fullScopeOnly()({}, res, next);
      return { status: res.status.mock.calls[0]?.[0], next: next.mock.calls.length };
    };
    expect(check(FULL)).toEqual({ status: undefined, next: 1 });
    expect(check(READ)).toEqual({ status: 403, next: 0 });
    expect(check(AGENT)).toEqual({ status: 403, next: 0 });
    expect(check(undefined)).toEqual({ status: undefined, next: 1 });
  });
});

describe('tool lists by scope', () => {
  const defs = getToolDefinitions({ semantic: true, learn: true, ledger: true });
  const names = p => scopeDefinitions(defs, p).map(d => d.name);
  it('full keys see every tool', () => {
    expect(names(FULL)).toEqual(defs.map(d => d.name));
  });
  it('read keys see read tools only (no feedback unless listed)', () => {
    const list = names(READ);
    expect(list).toContain('semantic-search');
    for (const t of ['create-note', 'append-to-section', 'delete-note', 'undo-change'])
      expect(list).not.toContain(t);
    expect(list).not.toContain('search-feedback');
    const withFeedback = principalOf({ ...RECALL, tools: ['read-note', 'search-feedback'] });
    expect(names(withFeedback)).toEqual(['read-note', 'search-feedback']);
  });
  it('agent keys see the write set with changeClass and expectedSha required', () => {
    const scoped = scopeDefinitions(defs, AGENT);
    const list = scoped.map(d => d.name);
    for (const t of ['create-note', 'append-to-section', 'update-frontmatter', 'undo-change'])
      expect(list).toContain(t);
    for (const t of [
      'delete-note',
      'move-note',
      'edit-note',
      'write-note',
      'find-replace',
      'duplicate-note',
      'delete-directory',
      'rename-directory',
      'maintenance-decision',
      'reindex-note',
    ])
      expect(list).not.toContain(t);
    const append = scoped.find(d => d.name === 'append-to-section');
    expect(append.inputSchema.required).toEqual(
      expect.arrayContaining(['changeClass', 'expectedSha'])
    );
    expect(append.inputSchema.properties.changeClass.enum).toEqual(ARGUS.changeClasses);
    expect(scoped.find(d => d.name === 'create-note').inputSchema.properties.ifAbsent).toBe(
      undefined
    );
  });
  it('every tool carries annotations, and read tools are marked read-only', () => {
    for (const d of defs) expect(d.annotations, d.name).toBeDefined();
    expect(defs.find(d => d.name === 'read-note').annotations.readOnlyHint).toBe(true);
    expect(defs.find(d => d.name === 'delete-note').annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(defs.find(d => d.name === 'append-to-section').annotations.destructiveHint).toBe(false);
  });
  it('offers nothing the server does not', () => {
    expect([...allowedTools(AGENT, ['read-note'])]).toEqual(['read-note']);
  });
});

describe('read scope paths and results', () => {
  it('permits allowed prefixes only, outside deny, hidden folders and the agent trash', () => {
    expect(permits(RECALL, 'Projects/A.md')).toBe(true);
    expect(permits(RECALL, '/Projects/A.md')).toBe(true);
    expect(permits(RECALL, 'Journal/2026-12-17.md')).toBe(false);
    expect(permits(RECALL, 'Reference/Private/x.md')).toBe(false);
    expect(permits(RECALL, 'Projects/../Journal/x.md')).toBe(false);
    expect(permits(RECALL, 'Projects/.obsidian/x.md')).toBe(false);
    expect(permits({ ...RECALL, allow: [''] }, '_agent_trash/2026-12-17/x.md')).toBe(false);
  });
  it('drops hidden notes from results and recounts totals', () => {
    const searchVault = {
      totalMatches: 3,
      filesMatched: 2,
      results: [
        { path: 'Projects/A.md', matches: [{ line: 1 }] },
        { path: 'Journal/x.md', matches: [{ line: 1 }, { line: 2 }] },
      ],
    };
    expect(filterResult(RECALL, searchVault)).toMatchObject({
      totalMatches: 1,
      filesMatched: 1,
      results: [{ path: 'Projects/A.md' }],
    });
    expect(
      filterResult(RECALL, {
        directory: '',
        files: ['Projects/A.md', 'Journal/x.md', 'Reference/img.png'],
        directories: ['Projects', 'Journal', 'Reference', 'Reference/Private'],
      })
    ).toEqual({
      directory: '',
      files: ['Projects/A.md', 'Reference/img.png'],
      directories: ['Projects', 'Reference'],
    });
    expect(
      filterResult(RECALL, {
        totalTags: 2,
        totalUsages: 5,
        tags: [
          { tag: 'a', count: 3, files: ['Projects/A.md', 'Journal/x.md', 'Journal/y.md'] },
          { tag: 'b', count: 2, files: ['Journal/x.md'] },
        ],
      })
    ).toEqual({
      totalTags: 1,
      totalUsages: 1,
      tags: [{ tag: 'a', count: 1, files: ['Projects/A.md'] }],
    });
  });
});

describe('scoped tool calls', () => {
  let root, vault, patternsFile, flagFile, rows, ledgerOver;
  const later = new Date(Date.now() + 3600000);
  const old = new Date(Date.now() - 86400000);
  const offered = getToolDefinitions({ semantic: true, learn: false, ledger: true }).map(
    d => d.name
  );
  const fakeLedger = () => ({
    docs: async paths =>
      new Map(
        paths.map(p => [
          p,
          {
            path: p,
            title: p,
            type: p.startsWith('Decisions/') ? 'decision' : 'reference',
            tags: [],
            sha: '',
            frontmatterError: false,
          },
        ])
      ),
    agentChangesSince: async () => 0,
    recordAgentChange: async (input, commit) => {
      const written = await commit();
      if (!written) return null;
      rows.push({ ...input, ...written });
      return rows.length;
    },
    ...ledgerOver,
  });
  const config = over => ({
    ...readAgentConfig({
      AGENT_WRITES: 'true',
      AGENT_WRITES_FLAG_FILE: flagFile,
      MAINTAIN_GUARD_PATTERNS_FILE: patternsFile,
    }),
    ...over,
  });
  const runtime = (over = {}, search = null) => ({
    vault,
    search,
    learn: null,
    offered,
    agent: { vault, vaultPath: root, ledger: fakeLedger(), config: config(over), now: () => later },
  });
  const call = (name, args, principal = AGENT, rt = runtime()) =>
    callTool(name, args, principal, { sessionId: null, clientName: 't' }, rt);
  const put = async (rel, text, mtime = old) => {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), text);
    await fs.utimes(path.join(root, rel), mtime, mtime);
  };
  const text = rel => fs.readFile(path.join(root, rel), 'utf8');
  const NOTE = 'Projects/Tony.md';
  const BODY = '---\ntitle: "Tony"\nstatus: active\n---\n# Tony\n\n## Notes\n- one\n';
  const append = async (over = {}) =>
    call('append-to-section', {
      path: NOTE,
      heading: '## Agent log',
      content: '- 2026-12-18 Recall is live [agent:argus] ^a1b2',
      changeClass: 'agent-log',
      expectedSha: sha(await text(over.path ?? NOTE)),
      ...over,
    });

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-scope-'));
    vault = new VaultManager(root);
    patternsFile = path.join(root, '..', `${path.basename(root)}-guard.txt`);
    await fs.writeFile(patternsFile, 'zzprivateterm\n');
    flagFile = path.join(root, '..', `${path.basename(root)}-flags`, 'AGENT_WRITES_DISABLED');
    rows = [];
    ledgerOver = {};
    await put(NOTE, BODY);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(patternsFile, { force: true });
    await fs.rm(path.dirname(flagFile), { recursive: true, force: true });
  });

  it('refuses a tool outside the key (an agent calling delete-note)', async () => {
    await expect(call('delete-note', { path: NOTE, confirm: 'Tony.md' })).rejects.toThrow(
      /not available to this key/
    );
    await expect(call('create-note', { path: 'Inbox/x.md', content: 'x' }, READ)).rejects.toThrow(
      /not available/
    );
    expect(await text(NOTE)).toBe(BODY);
  });

  it('refuses reads outside the read scope and filters semantic-search hits', async () => {
    await expect(call('read-note', { path: 'Journal/x.md' }, READ)).rejects.toThrow(/outside/);
    const search = {
      semanticSearch: async () => ({
        query: 'q',
        results: [
          { path: 'Projects/A.md', score: 1 },
          { path: 'Reference/Private/B.md', score: 0.9 },
          { path: 'Journal/C.md', score: 0.8 },
        ],
      }),
    };
    const result = await call('semantic-search', { query: 'q' }, READ, runtime({}, search));
    expect(result.results.map(r => r.path)).toEqual(['Projects/A.md']);
  });

  it('appends a block under the agent heading (adding it at the end) and journals it', async () => {
    const result = await append();
    const after = await text(NOTE);
    expect(after).toBe(`${BODY}\n## Agent log\n- 2026-12-18 Recall is live [agent:argus] ^a1b2\n`);
    expect(result).toMatchObject({ appended: true, changeId: 1, sha: sha(after) });
    expect(rows[0]).toMatchObject({
      actor: 'argus',
      class: 'agent-log',
      path: NOTE,
      blockId: 'a1b2',
      beforeSha: sha(BODY),
      beforeText: BODY,
      afterSha: sha(after),
    });
    // A second block lands under the same heading.
    await fs.utimes(path.join(root, NOTE), old, old);
    await append({ content: '- second ^c3d4' });
    expect(await text(NOTE)).toMatch(/\^a1b2\n- second \^c3d4\n$/);
  });

  it('creates notes only under createPrefixes and never over an existing note', async () => {
    const created = await call('create-note', {
      path: 'Reference/New fact.md',
      content: '---\nstatus: unverified\n---\nfact\n',
      changeClass: 'agent-ref',
    });
    expect(created).toMatchObject({ created: true, changeId: 1 });
    expect(rows[0]).toMatchObject({ beforeSha: '', beforeText: '', class: 'agent-ref' });
    expect(
      await call('create-note', {
        path: 'Reference/New fact.md',
        content: 'x',
        changeClass: 'agent-ref',
      })
    ).toMatchObject({ conflict: true, reason: 'exists' });
    expect(
      await call('create-note', { path: 'Projects/New.md', content: 'x', changeClass: 'agent-ref' })
    ).toMatchObject({ refused: true, reason: expect.stringMatching(/createPrefixes/) });
  });

  it('changes only the allowed frontmatter fields', async () => {
    const ok = await call('update-frontmatter', {
      path: NOTE,
      updates: { status: 'done' },
      changeClass: 'agent-status',
      expectedSha: sha(BODY),
    });
    expect(ok).toMatchObject({ updated: true, changeId: 1 });
    expect(await text(NOTE)).toContain('status: done');
    await fs.utimes(path.join(root, NOTE), old, old);
    expect(
      await call('update-frontmatter', {
        path: NOTE,
        updates: { title: 'x' },
        changeClass: 'agent-status',
        expectedSha: sha(await text(NOTE)),
      })
    ).toMatchObject({ refused: true });
  });

  describe('policy refusals (nothing written)', () => {
    const refusedWith = async (promise, pattern) => {
      expect(await promise).toMatchObject({
        refused: true,
        reason: expect.stringMatching(pattern),
      });
      expect(rows).toEqual([]);
    };
    it('a path outside allow', async () => {
      await put('Areas/Host.md', BODY);
      await expect(append({ path: 'Areas/Host.md' })).rejects.toThrow(/outside this key's scope/);
      expect(await text('Areas/Host.md')).toBe(BODY);
    });
    it('a denied path', async () => {
      await put('Projects/Secret/x.md', BODY);
      await expect(append({ path: 'Projects/Secret/x.md' })).rejects.toThrow(/outside/);
      expect(await text('Projects/Secret/x.md')).toBe(BODY);
    });
    it('a journal note', async () => {
      await put('Journal/2026-12-17.md', BODY);
      await refusedWith(append({ path: 'Journal/2026-12-17.md' }), /journal/);
      expect(await text('Journal/2026-12-17.md')).toBe(BODY);
    });
    it('a decision note', async () => {
      await put('Decisions/Decision - X.md', BODY);
      await refusedWith(append({ path: 'Decisions/Decision - X.md' }), /decision/);
    });
    it('a note marked agent: no', async () => {
      await put(NOTE, BODY.replace('status: active', 'status: active\nagent: no'));
      await refusedWith(append(), /agent: no/);
    });
    it('a guard pattern hit in the inserted text', async () => {
      await refusedWith(append({ content: '- about zzprivateterm ^a1b2' }), /guard pattern/);
      await refusedWith(append({ content: `- token ghp_${'a'.repeat(36)} ^a1b2` }), /guard/);
      expect(await text(NOTE)).toBe(BODY);
    });
    it('a note modified inside the minimum age', async () => {
      await put(NOTE, BODY, new Date(later.getTime() - 60000));
      await refusedWith(append(), /^recent/);
    });
    it('the daily cap', async () => {
      ledgerOver = { agentChangesSince: async () => 30 };
      await refusedWith(append(), /daily cap/);
    });
    it('the kill switch by env', async () => {
      await refusedWith(call('append-to-section', {}, AGENT, runtime({ enabled: false })), /off/);
    });
    it('the kill switch by flag file', async () => {
      await fs.mkdir(path.dirname(flagFile), { recursive: true });
      await fs.writeFile(flagFile, '');
      await refusedWith(append(), /frozen \(flag file present\)/);
    });
    it('the kill switch by an unreadable flag file', async () => {
      if (process.getuid?.() === 0) return; // root reads everything
      await fs.mkdir(path.dirname(flagFile), { recursive: true });
      await fs.chmod(path.dirname(flagFile), 0o000);
      try {
        await refusedWith(append(), /cannot check the flag file/);
      } finally {
        await fs.chmod(path.dirname(flagFile), 0o700);
      }
    });
    it('no flag file configured', async () => {
      expect(await killSwitch(config({ flagFile: null }))).toMatch(/AGENT_WRITES_FLAG_FILE/);
    });
    it('an append under the wrong heading', async () => {
      await refusedWith(append({ heading: '## Notes' }), /Agent log/);
    });
    it('an append without a block id', async () => {
      await refusedWith(append({ content: '- no id here' }), /block id/);
    });
    it('a block id already in the note', async () => {
      await put(NOTE, `${BODY}\n## Agent log\n- old ^a1b2\n`);
      await refusedWith(append(), /already in the note/);
    });
    it('a class the key does not have', async () => {
      await refusedWith(append({ changeClass: 'link-related' }), /changeClass/);
    });
    it('an edit without expectedSha', async () => {
      await refusedWith(append({ expectedSha: undefined }), /expectedSha/);
    });
    it('no ledger', async () => {
      const rt = runtime();
      rt.agent.ledger = null;
      await refusedWith(call('append-to-section', { path: NOTE }, AGENT, rt), /ledger/);
    });
  });

  it('a stale expectedSha is a conflict and journals nothing', async () => {
    expect(await append({ expectedSha: 'f'.repeat(64) })).toMatchObject({
      conflict: true,
      reason: 'sha-mismatch',
    });
    expect(rows).toEqual([]);
  });

  it('rolls the note back when the ledger insert fails after the write', async () => {
    ledgerOver = {
      recordAgentChange: async (_input, commit) => {
        await commit();
        throw new Error('ledger down');
      },
    };
    await expect(append()).rejects.toThrow(/ledger down/);
    expect(await text(NOTE)).toBe(BODY);
    ledgerOver = {
      recordAgentChange: async (_input, commit) => {
        await commit();
        throw new Error('ledger down');
      },
    };
    await expect(
      call('create-note', { path: 'Inbox/Draft.md', content: 'x', changeClass: 'agent-inbox' })
    ).rejects.toThrow(/ledger down/);
    await expect(fs.access(path.join(root, 'Inbox/Draft.md'))).rejects.toThrow();
  });
});

describe('block helpers', () => {
  it('finds the block id at the end of the last line', () => {
    expect(blockIdOf('- fact ^abc-1')).toBe('abc-1');
    expect(blockIdOf('- fact ^abc\n\n')).toBe('abc');
    expect(blockIdOf('- fact^abc')).toBeNull();
    expect(blockIdOf('- fact')).toBeNull();
  });
  it('removes a block only when it is intact, unique and the only carrier of its id', () => {
    const note = '# N\n\n## Agent log\n- fact ^b1\n- Josh added this\n';
    expect(removeBlock(note, '- fact ^b1', 'b1')).toBe('# N\n\n## Agent log\n- Josh added this\n');
    expect(removeBlock(note.replace('fact', 'edited fact'), '- fact ^b1', 'b1')).toMatchObject({
      reason: expect.stringMatching(/edited/),
    });
    expect(removeBlock(`${note}see ^b1\n`, '- fact ^b1', 'b1')).toMatchObject({
      reason: expect.stringMatching(/another line/),
    });
    expect(removeBlock(`${note}- fact ^b1\n`, '- fact ^b1', 'b1')).toMatchObject({
      reason: expect.stringMatching(/more than once/),
    });
    expect(removeBlock('a\r\n- fact ^b1\r\nb\r\n', '- fact ^b1', 'b1')).toBe('a\r\nb\r\n');
  });
});

describe('SSE sessions belong to the key that opened them', () => {
  let server;
  afterEach(() => server?.close());
  it('refuses /message from a different key with 403', async () => {
    const vault = new VaultManager(path.join(os.tmpdir()));
    const { handleSSEConnection, handleMessagePost } = createMCPServer(vault);
    const app = express();
    app.use(express.json());
    const auth = authMiddleware({ apiKey: 'main', scopedKeys: KEYS });
    app.get('/sse', auth, handleSSEConnection);
    app.post('/message', auth, handleMessagePost);
    server = app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address();
    const endpoint = await new Promise((resolve, reject) => {
      const req = http.get(
        { port, path: '/sse', headers: { authorization: `Bearer ${READ_KEY}` } },
        res => {
          let body = '';
          res.on('data', chunk => {
            body += chunk;
            const match = body.match(/data: (\/message\?sessionId=[^\n]+)/);
            if (match) resolve(match[1]);
          });
        }
      );
      req.on('error', err => (err.code === 'ECONNRESET' ? undefined : reject(err)));
    });
    const post = key =>
      fetch(`http://127.0.0.1:${port}${endpoint}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
    expect((await post('main')).status).toBe(403);
    expect((await post(AGENT_KEY)).status).toBe(403);
    expect((await post(READ_KEY)).status).toBe(202);
  });
});
