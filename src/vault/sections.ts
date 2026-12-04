import { sectionHeadingBlocks } from './sectionMarkdown.js';

interface MarkdownHeading {
  heading: string;
  text: string;
  level: number;
  line: number;
  offset: number;
  end: number;
}

export function markdownHeadings(content: string): MarkdownHeading[] {
  const eol = /\r\n|\r|\n/g;
  const lines = content.split(eol);
  const offsets = [0, ...Array.from(content.matchAll(eol), match => match.index + match[0].length)];
  const frontmatterEnd = /^\uFEFF?---$/.test(lines[0])
    ? lines.findIndex((line, index) => index > 0 && /^---[ \t]*$/.test(line))
    : -1;
  const markdown = lines
    .slice(frontmatterEnd + 1)
    .join('\n')
    .replace(/^\uFEFF/, '');
  // Keep ranges in the original document so a write never reserializes surrounding Markdown.
  return sectionHeadingBlocks(markdown).map(({ boundary, endLine, line, ...heading }) => {
    const end = frontmatterEnd + endLine;
    return {
      ...heading,
      line: frontmatterEnd + line + 1,
      offset: offsets[frontmatterEnd + boundary],
      end: offsets[end] + lines[end].length,
    };
  });
}

export function sectionRange(
  content: string,
  heading: string,
  notePath: string,
  mode: 'read' | 'write' = 'read'
): { start: number; end: number } {
  const headings = markdownHeadings(content);
  const literal = /^#{1,6}(?:[ \t]|$)/.test(heading.trim());
  const requested = heading.trim();
  const matches = headings.filter(
    candidate =>
      (literal
        ? candidate.heading
        : mode === 'write'
          ? candidate.text.replace(/[ \t]+#+$/, '')
          : candidate.text) === requested
  );
  if (matches.length > 1 && (mode === 'write' || !literal)) {
    if (mode === 'read') {
      const choices = matches.map(match => `"${match.heading}" (line ${match.line})`).join(', ');
      throw new Error(`Heading "${heading}" is ambiguous in ${notePath}: ${choices}`);
    }
    const lines = matches.map(candidate => candidate.line).join(', ');
    const duplicates = new Set(matches.map(candidate => candidate.heading)).size < matches.length;
    const hint = duplicates
      ? 'Disambiguate the document or use a targeted edit; the same literal heading is ambiguous.'
      : 'Use a unique literal heading including its # prefix.';
    throw new Error(`Heading "${heading}" is ambiguous in ${notePath} at lines ${lines}. ${hint}`);
  }
  if (!matches.length) {
    const message = `Heading "${heading}" not found in ${notePath}`;
    if (mode === 'read') throw new Error(message);
    const suggestions: string[] = [];
    let remaining = 1200;
    for (const candidate of headings) {
      if (suggestions.length === 25) break;
      const suggestion = `${JSON.stringify(candidate.heading)} (line ${candidate.line})`;
      if (suggestion.length + 2 > remaining) continue;
      suggestions.push(suggestion);
      remaining -= suggestion.length + 2;
    }
    const hint = suggestions.length ? ` Available headings: ${suggestions.join(', ')}.` : '';
    throw new Error(`${message}.${hint} See list-headings for the full outline.`);
  }
  const index = headings.indexOf(matches[0]);
  const current = headings[index];
  const next = headings.slice(index + 1).find(candidate => candidate.level <= current.level);
  return { start: current.end, end: next?.offset ?? content.length };
}

const leadingBlankLines = /^(?:[ \t]*\r?\n)+/;
const trailingBlankLines = /(?:\r?\n[ \t]*)+$/;
const listItem = /^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;

function endsWithListItem(body: string): boolean {
  const lines = body.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index--) {
    if (listItem.test(lines[index])) return true;
    if (!/^(?: {2}|\t)[ \t]*\S/.test(lines[index])) return false;
  }
  return false;
}

export function writeSection(
  document: string,
  range: { start: number; end: number },
  content: string,
  mode: 'append' | 'replace'
): string {
  const eol = document.match(/\r?\n/)?.[0] ?? '\n';
  const body = document.slice(range.start, range.end);
  const existing = body.replace(trailingBlankLines, '');
  const incoming = content
    .replace(leadingBlankLines, '')
    .replace(trailingBlankLines, '')
    .replace(/\r?\n/g, eol);
  if (mode === 'append' && !incoming.trim()) return document;

  const trailing = body.slice(existing.length);
  const hasNextHeading = range.end < document.length;
  const suffix =
    hasNextHeading && (trailing.match(/\n/g)?.length ?? 0) < 2 ? eol + eol : trailing || eol;

  let updatedBody = '';
  if (incoming.trim()) {
    if (mode === 'append' && existing) {
      // A new list item extends the existing list. Other content starts a new block.
      const separator = endsWithListItem(existing) && listItem.test(incoming) ? eol : eol + eol;
      updatedBody = existing + separator + incoming;
    } else {
      const leading = existing.match(leadingBlankLines)?.[0] ?? eol;
      updatedBody = leading + incoming;
    }
  }

  return document.slice(0, range.start) + updatedBody + suffix + document.slice(range.end);
}
