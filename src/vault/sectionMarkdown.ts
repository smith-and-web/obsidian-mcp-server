import { parse, postprocess, preprocess } from 'micromark';
import { escapedMarkdownAt, isThematicBreak } from './markdownCode.js';

interface Span {
  start: number;
  end: number;
}

const literalTokens = new Set([
  'codeFenced',
  'codeIndented',
  'codeText',
  'htmlFlow',
  'htmlText',
  'definition',
]);
const containers = new Set(['blockQuote', 'listOrdered', 'listUnordered']);

function events(source: string) {
  return postprocess(
    parse()
      .document()
      .write(preprocess()(source, undefined, true))
  );
}

function markdownSpans(tokens: ReturnType<typeof events>, original = (offset: number) => offset) {
  const literals: Span[] = [];
  const rootParagraphStarts = new Set<number>();
  let depth = 0;
  for (const [event, token] of tokens) {
    if (containers.has(token.type)) depth += event === 'enter' ? 1 : -1;
    if (event !== 'enter') continue;
    if (literalTokens.has(token.type)) {
      literals.push({
        start: original(token.start.offset),
        end: original(token.end.offset - 1) + 1,
      });
    } else if (token.type === 'paragraph' && depth === 0) {
      rootParagraphStarts.add(original(token.start.offset));
    }
  }
  return { literals, rootParagraphStarts };
}

/** Remove hidden text while keeping line numbers and a translation for retained characters. */
function project(source: string, comments: Span[]) {
  const parts: string[] = [];
  const runs: { projected: number; source: number }[] = [];
  let size = 0;
  let cursor = 0;
  function keep(from: number, to: number) {
    if (from === to) return;
    parts.push(source.slice(from, to));
    runs.push({ projected: size, source: from });
    size += to - from;
  }
  for (const { start, end } of comments) {
    keep(cursor, start);
    for (
      let newline = source.indexOf('\n', start);
      newline !== -1 && newline < end;
      newline = source.indexOf('\n', newline + 1)
    ) {
      keep(newline, newline + 1);
    }
    cursor = end;
  }
  keep(cursor, source.length);
  return {
    text: parts.join(''),
    original(offset: number): number {
      if (offset >= size) return source.length;
      let lower = 0;
      let upper = runs.length;
      while (lower + 1 < upper) {
        const middle = lower + Math.floor((upper - lower) / 2);
        if (runs[middle].projected <= offset) lower = middle;
        else upper = middle;
      }
      return runs[lower].source + offset - runs[lower].projected;
    },
  };
}

function unescapedMarker(source: string, from: number): number {
  let marker = source.indexOf('%%', from);
  while (marker !== -1 && escapedMarkdownAt(source, marker)) {
    marker = source.indexOf('%%', marker + 2);
  }
  return marker;
}

