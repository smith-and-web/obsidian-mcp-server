import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import fsp from 'fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { VaultManager } from '../src/vault/VaultManager.js';
import { executeToolCall } from '../src/tools/handlers.js';
import { toolDefinitions } from '../src/tools/index.js';

const sha = text => createHash('sha256').update(text).digest('hex');
const STALE = 'f'.repeat(64);
const NOTE = 'note.md';
const ORIGINAL = '---\ntitle: demo\ntags: [a]\n---\n# Demo\n\n## Log\n- one\n\nMARK\n';

/** Every write tool that takes expectedSha, as a call against `vault` with that sha. */
const WRITES = {
  'edit-note': (v, o) => v.editNote(NOTE, 'replaced\n', o),
  'write-note overwrite': (v, o) => v.writeNote(NOTE, 'replaced\n', { mode: 'overwrite', ...o }),
  'write-note append': (v, o) => v.writeNote(NOTE, '- two\n', { mode: 'append', ...o }),
  'write-note prepend': (v, o) => v.writeNote(NOTE, 'top\n', { mode: 'prepend', ...o }),
  'update-frontmatter': (v, o) => v.updateFrontmatter(NOTE, { status: 'done' }, o),
  'add-tags': (v, o) => v.addTags(NOTE, ['b'], o),
  'remove-tags': (v, o) => v.removeTags(NOTE, ['a'], o),
  'append-to-file': (v, o) => v.appendToFile(NOTE, '- tail', o),
  'append-to-section': (v, o) => v.appendToSection(NOTE, '## Log', '- two', o),
  'replace-section': (v, o) => v.replaceSection(NOTE, '## Log', '- only', o),
  'insert-at-marker': (v, o) => v.insertAtMarker(NOTE, 'MARK', 'inserted', 'after', o),
  'find-replace': (v, o) => v.findReplace(NOTE, 'one', 'uno', o),
};

