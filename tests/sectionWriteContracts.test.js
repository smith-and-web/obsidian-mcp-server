import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as micromark from 'micromark';
import { VaultManager } from '../src/vault/VaultManager.js';

vi.mock('micromark', async importOriginal => {
  const original = await importOriginal();
  return { ...original, parse: vi.fn(original.parse) };
});

describe('section write contracts', () => {
  let root;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'brain-read-contracts-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const manager = options => new VaultManager(root, options);
  const write = (name, body) => fs.writeFile(path.join(root, name), body);

  it.each(['appendToSection', 'replaceSection'])('allows a unique bare selector via %s with CRLF and fencing', async method => {
    const file = 'edit.md';
    await write(file, '---\r\ntitle: demo\r\n---\r\n## Work\r\n- one\r\n\r\n## Fence\r\n```\r\n## Work\r\n```\r\n');
    await manager()[method](file, 'Work', '- two');
    const updated = await fs.readFile(path.join(root, file), 'utf8');
    expect(updated).toContain('- two\r\n\r\n## Fence');
    expect(updated).not.toMatch(/(?<!\r)\n/);
    if (method === 'appendToSection') expect(updated).toContain('- one\r\n- two');
    else expect(updated).not.toContain('- one');
  });

  it.each(['appendToSection', 'replaceSection'])('rejects same-level and cross-level ambiguity before %s', async method => {
    const file = 'dup.md';
    const original = '## Same\nFirst\n\n## Same\nSecond\n\n## Multi\nThird\n\n### Multi\nFourth\n';
    await write(file, original);
    const vault = manager();
    await expect(vault[method](file, '## Same', 'wrong')).rejects.toThrow(/lines 1, 4.*targeted edit/);
    await expect(vault[method](file, 'Multi', 'wrong')).rejects.toThrow(/lines 7, 10.*unique literal/);
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(original);
    expect((await vault.readSection(file, '## Same')).content).toContain('First');
  });

  it('rejects a bare write when different closing ATX markers render the same heading', async () => {
    const file = 'atx.md';
    const original = '## Summary\nFirst\n\n## Summary ###\nSecond\n';
    await write(file, original);
    const vault = manager();
    await expect(vault.replaceSection(file, 'Summary', 'wrong')).rejects.toThrow(/lines 1, 4/);
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(original);
    expect((await vault.readSection(file, 'Summary')).content).toContain('First');
  });

  it.each(['appendToSection', 'replaceSection'])('preserves indented sibling sections through %s', async method => {
    const file = 'indented.md';
    const vault = manager();
    for (const indent of ['', ' ', '  ', '   ']) {
      const duplicate = `## Status\nFirst\n\n${indent}## Status\nSecond\n\n## Next\nLast\n`;
      await write(file, duplicate);
      for (const selector of ['Status', `${indent}## Status`]) {
        await expect(vault[method](file, selector, 'Updated')).rejects.toThrow(/lines 1, 4/);
        expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(duplicate);
      }

      const sibling = `${indent}## Sibling\nSecond\n\n## Next\nLast\n`;
      const distinct = `${indent}## Status\nFirst\n\n${sibling}`;
      for (const selector of ['Status', '## Status', `${indent}## Status`]) {
        await write(file, distinct);
        await vault[method](file, selector, 'Updated');
        const body = method === 'appendToSection' ? 'First\n\nUpdated' : 'Updated';
        expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(
          `${indent}## Status\n${body}\n\n${sibling}`
        );
      }
    }
  });

  it('stops a replacement at an indented empty ATX heading', async () => {
    const file = 'empty-heading.md';
    const sibling = '  ##\nSecond\n';
    await write(file, '## Status\nFirst\n\n' + sibling);
    await manager().replaceSection(file, 'Status', 'Updated');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe('## Status\nUpdated\n\n' + sibling);
  });

  it('replaces a whole section containing a fenced example in a list', async () => {
    const file = 'list-fence.md';
    await write(file, '## Status\nFirst\n\n- ```md\n  ## Status\n  example\n  ```\n\n- Item\n\n  Quoted section\n  --------------\n\n## Next\nLast\n');
    await manager().replaceSection(file, 'Status', 'Updated');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe('## Status\nUpdated\n\n## Next\nLast\n');
  });

  it('preserves a Setext sibling and rejects duplicate bare titles across heading styles', async () => {
    const file = 'setext.md';
    const vault = manager();
    const header = '## Status\nFirst\n\n';
    const sibling = 'A sibling\n---------\nSecond\n';
    const duplicate = header + 'Status\n------\nSecond\n';
    await write(file, duplicate);
    await expect(vault.replaceSection(file, 'Status', 'wrong')).rejects.toThrow(/lines 1, 4/);
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(duplicate);
    await write(file, header + sibling);
    await vault.replaceSection(file, '## Status', 'Updated');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe('## Status\nUpdated\n\n' + sibling);
  });

  it('skips BOM-prefixed YAML and preserves the BOM when writing a body heading', async () => {
    const file = 'bom.md';
    const vault = manager();
    const frontmatter = '\uFEFF---\ntitle: Example\nblock: |\n  ## Status\n  Keep.\n---  \n';
    const body = '## Status\nOriginal.\n';
    await write(file, frontmatter + body);
    await vault.replaceSection(file, 'Status', 'Updated.');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(frontmatter + '## Status\nUpdated.\n');
    await write(file, '\uFEFF' + body);
    await vault.replaceSection(file, 'Status', 'Updated.');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe('\uFEFF## Status\nUpdated.\n');
  });

  it('keeps an indented sibling after a spaced thematic break', async () => {
    const file = 'thematic-break.md';
    const sibling = '  ## Sibling\nKept.\n\n## Last\n';
    await write(file, '## Status\n\nOriginal.\n\n* * *\n\n' + sibling);
    await manager().replaceSection(file, 'Status', 'Updated.');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe('## Status\n\nUpdated.\n\n' + sibling);
  });

  it.each(['appendToSection', 'replaceSection'])(
    'keeps a visible sibling after an ordered marker that cannot interrupt a paragraph during %s',
    async method => {
      const file = 'ordered-paragraph.md';
      const sibling = '   ## Sibling\nKeep this\n\n## Next\nTail\n';
      const body = 'First paragraph\n2. An inline numbered example\n\n';
      const vault = manager();
      await write(file, '## Status\n' + body + sibling);
      await vault[method](file, 'Status', 'Updated.');
      const before = method === 'appendToSection' ? body : '';
      expect(await fs.readFile(path.join(root, file), 'utf8')).toBe('## Status\n' + before + 'Updated.\n\n' + sibling);

      const control = '## Status\n\n2. A real list\n\n   ## Nested\n   Kept in the list\n\n## Next\nTail\n';
      await write(file, control);
      await expect(vault[method](file, 'Nested', 'Wrong.')).rejects.toThrow(/not found/);
      expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(control);
    }
  );

  it.each(['appendToSection', 'replaceSection'])('ignores headings in HTML comments during %s', async method => {
    const file = 'comment.md';
    const comment = '<!--\r\n  ## Draft\r\n-->\r\nVisible text\r\n\r\n';
    const sibling = '## Next\r\nTail\r\n';
    const vault = manager();
    const hiddenOnly = comment + sibling;
    await write(file, hiddenOnly);
    await expect(vault[method](file, 'Draft', 'Wrong.')).rejects.toThrow(/not found/);
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(hiddenOnly);

    await write(file, comment + '## Draft\r\nOriginal.\r\n\r\n' + sibling);
    await vault[method](file, 'Draft', 'Updated.');
    const original = method === 'appendToSection' ? 'Original.\r\n\r\n' : '';
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(
      comment + '## Draft\r\n' + original + 'Updated.\r\n\r\n' + sibling
    );
  });

  it.each(['appendToSection', 'replaceSection'])('ignores headings in Obsidian comments during %s', async method => {
    const file = 'obsidian-comment.md';
    const before = '## Current\r\nBody\r\n\r\n%%\r\n## Draft\r\n%%\r\nVisible text\r\n\r\n';
    const next = '## Next\r\nTail\r\n';
    const vault = manager();
    await write(file, before + next);
    expect((await vault.listHeadings(file)).headings.map(heading => heading.text)).toEqual(['Current', 'Next']);
    await expect(vault[method](file, 'Draft', 'Wrong.')).rejects.toThrow(/not found/);
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(before + next);

    const visible = '## Draft %%private aside%%\r\n';
    await write(file, before + visible + 'Original.\r\n\r\n' + next);
    await vault[method](file, 'Draft', 'Updated.');
    const original = method === 'appendToSection' ? 'Original.\r\n\r\n' : '';
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(before + visible + original + 'Updated.\r\n\r\n' + next);
  });

  it('keeps percent delimiters in fenced, indented and multiline inline code literal', async () => {
    const file = 'literal-percent.md';
    const examples = '```\n%%\n## Example\n```\n\n    %%\n\nMultiline `example\n%%\nends` here.\n\n';
    const next = '## Next\nTail\n';
    await write(file, '## Current\n' + examples + next);
    const vault = manager();
    expect((await vault.listHeadings(file)).headings.map(heading => heading.text)).toEqual(['Current', 'Next']);
    await vault.replaceSection(file, 'Current', 'Updated.');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe('## Current\nUpdated.\n\n' + next);
  });

  it.each([0, 1, 2, 3])('preserves the sibling after a comment reveals a fence indented %i spaces', async indent => {
    const file = 'comment-before-fence.md';
    const header = '## Current\n';
    const body = 'Original.\n\n' + ' '.repeat(indent) + '%%private%%~~~text\n%%\n~~~\n\n';
    const sibling = '## Next\nKeep this.\n';
    const vault = manager();
    await write(file, header + body + sibling);
    expect((await vault.listHeadings(file)).headings.map(heading => heading.text)).toEqual(['Current', 'Next']);
    await vault.appendToSection(file, 'Current', 'Appended.');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(header + body + 'Appended.\n\n' + sibling);
    await write(file, header + body + sibling);
    await vault.replaceSection(file, 'Current', 'Updated.');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(header + 'Updated.\n\n' + sibling);
  });

  it('selects literal source headings separately from the visible bare title', async () => {
    const file = 'literal-heading-comments.md';
    const original = '%%\n## Hidden\n%%\n\n## Status %%draft%%\nFirst body\n\n## Status\nSecond body\n';
    const vault = manager();
    await write(file, original);
    expect((await vault.readSection(file, '## Status %%draft%%')).content).toBe('First body');
    expect((await vault.readSection(file, '## Status')).content).toBe('Second body');
    await expect(vault.readSection(file, '## Hidden')).rejects.toThrow(/not found/);
    for (const method of ['appendToSection', 'replaceSection']) {
      await expect(vault[method](file, 'Status', 'Wrong.')).rejects.toThrow(/lines 5, 8/);
      expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(original);
    }
  });

  it.each([
    '~%%private%%~~text\n%%\n~~~',
    '`%%private%%``text\n%%\n```',
    'Paragraph `%%private%%``literal\n%%\nclosing```',
    '```text %%private ` aside%%\n%%\n```',
    '~~~text %%private ` aside%%\n%%\n~~~',
  ])('preserves the sibling when comment removal exposes code', async example => {
    const file = 'split-code-delimiter.md';
    const header = '## Current\n';
    const body = `Original.\n\n${example}\n\n`;
    const sibling = '## Next\nKeep this.\n';
    const vault = manager();
    await write(file, header + body + sibling);
    expect((await vault.listHeadings(file)).headings.map(heading => heading.text)).toEqual(['Current', 'Next']);
    await vault.appendToSection(file, 'Current', 'Appended.');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(header + body + 'Appended.\n\n' + sibling);
    await write(file, header + body + sibling);
    await vault.replaceSection(file, 'Current', 'Updated.');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(header + 'Updated.\n\n' + sibling);
  });

  it.each([
    ['HTML', 'Some paragraph\n%% editorial annotation %%\n<span>\n%%\n</span>', 'Keep this.'],
    [
      'indented code',
      'Old.\n\nAn example:\n%% editor %%\n    `snippet\n%%\nend`\n## Hidden\n%%\nVisible paragraph.',
      'Keep.',
    ],
    [
      'a root paragraph after a list',
      '- list\n\n  %% editor %%\nProse\n\n    `snippet\n%%\nend`\n## Hidden\n%%\nVisible.',
      'Keep.',
    ],
  ])('keeps the section boundary when a comment-only line exposes %s', async (_kind, annotated, tail) => {
    const file = 'comment-only-line.md';
    const vault = manager();
    const control = annotated.replace(/^ *%% [^\n]+ %%$/m, '');
    for (const eol of ['\n', '\r\n']) {
      const header = '## Current' + eol;
      const sibling = ['## Next', tail, ''].join(eol);
      for (const variant of [annotated, control]) {
        const body = variant.replaceAll('\n', eol);
        const original = header + body + eol + eol + sibling;
        await write(file, original);
        expect((await vault.listHeadings(file)).headings.map(heading => heading.text)).toEqual(['Current', 'Next']);
        expect((await vault.readSection(file, 'Current')).content).toBe(body);
        expect((await vault.readSection(file, 'Next')).content).toBe(tail);
        await expect(vault.readSection(file, 'Hidden')).rejects.toThrow(/not found/);

        for (const method of ['appendToSection', 'replaceSection']) {
          await expect(vault[method](file, 'Hidden', 'Wrong.')).rejects.toThrow(/not found/);
          expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(original);
        }
        await vault.appendToSection(file, 'Current', 'Appended.');
        expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(
          header + body + eol + eol + 'Appended.' + eol + eol + sibling
        );
        await write(file, original);
        await vault.replaceSection(file, 'Current', 'Updated.');
        expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(
          header + 'Updated.' + eol + eol + sibling
        );
      }
    }
  });

  it('uses a constant number of full parses for repeated Obsidian comments', async () => {
    const parse = vi.mocked(micromark.parse);
    const file = 'repeated-comments.md';
    const vault = manager();
    try {
      const openings = ['Paragraph', '"Quotation"', '(Parenthetical)', '— Dash', '[Link](/example)'];
      for (const count of [100, 200, 400]) {
        const fence = '~~~text\n%%\n## Literal heading\n~~~';
        const body = Array.from({ length: count }, (_, line) => {
          const indent = line % 4;
          const separation = indent === 3 ? '' : ' ';
          return `${' '.repeat(indent)}%% editorial note %%${separation}${openings[line % openings.length]} ${line} stays visible.\n\n`;
        }).join('');
        await write(file, '## Current\n\n' + body + '## Next\nTail\n');
        parse.mockClear();
        expect((await vault.listHeadings(file)).headings.map(heading => heading.text)).toEqual(['Current', 'Next']);
        expect(parse).toHaveBeenCalledTimes(2);

        for (const separation of ['\n', '\n\n']) {
          const tasks = Array.from({ length: count }, (_, line) =>
            `%% editor %% - [${line % 2 ? 'x' : ' '}] Task ${line} stays visible.`
          ).join(separation);
          await write(file, '## Current\n\n' + tasks + '\n\n' + fence + '\n\n## Next\nTail\n');
          parse.mockClear();
          expect((await vault.listHeadings(file)).headings.map(heading => heading.text)).toEqual(['Current', 'Next']);
          expect(parse.mock.calls.length).toBeLessThanOrEqual(3);
          expect((await vault.readSection(file, 'Current')).content).toBe(tasks + '\n\n' + fence);
          expect((await vault.readSection(file, 'Next')).content).toBe('Tail');
        }
      }
    } finally {
      parse.mockClear();
    }
  });

  it.each([
    ...[0, 1, 2, 3].map(spaces => [
      `blank-separated paragraphs and ${spaces} leading spaces`,
      line => `Paragraph ${line}. A short paragraph about the project.\n\n${' '.repeat(spaces)}%% editorial note %%`,
    ]),
    ['quoted paragraphs', line => `"Paragraph ${line}. A short paragraph about the project."\n\n%% editorial note %%`],
    ['year-starting paragraphs', line => `2026 was the year of project update ${line}.\n\n%% editorial note %%`],
    ['prose after the annotation', line => `%% editorial note %%\nParagraph ${line}. A short paragraph about the project.`],
    ['prose after an indented annotation', line => `  %% editorial note %%\nParagraph ${line}. A short paragraph about the project.`],
  ])('bounds full parses for standalone comments with %s', async (_shape, row) => {
    const parse = vi.mocked(micromark.parse);
    const file = 'standalone-comments.md';
    const vault = manager();
    const fence = '```text\n%%\n## Code example\n```';
    try {
      for (const count of [100, 200, 400]) {
        const annotated = Array.from({ length: count }, (_, line) => row(line)).join('\n\n');
        for (const eol of ['\n', '\r\n']) {
          for (const withFence of [false, true]) {
            const section = (withFence ? annotated + '\n\n' + fence : annotated).replaceAll('\n', eol);
            await write(file, ['## Current', '', section, '', '## Next', 'End.', ''].join(eol));
            parse.mockClear();
            expect((await vault.listHeadings(file)).headings.map(heading => heading.text)).toEqual(['Current', 'Next']);
            expect(parse.mock.calls.length).toBeLessThanOrEqual(withFence ? 3 : 2);
            expect((await vault.readSection(file, 'Current')).content).toBe(section.trimStart());
            expect((await vault.readSection(file, 'Next')).content).toBe('End.');
          }
        }
      }
    } finally {
      parse.mockClear();
    }
  });

  it('keeps a closing comment delimiter paired when its line also contains the next heading', async () => {
    const file = 'comment-closer.md';
    const commentAndTail = '%%\n```\n## Hidden\n%% ## Next\n\n%%\n## Also hidden\n%%\n\n## Last\nTail\n';
    await write(file, '## Current\nOriginal.\n\n' + commentAndTail);
    const vault = manager();
    expect((await vault.listHeadings(file)).headings.map(heading => heading.text)).toEqual(['Current', 'Next', 'Last']);
    await vault.replaceSection(file, 'Current', 'Updated.');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe('## Current\nUpdated.\n\n' + commentAndTail);
  });

  it('keeps an unclosed block comment hidden through the end of the note', async () => {
    const file = 'comment-eof.md';
    const original = '## Current\nOriginal.\n\n%%\n## Hidden\nTail\n';
    await write(file, original);
    const vault = manager();
    expect((await vault.listHeadings(file)).headings.map(heading => heading.text)).toEqual(['Current']);
    await expect(vault.replaceSection(file, 'Hidden', 'Wrong.')).rejects.toThrow(/not found/);
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(original);
  });

  it.each(['appendToSection', 'replaceSection'])('locates Setext titles after reference definitions during %s', async method => {
    const file = 'setext-references.md';
    const reference = '[ref]:\r\n  /some-url\r\n  "An optional title"\r\n[other]: /other-url\r\n';
    const heading = 'Sibling\r\n-------\r\n';
    const first = reference + heading + 'First sibling.\r\n';
    const duplicate = first + '\r\n## Sibling\r\nSecond sibling.\r\n';
    const vault = manager();
    await write(file, duplicate);
    expect((await vault.listHeadings(file)).headings).toEqual([
      { level: 2, text: 'Sibling', line: 5 },
      { level: 2, text: 'Sibling', line: 9 },
    ]);
    await expect(vault[method](file, 'Sibling', 'Wrong.')).rejects.toThrow(/lines 5, 9/);
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(duplicate);

    await write(file, first);
    await vault[method](file, 'Sibling', 'Updated.');
    const original = method === 'appendToSection' ? 'First sibling.\r\n\r\n' : '';
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(reference + heading + original + 'Updated.\r\n');
  });

  it('returns bounded miss suggestions and keeps the file byte-identical', async () => {
    const file = 'miss.md';
    const original = ['## ' + 'x'.repeat(3000), ...Array.from({ length: 80 }, (_, i) => `## Section ${i}`)].join('\n');
    await write(file, original);
    const error = await manager().replaceSection(file, 'missing', 'wrong').catch(e => e);
    expect(error.message).toMatch(/not found.*Available headings:.*list-headings/);
    expect(error.message.match(/\(line /g).length).toBeLessThanOrEqual(25);
    expect(error.message.length).toBeLessThan(1300);
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(original);
  });
});
