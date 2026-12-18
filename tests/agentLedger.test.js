import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import pg from 'pg';
import { createHash } from 'crypto';
import { SearchService } from '../src/index/SearchService.js';
import { scanOnce } from '../src/index/scanner.js';
import { ApplyStore } from '../src/maintain/applyStore.js';
import { VaultManager } from '../src/vault/VaultManager.js';
import { parseScopedKeys, principalOf, FULL } from '../src/agent/keys.js';
import { callTool } from '../src/agent/tools.js';
import { readAgentConfig } from '../src/agent/writes.js';
import { getToolDefinitions } from '../src/tools/definitions.js';

const sha = text => createHash('sha256').update(text).digest('hex');
const DB = process.env.TEST_DATABASE_URL;
const run = DB ? describe : describe.skip;

run('agent writes, ledger and undo against pgvector', () => {
  let root, service, pool, ledger, vault, patternsFile;
  const collection = `test-agent-${process.pid}-${Date.now()}`;
  const old = new Date(Date.now() - 3 * 86400000);
  const fm = title => `---\ntitle: "${title}"\ntype: project\nstatus: active\n---\n# ${title}\n\n`;
  const notes = {
    'Projects/Alpha.md': `${fm('Alpha')}Alpha body.\n`,
    'Projects/Beta.md': `${fm('Beta')}Beta body.\n`,
    'Projects/Gamma.md': `${fm('Gamma')}Gamma body.\n`,
    'Projects/Delta.md': `${fm('Delta')}Delta body.\n`,
    'Projects/Status.md': `${fm('Status')}Status body.\n`,
  };
  const [ARGUS, OTHER] = parseScopedKeys(
    JSON.stringify(
      ['argus', 'other'].map(name => ({
        name,
        sha256: sha(name),
        scope: 'agent',
        allow: ['Projects/', 'Reference/', 'Inbox/'],
        changeClasses: ['agent-log', 'agent-ref', 'agent-status'],
        createPrefixes: ['Reference/'],
        appendHeading: '## Agent log',
        frontmatterKeys: ['status'],
      }))
    )
  );
  const abs = p => path.join(root, p);
  const text = p => fs.readFile(abs(p), 'utf8');
  const age = p => fs.utimes(abs(p), old, old);
  const offered = () =>
    getToolDefinitions({ semantic: true, learn: false, ledger: true }).map(d => d.name);
  const runtime = () => ({
    vault,
    search: service,
    learn: null,
    offered: offered(),
    agent: {
      vault,
      vaultPath: root,
      ledger,
      config: readAgentConfig({
        AGENT_WRITES: 'true',
        AGENT_WRITES_FLAG_FILE: path.join(root, '..', `no-flag-${process.pid}`),
        MAINTAIN_GUARD_PATTERNS_FILE: patternsFile,
      }),
    },
  });
  const call = (name, args, principal = principalOf(ARGUS)) =>
    callTool(name, args, principal, { sessionId: null, clientName: 'test' }, runtime());
  const append = async (p, content) =>
    call('append-to-section', {
      path: p,
      heading: '## Agent log',
      content,
      changeClass: 'agent-log',
      expectedSha: sha(await text(p)),
      requestId: 'harvest-1',
    });

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-ledger-'));
    for (const [rel, content] of Object.entries(notes)) {
      await fs.mkdir(path.dirname(abs(rel)), { recursive: true });
      await fs.writeFile(abs(rel), content);
    }
    patternsFile = path.join(root, '..', `agent-guard-${process.pid}.txt`);
    await fs.writeFile(patternsFile, 'zzprivateterm\n');
    pool = new pg.Pool({ connectionString: DB });
    service = await SearchService.create(
      {
        databaseUrl: DB,
        collection,
        embedder: { provider: 'fake', dim: 64, model: 'fake' },
        intervalSeconds: 60,
      },
      root
    );
    expect(
      (await scanOnce({ vaultPath: root, store: service.store, embedder: service.embedder })).errors
    ).toBe(0);
    await service.store.ensureMaintenanceSchema();
    await service.store.ensureMaintenanceSchema(); // the migrations are idempotent
    for (const rel of Object.keys(notes)) await age(rel);
    ledger = new ApplyStore(DB, collection);
    vault = new VaultManager(root);
  });
  afterAll(async () => {
    await ledger?.close();
    if (pool) {
      await pool.query('DELETE FROM brain_changes WHERE collection=$1', [collection]);
      await pool.query('DELETE FROM change_classes WHERE collection=$1', [collection]);
      for (const table of ['note_reads', 'search_log', 'trails', 'note_heat'])
        await pool.query(`DELETE FROM ${table} WHERE collection=$1`, [collection]);
      await pool.end();
    }
    await service?.store.truncateCollection();
    await service?.close?.();
    await fs.rm(patternsFile, { force: true });
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it('records a scoped write with actor, class, both shas, block and request id', async () => {
    const before = await text('Projects/Alpha.md');
    const result = await append('Projects/Alpha.md', '- Alpha shipped [agent:argus] ^alpha1');
    const after = await text('Projects/Alpha.md');
    expect(result).toMatchObject({ appended: true, sha: sha(after) });
    const row = (await pool.query('SELECT * FROM brain_changes WHERE id=$1', [result.changeId]))
      .rows[0];
    expect(row).toMatchObject({
      collection,
      class: 'agent-log',
      path: 'Projects/Alpha.md',
      finding_id: null,
      actor: 'argus',
      block_id: 'alpha1',
      request_id: 'harvest-1',
      inserted_text: '- Alpha shipped [agent:argus] ^alpha1',
      before_sha: sha(before),
      before_text: before,
      after_sha: sha(after),
      reverted_at: null,
    });
    const cls = (
      await pool.query(
        'SELECT graduable,mode FROM change_classes WHERE collection=$1 AND class=$2',
        [collection, 'agent-log']
      )
    ).rows[0];
    expect(cls).toEqual({ graduable: false, mode: 'report' });
  });

  it('undo of an untouched note restores it exactly', async () => {
    const before = await text('Projects/Beta.md');
    const { changeId } = await append('Projects/Beta.md', '- Beta fact ^beta1');
    expect(await call('undo-change', { changeId, dry: true })).toMatchObject({
      undone: false,
      dry: true,
      action: 'restored',
    });
    expect(await call('undo-change', { changeId })).toMatchObject({
      undone: true,
      action: 'restored',
    });
    expect(await text('Projects/Beta.md')).toBe(before);
    expect(await call('undo-change', { changeId })).toMatchObject({
      undone: false,
      message: expect.stringMatching(/already reverted/),
    });
  });

  it('undo after Josh appended a line removes only the block and keeps his line', async () => {
    const { changeId } = await append('Projects/Gamma.md', '- Gamma fact ^gamma1');
    await fs.appendFile(abs('Projects/Gamma.md'), '- Josh wrote this later\n');
    expect(await call('undo-change', { changeId })).toMatchObject({
      undone: true,
      action: 'block-removed',
    });
    const after = await text('Projects/Gamma.md');
    expect(after).not.toContain('^gamma1');
    expect(after).toContain('- Josh wrote this later\n');
    expect(after).toContain('## Agent log');
  });

  it('undo after the block itself was edited is refused', async () => {
    const { changeId } = await append('Projects/Delta.md', '- Delta fact ^delta1');
    const edited = (await text('Projects/Delta.md')).replace('Delta fact', 'Delta fact, corrected');
    await fs.writeFile(abs('Projects/Delta.md'), edited);
    expect(await call('undo-change', { changeId })).toMatchObject({
      undone: false,
      message: expect.stringMatching(/edited or removed; undo refused/),
    });
    expect(await text('Projects/Delta.md')).toBe(edited);
  });

  it('undo of an agent-created note moves it to the agent trash', async () => {
    const created = await call('create-note', {
      path: 'Reference/Agent fact.md',
      content: '---\nstatus: unverified\nsource: agent\n---\nA fact.\n',
      changeClass: 'agent-ref',
    });
    expect(created).toMatchObject({ created: true });
    const undone = await call('undo-change', { changeId: created.changeId });
    expect(undone).toMatchObject({ undone: true, action: 'trashed' });
    expect(undone.trashedTo).toMatch(
      /^_agent_trash\/\d{4}-\d{2}-\d{2}\/Reference\/Agent fact\.md$/
    );
    await expect(fs.access(abs('Reference/Agent fact.md'))).rejects.toThrow();
    expect(await text(undone.trashedTo)).toContain('A fact.');
  });

  it("a scoped key cannot undo the main key's or another key's change; the full key can", async () => {
    const maint = (
      await pool.query(
        `INSERT INTO brain_changes(collection,class,path,before_sha,after_sha,before_text)
        VALUES($1,'link-related','Projects/Status.md','x','y','') RETURNING id`,
        [collection]
      )
    ).rows[0].id;
    expect(await call('undo-change', { changeId: Number(maint) })).toMatchObject({
      undone: false,
      message: expect.stringMatching(/not one of this key's agent changes/),
    });
    await age('Projects/Status.md');
    const { changeId } = await call('update-frontmatter', {
      path: 'Projects/Status.md',
      updates: { status: 'done' },
      changeClass: 'agent-status',
      expectedSha: sha(await text('Projects/Status.md')),
    });
    expect(await call('undo-change', { changeId }, principalOf(OTHER))).toMatchObject({
      undone: false,
    });
    expect(await call('undo-change', { changeId }, FULL)).toMatchObject({
      undone: true,
      action: 'restored',
    });
    expect(await text('Projects/Status.md')).toContain('status: active');
  });

  it('list-changes filters by class, and a scoped key only sees its own', async () => {
    const full = await call('list-changes', {}, FULL);
    expect(full.changes.some(c => c.actor === null)).toBe(true);
    const mine = await call('list-changes', { actor: 'someone-else' });
    expect(mine.changes.length).toBeGreaterThan(0);
    expect(mine.changes.every(c => c.actor === 'argus')).toBe(true);
    const refs = await call('list-changes', { class: 'agent-ref' }, FULL);
    expect(refs.changes.map(c => c.path)).toEqual(['Reference/Agent fact.md']);
    expect(refs.changes[0].reverted).toBe(true);
    const future = await call(
      'list-changes',
      { since: new Date(Date.now() + 60000).toISOString() },
      FULL
    );
    expect(future.count).toBe(0);
    await expect(call('list-changes', { since: 'yesterday' }, FULL)).rejects.toThrow(/ISO 8601/);
  });

  it("maintenance's weekly cap and report ignore agent changes", async () => {
    const weekAgo = new Date(Date.now() - 7 * 86400000);
    expect(await ledger.changesSince(weekAgo)).toBe(1); // only the maintenance row above
    const between = await ledger.changesBetween(weekAgo, new Date(Date.now() + 1000));
    expect(between.every(c => c.actor === null)).toBe(true);
  });

  it('rows from a learn: false key stay out of heat and trails', async () => {
    const reads = (actor, learn, paths) =>
      service.store.insertNoteReads(
        paths.map(p => ({
          sessionId: `s-${actor}`,
          clientName: 'hermes-agent',
          tool: 'read-note',
          path: p,
          requestId: null,
          actor,
          learn,
        }))
      );
    await reads('recall', false, ['Projects/Alpha.md', 'Projects/Beta.md']);
    await reads('recall', false, ['Projects/Alpha.md', 'Projects/Beta.md']);
    const rebuild = () =>
      service.store.rebuildTrailsAndHeat({
        now: new Date(),
        windowDays: 180,
        halfLifeDays: 30,
        tz: 'UTC',
        thresholds: [1, 3, 6, 12, 24],
        commit: true,
      });
    expect((await rebuild()).edges).toBe(0);
    expect(await service.store.heatScores()).toEqual([]);
    await reads('full', true, ['Projects/Alpha.md', 'Projects/Beta.md']);
    expect((await rebuild()).edges).toBe(1);
    expect((await service.store.heatScores()).map(r => r.path).sort()).toEqual([
      'Projects/Alpha.md',
      'Projects/Beta.md',
    ]);
    const tagged = (
      await pool.query(
        'SELECT actor,learn,count(*)::int AS n FROM note_reads WHERE collection=$1 GROUP BY 1,2 ORDER BY 1',
        [collection]
      )
    ).rows;
    expect(tagged).toEqual([
      { actor: 'full', learn: true, n: 2 },
      { actor: 'recall', learn: false, n: 4 },
    ]);
  });
});
