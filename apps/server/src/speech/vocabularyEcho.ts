const MIN_ECHO_RUN = 5;

export interface VocabularyEcho {
  readonly runLength: number;
  readonly vocabularySize: number;
  readonly streamedWords: number;
  readonly finalPassWords: number;
}

const words = (text: string) =>
  text
    .split(/\s+/u)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLocaleLowerCase())
    .filter((word) => word.length > 0);

// Qwen3-ASR can answer with its vocabulary prompt: the terms come back in list order after
// (or instead of) the speech. A spoken list of those terms is also heard by the streaming model,
// so a run only counts as an echo when it makes the final pass longer than the streamed text.
export function detectVocabularyEcho(
  streamed: string,
  finalPass: string,
  vocabulary: ReadonlyArray<string>,
): VocabularyEcho | undefined {
  const terms = vocabulary.map(words);
  const finalWords = words(finalPass);
  const streamedWords = words(streamed);
  let run = { length: 0, words: 0, last: -1 };
  let longest = run;
  for (let index = 0; index < finalWords.length;) {
    let match = -1;
    terms.forEach((term, termIndex) => {
      if (term.length === 0 || (match >= 0 && term.length <= terms[match]!.length)) return;
      if (term.every((word, offset) => finalWords[index + offset] === word)) match = termIndex;
    });
    if (match < 0) {
      run = { length: 0, words: 0, last: -1 };
      index += 1;
      continue;
    }
    const size = terms[match]!.length;
    run =
      match > run.last
        ? { length: run.length + 1, words: run.words + size, last: match }
        : { length: 1, words: size, last: match };
    if (run.length > longest.length) longest = run;
    index += size;
  }
  const echoed =
    longest.length >= MIN_ECHO_RUN && finalWords.length - streamedWords.length >= longest.words / 2;
  return echoed
    ? {
        runLength: longest.length,
        vocabularySize: vocabulary.length,
        streamedWords: streamedWords.length,
        finalPassWords: finalWords.length,
      }
    : undefined;
}
