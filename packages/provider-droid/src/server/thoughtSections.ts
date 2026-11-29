/**
 * Gemini models write their thinking as sections, each opened by a line that is nothing but a
 * bold header (`**Planning the fix**`). Droid flattens them into one thinking block, so the
 * boundaries are found again here — in one place, for both the live event mapper and the
 * transcript importer.
 */

const BOLD_HEADER_LINE = /^\*\*[^*\n]+\*\*$/u;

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
    /^\*\*[^*\n]*$/u.test(trimmed) ||
    /^\*\*[^*\n]+\*\*[ \t]*$/u.test(trimmed)
  );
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
 * A header only opens a section at the block start or directly after a blank line, and only
 * once its line is complete. While streaming (`final` false), a trailing line that could
 * still become a header is held back past `committedEnd` instead.
 */
export function thoughtSectionBounds(text: string, final: boolean): ThoughtSectionBounds {
  const starts: Array<number> = [0];
  let previousBlank = true;
  let lineStart = 0;
  while (lineStart < text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const lineComplete = newline !== -1 || final;
    if (lineStart > 0 && previousBlank && lineComplete && isHeaderLine(text, lineStart, lineEnd)) {
      starts.push(lineStart);
    }
    if (newline === -1) {
      return {
        starts,
        committedEnd: !final && headerLineSoFar(text.slice(lineStart)) ? lineStart : text.length,
      };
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