describe('conditional writes (expectedSha)', () => {
  let root;
  const file = () => path.join(root, NOTE);
  const bytes = () => fs.readFile(file(), 'utf8');

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'brain-conditional-'));
    await fs.writeFile(file(), ORIGINAL);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  describe('read tools return the sha of the full file', () => {
    it('read-note (content, frontmatterOnly and outline)', async () => {
      expect((await new VaultManager(root).readNote(NOTE)).sha).toBe(sha(ORIGINAL));
      expect((await new VaultManager(root).readNote(NOTE, { frontmatterOnly: true })).sha).toBe(
        sha(ORIGINAL)
      );
      const outline = await new VaultManager(root, { readOutlineTokens: 1 }).readNote(NOTE);
      expect(outline.outline).toBe(true);
      expect(outline.sha).toBe(sha(ORIGINAL));
    });
    it('read-section, get-frontmatter and get-notes-info', async () => {
      const v = new VaultManager(root);
      expect((await v.readSection(NOTE, '## Log')).sha).toBe(sha(ORIGINAL));
      expect((await v.getFrontmatter(NOTE)).sha).toBe(sha(ORIGINAL));
      expect((await v.getNotesInfo(NOTE)).results[0].sha).toBe(sha(ORIGINAL));
    });
  });

  it.each(Object.keys(WRITES))(
    '%s: a stale expectedSha conflicts and leaves the bytes',
    async name => {
      const result = await WRITES[name](new VaultManager(root), { expectedSha: STALE });
      const conflict = name === 'find-replace' ? result.results[0] : result;
      if (name === 'find-replace') {
        expect(conflict).toMatchObject({ conflict: 'sha-mismatch', currentSha: sha(ORIGINAL) });
      } else {
        expect(conflict).toEqual({
          path: NOTE,
          conflict: true,
          reason: 'sha-mismatch',
          currentSha: sha(ORIGINAL),
        });
      }
      expect(await bytes()).toBe(ORIGINAL);
    }
  );

  it.each(Object.keys(WRITES))(
    '%s: the current expectedSha writes and returns the new sha',
    async name => {
      const result = await WRITES[name](new VaultManager(root), { expectedSha: sha(ORIGINAL) });
      const after = await bytes();
      expect(after).not.toBe(ORIGINAL);
      if (name !== 'find-replace') expect(result.sha).toBe(sha(after));
      else expect(result.totalReplacements).toBe(1);
    }
  );

  it.each(Object.keys(WRITES))(
    '%s: a change between the read and the rename is raced',
    async name => {
      const original = fsp.writeFile.bind(fsp);
      vi.spyOn(fsp, 'writeFile').mockImplementation(async (target, data, opts) => {
        // Someone (Obsidian on the Mac) saves the note while the new content is being staged.
        if (String(target).endsWith('.apply.tmp')) await original(file(), ORIGINAL + 'theirs\n');
        return original(target, data, opts);
      });
      const result = await WRITES[name](new VaultManager(root), { expectedSha: sha(ORIGINAL) });
      const conflict = name === 'find-replace' ? result.results[0] : result;
      expect(name === 'find-replace' ? conflict.conflict : conflict.reason).toBe('raced');
      expect(conflict.currentSha).toBe(sha(ORIGINAL + 'theirs\n'));
      expect(await bytes()).toBe(ORIGINAL + 'theirs\n');
      expect((await fs.readdir(root)).filter(n => n.endsWith('.tmp'))).toEqual([]);
    }
  );

  it('a missing note with expectedSha conflicts instead of being created', async () => {
    const result = await new VaultManager(root).editNote('gone.md', 'x', { expectedSha: STALE });
    expect(result).toMatchObject({ conflict: true, reason: 'missing', currentSha: null });
    await expect(fs.access(path.join(root, 'gone.md'))).rejects.toThrow();
  });

  it('find-replace refuses expectedSha on a directory', async () => {
    await expect(
      new VaultManager(root).findReplace('', 'one', 'uno', { expectedSha: sha(ORIGINAL) })
    ).rejects.toThrow(/single note/);
  });

  describe('create-note ifAbsent', () => {
    it('leaves an existing note unchanged and reports it', async () => {
      const result = await new VaultManager(root).createNote(NOTE, 'clobber', { ifAbsent: true });
      expect(result).toEqual({
        path: NOTE,
        conflict: true,
        reason: 'exists',
        currentSha: sha(ORIGINAL),
      });
      expect(await bytes()).toBe(ORIGINAL);
    });
    it('creates a new note (and its folders) and returns its sha', async () => {
      const result = await new VaultManager(root).createNote('A/B/new.md', 'fresh', {
        ifAbsent: true,
      });
      expect(result).toEqual({ path: 'A/B/new.md', created: true, sha: sha('fresh') });
      expect(await fs.readFile(path.join(root, 'A/B/new.md'), 'utf8')).toBe('fresh');
    });
    it('without ifAbsent still overwrites (unchanged default)', async () => {
      expect(await new VaultManager(root).createNote(NOTE, 'clobber')).toEqual({
        path: NOTE,
        created: true,
      });
      expect(await bytes()).toBe('clobber');
    });
  });

  describe('ATOMIC_WRITES', () => {
    it('sends writes without expectedSha through the commit path', async () => {
      const original = fsp.writeFile.bind(fsp);
      vi.spyOn(fsp, 'writeFile').mockImplementation(async (target, data, opts) => {
        if (String(target).endsWith('.apply.tmp')) await original(file(), ORIGINAL + 'theirs\n');
        return original(target, data, opts);
      });
      const result = await new VaultManager(root, { atomicWrites: true }).appendToSection(
        NOTE,
        '## Log',
        '- two'
      );
      expect(result).toMatchObject({ conflict: true, reason: 'raced' });
      expect(await bytes()).toBe(ORIGINAL + 'theirs\n');
    });
    it('reports the new sha on unconditional writes', async () => {
      const result = await new VaultManager(root, { atomicWrites: true }).appendToFile(NOTE, 'x');
      expect(result.sha).toBe(sha(await bytes()));
    });
    it('still creates missing notes for edit-note, write-note and append-to-file', async () => {
      const v = new VaultManager(root, { atomicWrites: true });
      await v.editNote('e.md', 'e');
      await v.writeNote('Sub/w.md', 'w');
      await v.appendToFile('a.md', 'a');
      expect(await fs.readFile(path.join(root, 'e.md'), 'utf8')).toBe('e');
      expect(await fs.readFile(path.join(root, 'Sub/w.md'), 'utf8')).toBe('w');
      expect(await fs.readFile(path.join(root, 'a.md'), 'utf8')).toBe('\na');
    });
  });

  it('without expectedSha or the flag, results keep their pre-1.19 shape', async () => {
    const v = new VaultManager(root);
    expect(await v.appendToSection(NOTE, '## Log', '- two')).toEqual({
      path: NOTE,
      heading: '## Log',
      appended: true,
    });
    expect(await v.editNote(NOTE, 'x')).toEqual({ path: NOTE, updated: true });
  });
});