const htmlOpening = /^(?:<!--|<\?|<![A-Z]|<!\[CDATA\[|<\/?[A-Za-z][A-Za-z0-9-]*(?=[ \t/>]|$))/;

function blockOpening(line: string): string | undefined {
  if (/^(?: {4}| {0,3}\t)\s*\S/.test(line)) return 'indented code';
  // For literal blocks, the full opening line matters. For example, an apparent
  // backtick fence is invalid if its info string contains another backtick.
  // Check just this line with the tokenizer before doing a full-note refresh.
  if (/^ {0,3}(?:`{3,}|~{3,}|<)/.test(line)) {
    for (const [event, token] of events(line)) {
      if (event !== 'enter') continue;
      if (token.type === 'codeFencedFenceSequence')
        return line.slice(token.start.offset, token.end.offset);
      if (token.type === 'htmlFlow') return line.trimStart().match(htmlOpening)?.[0] ?? 'html';
    }
  }
  const leading = line.match(
    /^ {0,3}(?:>|#{1,6}(?:[ \t]|$)|(?:[-+*]|[0-9]{1,9}[.)])(?:[ \t]|$))/
  )?.[0];
  if (leading) return leading;
  const special = line.match(/^ {0,3}(?:(?:=+|-+)[ \t]*$|\[(?:\\.|[^\]\\])*(?:\]:|$))/)?.[0];
  if (special) return special;
  if (isThematicBreak(line)) return line;
  return undefined;
}

function changesMarkdownSyntax(prefix: string, tail: string, originalTail: string): boolean {
  if (blockOpening(prefix + tail) !== blockOpening(prefix + originalTail)) return true;
  if (prefix.endsWith('`') && tail.startsWith('`')) return true;
  const tag = prefix.lastIndexOf('<');
  return tag > prefix.lastIndexOf('>') && htmlOpening.test(prefix.slice(tag) + tail);
}

// A flat task row in this form has a single comment and no code or HTML delimiters.
const annotatedTaskRow = /^%%[^%<`]*%% {0,3}[-+*] {1,4}\[[ xX]\][ \t]+[^%<`]*\r?$/;
const blankLine = /^[ \t]*\r?$/;

function isolatesFollowingProse(source: string, lineStart: number, lineEnd: number): boolean {
  if (lineStart === 0 || lineEnd === -1) return false;
  const previousStart = lineStart > 1 ? source.lastIndexOf('\n', lineStart - 2) + 1 : 0;
  if (!blankLine.test(source.slice(previousStart, lineStart - 1))) return false;

  const blanks = /(?:[ \t]*\r?\n)*/y;
  blanks.lastIndex = lineEnd + 1;
  blanks.exec(source);
  const nextStart = blanks.lastIndex;
  const nextEnd = source.indexOf('\n', nextStart);
  const nextLine = source.slice(nextStart, nextEnd === -1 ? undefined : nextEnd).replace(/\r$/, '');

  // Indentation can continue a container. HTML and fence openers can change the
  // interpretation of following lines, so keep the full check for those too.
  if (/^(?:[ \t<]|`{3,}|~{3,})/.test(nextLine) || blockOpening(nextLine) !== undefined)
    return false;

  // With no intervening blank, inline constructs started inside the comment
  // could extend into the prose even if the next line starts no block.
  return nextStart > lineEnd + 1 || !/[<\[`\\]/.test(source.slice(lineStart, lineEnd));
}

function obsidianComments(source: string, tokens: ReturnType<typeof events>): Span[] {
  const comments: Span[] = [];
  let { literals, rootParagraphStarts } = markdownSpans(tokens);
  let index = 0;
  let cursor = 0;
  let lineStart = 0;
  let lineEnd = source.indexOf('\n');
  let lastPrefix = '';
  let pendingTaskEnd: number | undefined;
  function refreshLiterals() {
    const visible = project(source, comments);
    ({ literals, rootParagraphStarts } = markdownSpans(events(visible.text), visible.original));
    index = 0;
    pendingTaskEnd = undefined;
  }
  for (
    let start = unescapedMarker(source, cursor);
    start !== -1;
    start = unescapedMarker(source, cursor)
  ) {
    cursor = start + 2;
    while (lineEnd !== -1 && lineEnd < start) {
      lineStart = lineEnd + 1;
      lineEnd = source.indexOf('\n', lineStart);
    }
    const block = start === lineStart;
    const taskRow =
      block && annotatedTaskRow.test(source.slice(lineStart, lineEnd === -1 ? undefined : lineEnd));
    // Flat task rows separated only by line breaks or blanks can share one
    // refresh. Resolve any other marker against the projected Markdown.
    if (
      pendingTaskEnd !== undefined &&
      (!taskRow || source.slice(pendingTaskEnd, lineStart).trim())
    )
      refreshLiterals();
    while (index < literals.length && literals[index].end <= start) index++;
    if (pendingTaskEnd !== undefined && literals[index]?.start <= start) {
      refreshLiterals();
      while (index < literals.length && literals[index].end <= start) index++;
    }
    if (literals[index]?.start <= start) continue;
    const close = unescapedMarker(source, cursor);
    if (!block && (close === -1 || (lineEnd !== -1 && close > lineEnd))) continue;

    const end = close === -1 ? source.length : close + 2;
    const previous = comments.at(-1);
    const previousOnLine = previous && previous.end >= lineStart;
    const gap = source.slice(previousOnLine ? previous.end : lineStart, start);
    const sameLine = lineEnd === -1 || end <= lineEnd;
    lastPrefix = sameLine ? (previousOnLine ? lastPrefix : '') + gap : '';
    comments.push({ start, end });
    cursor = end;
    if (source.indexOf('%%', cursor) === -1) break;

    // Recheck if removal cuts across a literal span, joins a delimiter, or
    // ends a paragraph by exposing a blank line before the following block.
    let crossing = false;
    for (; index < literals.length && literals[index].start < end; index++) {
      if (literals[index].end > end) crossing = true;
    }
    const closingLineEnd = sameLine ? lineEnd : source.indexOf('\n', end);
    const limit = closingLineEnd === -1 ? source.length : closingLineEnd;
    const tail = source.slice(end, limit);
    if (!crossing && taskRow && sameLine) {
      pendingTaskEnd = limit;
      continue;
    }
    // The tokenizer distinguishes optional root indentation from indentation
    // that keeps a paragraph inside a list or block quote.
    const rootComment = block || rootParagraphStarts.has(start);
    if (
      crossing ||
      !sameLine ||
      (blankLine.test(lastPrefix + tail) &&
        (!rootComment || !isolatesFollowingProse(source, lineStart, lineEnd))) ||
      changesMarkdownSyntax(lastPrefix, tail, source.slice(start, limit))
    ) {
      refreshLiterals();
    }
  }
  return comments;
}

/** Return exact lines for top-level headings after removing Obsidian comments. */
export function sectionHeadingBlocks(source: string) {
  const original = events(source);
  const comments = source.includes('%%') ? obsidianComments(source, original) : [];
  const projection = comments.length ? project(source, comments) : undefined;
  const visible = projection?.text ?? source;
  const tokens = comments.length ? events(visible) : original;
  const lines = visible.split('\n');
  const offsets = [0, ...Array.from(source.matchAll(/\n/g), match => match.index + 1)];
  const headings = [];
  let depth = 0;
  let comment = 0;
  let titleLine = 0;
  for (const [event, token] of tokens) {
    if (containers.has(token.type)) depth += event === 'enter' ? 1 : -1;
    if (depth) continue;
    if (event === 'enter' && token.type === 'setextHeadingText') titleLine = token.start.line;
    if (event !== 'exit' || (token.type !== 'atxHeading' && token.type !== 'setextHeading'))
      continue;

    const atx = token.type === 'atxHeading';
    let boundary = token.start.line;
    const start = offsets[boundary - 1];
    while (comment < comments.length && comments[comment].end <= start) comment++;
    const preceding = comments[comment];
    // When a closing delimiter shares a line with the next heading, leave the
    // complete comment with that heading. Retaining just the close opens a new comment.
    if (preceding?.start < start) {
      while (offsets[boundary - 1] > preceding.start) boundary--;
    }
    const first = atx ? token.start.line : titleLine;
    const last = token.end.line;
    const raw = lines[first - 1].trim();
    const prefix = atx ? raw.match(/^#+/)![0] : '';
    const text = atx
      ? raw.slice(prefix.length).trim()
      : lines
          .slice(first - 1, last - 1)
          .map(line => line.trim())
          .join(' ');
    // Literal selectors use the original ATX line starting at the heading marker,
    // while bare selectors and the outline use the comment-stripped title.
    const heading = atx
      ? source
          .slice(projection?.original(token.start.offset) ?? token.start.offset, offsets[first])
          .trimEnd()
      : text;
    headings.push({
      heading,
      text,
      level: atx ? prefix.length : lines[last - 1].trimStart().startsWith('=') ? 1 : 2,
      line: first,
      boundary,
      endLine: last,
    });
  }
  return headings;
}
