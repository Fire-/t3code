/**
 * Droid flattens a model's bold-header thinking sections into one block; both the live mapper
 * and the importer find them again here. Gemini puts a header on its own line after a blank
 * line; Droid joins OpenAI summary parts with no separator, so theirs ends a line (`Done.**B**`).
 */

const BOLD_HEADER_LINE = /^\*\*[^*\n]+\*\*$/u;

/** A bold phrase ending its line, right after a sentence end. */
const GLUED_HEADER = /(?<=[.!?…)"'”’])\*\*[^*\n]+\*\*[ \t]*$/u;

/** The tail of an unfinished line that could still grow into a glued header. */
const GLUED_HEADER_SO_FAR = /(?<=[.!?…)"'”’])(?:\*\*?|\*\*[^*\n]+\*{0,2}[ \t]*)$/u;

/** The line from `start` to `end` is a section header: nothing on it but a bold phrase. */
const isHeaderLine = (text: string, start: number, end: number): boolean =>
  BOLD_HEADER_LINE.test(text.slice(start, end).trim());

/**
 * Whether an unfinished line could still grow into a header: bare `*`s, an unclosed bold
 * title, or a closed one waiting for the rest of its trailing spaces.
 */
const headerLineSoFar = (line: string): boolean => {
  const trimmed = line.replace(/^[ \t]+/u, "");
  return (
    trimmed.length === 0 ||
    /^\*{1,2}$/u.test(trimmed) ||
    /^\*\*[^*\n]*\*?$/u.test(trimmed) ||
    /^\*\*[^*\n]+\*\*[ \t]*$/u.test(trimmed)
  );
};

/** Where the unfinished line starting at `lineStart` stops being safe to commit. */
const heldBackFrom = (text: string, lineStart: number): number => {
  const line = text.slice(lineStart);
  if (headerLineSoFar(line)) return lineStart;
  const glued = GLUED_HEADER_SO_FAR.exec(line);
  return glued ? lineStart + glued.index : text.length;
};

export interface ThoughtSectionBounds {
  /** Where each section starts; the first entry is always 0, header or not. */
  readonly starts: ReadonlyArray<number>;
  /**
   * Where the text is committed: the block's length, or the start of a trailing line held
   * back because it could still turn out to be the next section's header.
   */
  readonly committedEnd: number;
}

/**
 * A header line only opens a section at the block start or directly after a blank line; a
 * glued header opens one where its `**` starts. Either counts only once its line is complete.
 * While streaming (`final` false), a trailing line that could still become a header is held
 * back past `committedEnd` instead.
 */
export function thoughtSectionBounds(text: string, final: boolean): ThoughtSectionBounds {
  const starts: Array<number> = [0];
  let previousBlank = true;
  let lineStart = 0;
  while (lineStart < text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const lineComplete = newline !== -1 || final;
    if (lineComplete) {
      if (lineStart > 0 && previousBlank && isHeaderLine(text, lineStart, lineEnd)) {
        starts.push(lineStart);
      } else {
        const glued = GLUED_HEADER.exec(text.slice(lineStart, lineEnd));
        if (glued) starts.push(lineStart + glued.index);
      }
    }
    if (newline === -1) {
      return { starts, committedEnd: final ? text.length : heldBackFrom(text, lineStart) };
    }
    previousBlank = text.slice(lineStart, lineEnd).trim() === "";
    lineStart = newline + 1;
  }
  return { starts, committedEnd: text.length };
}

/** A finished thinking block split into its sections; each keeps its own header line. */
export function splitThoughtSections(text: string): ReadonlyArray<string> {
  const { starts } = thoughtSectionBounds(text, true);
  return starts.map((start, index) => text.slice(start, starts[index + 1] ?? text.length));
}