describe('write confinement', () => {
  let root, vaultPath, outside;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'brain-confine-'));
    vaultPath = path.join(root, 'vault');
    outside = path.join(root, 'outside');
    await fs.mkdir(vaultPath);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'target.md'), 'outside');
    await fs.symlink(outside, path.join(vaultPath, 'Linked'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each([
    ['create-note', v => v.createNote('Linked/new.md', 'x')],
    ['edit-note', v => v.editNote('Linked/target.md', 'x')],
    ['write-note', v => v.writeNote('Linked/target.md', 'x', { mode: 'append' })],
    ['append-to-file', v => v.appendToFile('Linked/target.md', 'x')],
    ['update-frontmatter', v => v.updateFrontmatter('Linked/target.md', { a: 1 })],
  ])('%s refuses a symlinked directory that points outside the vault', async (_, call) => {
    await expect(call(new VaultManager(vaultPath))).rejects.toThrow(/escapes vault/);
    expect(await fs.readFile(path.join(outside, 'target.md'), 'utf8')).toBe('outside');
    await expect(fs.access(path.join(outside, 'new.md'))).rejects.toThrow();
  });
});

describe('expectedSha and ifAbsent at the tool layer', () => {
  let root;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'brain-tool-sha-'));
    await fs.writeFile(path.join(root, NOTE), ORIGINAL);
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('round-trips the sha from read-note into a write', async () => {
    const v = new VaultManager(root);
    const read = await executeToolCall('read-note', { path: NOTE }, v);
    const written = await executeToolCall(
      'append-to-section',
      { path: NOTE, heading: '## Log', content: '- two', expectedSha: read.sha },
      v
    );
    expect(written.sha).toBe(sha(await fs.readFile(path.join(root, NOTE), 'utf8')));
    const stale = await executeToolCall(
      'append-to-section',
      { path: NOTE, heading: '## Log', content: '- three', expectedSha: read.sha },
      v
    );
    expect(stale).toMatchObject({
      conflict: true,
      reason: 'sha-mismatch',
      currentSha: written.sha,
    });
  });

  it('rejects an expectedSha that is not a sha256 digest', async () => {
    await expect(
      executeToolCall(
        'edit-note',
        { path: NOTE, content: 'x', expectedSha: 'abc' },
        new VaultManager(root)
      )
    ).rejects.toThrow(/Invalid expectedSha/);
    expect(await fs.readFile(path.join(root, NOTE), 'utf8')).toBe(ORIGINAL);
  });

  it('passes ifAbsent through create-note', async () => {
    const result = await executeToolCall(
      'create-note',
      { path: NOTE, content: 'x', ifAbsent: true },
      new VaultManager(root)
    );
    expect(result).toMatchObject({ conflict: true, reason: 'exists' });
  });

  it('every write tool except create-note advertises an optional expectedSha', () => {
    const writes = [
      'edit-note',
      'write-note',
      'update-frontmatter',
      'add-tags',
      'remove-tags',
      'append-to-file',
      'append-to-section',
      'replace-section',
      'insert-at-marker',
      'find-replace',
    ];
    for (const name of writes) {
      const schema = toolDefinitions.find(t => t.name === name).inputSchema;
      expect(schema.properties.expectedSha.type, name).toBe('string');
      expect(schema.required ?? [], name).not.toContain('expectedSha');
    }
    expect(
      toolDefinitions.find(t => t.name === 'create-note').inputSchema.properties.ifAbsent.type
    ).toBe('boolean');
  });
});
