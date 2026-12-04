export function escapedMarkdownAt(text: string, offset: number): boolean {
  let preceding = offset - 1;
  while (preceding >= 0 && text[preceding] === '\\') preceding--;
  return (offset - preceding - 1) % 2 !== 0;
}

export function isThematicBreak(line: string): boolean {
  return /^ {0,3}(?:\*(?:[ \t]*\*){2,}|-(?:[ \t]*-){2,}|_(?:[ \t]*_){2,})[ \t]*$/.test(line);
}
