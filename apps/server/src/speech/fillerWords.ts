const UNIVERSAL_FILLER_WORDS = [
  "uh",
  "uhm",
  "umm",
  "uhh",
  "uhhh",
  "ehh",
  "ehm",
  "ahm",
  "hmm",
  "hm",
  "mmm",
  "хм",
  "ммм",
] as const;

const LANGUAGE_FILLER_WORDS: Readonly<Record<string, readonly string[]>> = {
  en: ["um", "eh"],
  de: ["äh", "ähm"],
  fr: ["euh"],
};

// "Ah" that opens a sentence is an interjection ("Ah, I see"); inside one it is a hesitation.
const LANGUAGE_MID_SENTENCE_FILLER_WORDS: Readonly<Record<string, readonly string[]>> = {
  en: ["ah"],
};
const NOT_SENTENCE_START = "(?<!(?:^|[.!?\\n])[\\s\"'“‘(\\[]*)";

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const WORD_CHARACTER = "[\\p{L}\\p{M}\\p{N}_]";
const FILLER_REGEX_CACHE_MAX = 64;
const fillerRegexCache = new Map<string, RegExp>();

function getFillerPattern(baseLanguage: string | undefined, cuePattern: string | undefined) {
  const key = `${baseLanguage ?? ""}\0${cuePattern ?? ""}`;
  let pattern = fillerRegexCache.get(key);
  if (!pattern) {
    const words = [
      ...UNIVERSAL_FILLER_WORDS,
      ...(baseLanguage ? (LANGUAGE_FILLER_WORDS[baseLanguage] ?? []) : []),
    ];
    const midSentence = baseLanguage
      ? (LANGUAGE_MID_SENTENCE_FILLER_WORDS[baseLanguage] ?? [])
      : [];
    const fillers = [
      ...words.map(escapeRegex),
      ...(midSentence.length > 0
        ? [`${NOT_SENTENCE_START}(?:${midSentence.map(escapeRegex).join("|")})`]
        : []),
    ];
    pattern = new RegExp(
      `(?<!${WORD_CHARACTER})(?:(${cuePattern || "(?!)"})(?!${WORD_CHARACTER})|(?:${fillers.join("|")})(?!${WORD_CHARACTER})[,.]?)`,
      "giu",
    );
    if (fillerRegexCache.size >= FILLER_REGEX_CACHE_MAX) fillerRegexCache.clear();
    fillerRegexCache.set(key, pattern);
  }
  pattern.lastIndex = 0;
  return pattern;
}

export function removeSpeechFillerWords(
  text: string,
  language?: string,
  correctionCue?: string,
): string {
  const baseLanguage = language?.split(/[-_]/, 1)[0]?.toLowerCase();
  const cuePattern = correctionCue?.trim().split(/\s+/).map(escapeRegex).join("\\s+");
  const pattern = getFillerPattern(baseLanguage, cuePattern);
  const filtered = text.replace(pattern, (_match, cue: string | undefined) => cue ?? "");
  return filtered
    .replace(/[^\S\r\n]{2,}/g, " ")
    .replace(/[^\S\r\n]*([\r\n])[^\S\r\n]*/g, "$1")
    .trim();
}
