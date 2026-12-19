const quoteCue = (cue: string) => JSON.stringify(cue);

/** Builds the cleanup prompt: instructions, spelling terms, cited text, the draft around the insertion point, and the transcript. */
export function buildTranscriptionPostProcessingPrompt(
  instructions: string,
  transcript: string,
  draft: {
    readonly text: string;
    readonly selection: { readonly start: number; readonly end: number };
  },
  correctionCue = "",
  context: { readonly terms?: ReadonlyArray<string>; readonly citedText?: string | undefined } = {},
): string {
  const terms = context.terms ?? [];
  const citedText = context.citedText?.trim() ?? "";
  const cue = correctionCue.trim();
  const cueInstructions = cue
    ? `\n\nCorrection cue: ${quoteCue(cue)}. Only when this cue clearly marks a spoken self-correction, apply the correction the speaker made and omit the cue from the result. The correction may revise, add to, or retract earlier speech. Preserve everything else. If the cue is an intended part of the sentence, keep it. Use the surrounding context to decide; do not assume every occurrence is a correction.`
    : "";
  const termsBlock =
    terms.length > 0
      ? `\n\n<conversation_terms>\n${terms.join(", ")}\n</conversation_terms>\nNames and terms from the user's dictionary and recent conversations, for spelling only. Replace a transcript word with one of these only when it sounds the same or nearly the same and the sentence is clearly about that thing, such as a name that makes no sense as written. Keep every other word as transcribed, including words that merely resemble a term, and never add a term the speaker did not say.`
      : "";
  const citedBlock = citedText
    ? `\n\n<cited_text>\n${citedText}\n</cited_text>\nThe transcript is the user's comment on cited_text, a passage from the conversation. Use it like the draft to resolve names, terms, and references the speech plausibly matches. Do not copy its text into the result unless the speech says it.`
    : "";
  const cursor = Math.max(0, Math.min(draft.selection.start, draft.text.length));
  const selectionEnd = Math.max(cursor, Math.min(draft.selection.end, draft.text.length));
  const replacesSelection = selectionEnd > cursor;
  const placement = replacesSelection
    ? "The transcript will replace composer_selection between composer_before and composer_after. Use the selected text only as context for terminology and references; it will not remain in the draft. Do not preserve or copy it into the result unless the new speech itself says it."
    : "The transcript will be inserted at the cursor between composer_before and composer_after.";
  const selectionBlock = replacesSelection
    ? `\n<composer_selection>\n${draft.text.slice(cursor, selectionEnd)}\n</composer_selection>`
    : "";
  // The transcript comes last: with the draft as the final block, models without reasoning
  // (Haiku 5.5 with reasoning off) often return composer_before instead of the new speech.
  return `${instructions}${cueInstructions}${termsBlock}${citedBlock}

${placement} Use the composer draft and insertion position to resolve ambiguity and correct likely recognition errors in the transcript. The draft can clarify the topic, references, terminology, and how the new speech fits with nearby text. Prefer an interpretation supported by the draft when the speech plausibly matches it. Do not invent content, change clear speech, or include existing composer text in the result.
<composer_before>
${draft.text.slice(0, cursor)}
</composer_before>${selectionBlock}
<composer_after>
${draft.text.slice(selectionEnd)}
</composer_after>

Clean only the text inside <transcript>.
<transcript>
${transcript}
</transcript>`;
}

const MIN_ECHO_SENTENCE_WORDS = 4;

const lowercaseWords = (text: string) => text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Whether a cleanup result repeats a draft sentence the new speech did not say. Some models
 * return composer_before instead of the cleaned transcript. A sentence counts as said when at
 * least half of its words are in the transcript, so re-dictating draft text is not flagged.
 */
export function repeatsDraftText(result: string, transcript: string, draftText: string): boolean {
  const resultWords = ` ${lowercaseWords(result).join(" ")} `;
  const spoken = new Set(lowercaseWords(transcript));
  return draftText
    .split(/(?<=[.!?。！？])\s+|\n+/u)
    .map(lowercaseWords)
    .some(
      (words) =>
        words.length >= MIN_ECHO_SENTENCE_WORDS &&
        resultWords.includes(` ${words.join(" ")} `) &&
        words.filter((word) => spoken.has(word)).length * 2 < words.length,
    );
}
