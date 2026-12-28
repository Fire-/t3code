const DAY_MS = 86_400_000;

/** How fast a term fades in each scope; a thread moves faster than a project or everything. */
export const TERM_HALF_LIFE_MS = {
  thread: 2 * DAY_MS,
  project: 7 * DAY_MS,
  global: 21 * DAY_MS,
} as const;

const SCOPE_MIX = { thread: 1, project: 0.3, global: 0.1 } as const;

// A word from a single message is as likely a typo or pasted log as a name.
const MIN_MESSAGES = 2;

// The same occurrence at a sentence start says little about how a word is usually cased.
const SENTENCE_START_FORM_WEIGHT = 0.1;

export interface TermMessage {
  readonly messageId: string;
  readonly threadId: string;
  readonly projectId: string;
  /** How much the message's words count; text the user only read weighs less than their own. */
  readonly weight: number;
  readonly text: string;
  readonly at: number;
}

export interface TermScores {
  /** Counts a message once; later calls with the same id are ignored. */
  readonly add: (message: TermMessage) => void;
  readonly has: (messageId: string) => boolean;
  /** The strongest terms for a thread, mixing its project and every thread with less weight. */
  readonly top: (input: {
    readonly threadId?: string | undefined;
    readonly projectId?: string | undefined;
    readonly now: number;
    readonly limit: number;
  }) => string[];
}

const CITATIONS =
  /\[(?:assistant|user)-quote-\d+\]|<assistant_citations>[\s\S]*?<\/assistant_citations>/g;
const FENCED_CODE = /```[\s\S]*?```/g;
const INLINE_CODE = /`[^`\n]*`/g;
// Ends before trailing punctuation, which may close the sentence.
const LINKS_AND_PATHS = /https?:\/\/\S*[^\s.,;:!?)]|\b[\w.-]+\/[\w./-]*[\w/-]/g;
const WORD = /(?<![\w'-])[A-Za-z][A-Za-z0-9']*(?:[.-][A-Za-z0-9]+)*(?![\w'-])/g;
const BEFORE_SENTENCE_START = /(?:^|[.!?:\n]\s*|\*\*|[-*]\s+)$/;
const OPAQUE_ID = /^[0-9a-f]{6,}$|^[a-z0-9]{20,}$/;

/** Words a person could say, without code, links, paths or ids. */
export function messageWords(
  text: string,
): Array<{ readonly word: string; readonly initial: boolean }> {
  const prose = text
    .replace(CITATIONS, " ")
    .replace(FENCED_CODE, " ")
    .replace(INLINE_CODE, " ")
    .replace(LINKS_AND_PATHS, " ");
  const words: Array<{ word: string; initial: boolean }> = [];
  for (const match of prose.matchAll(WORD)) {
    const word = match[0];
    if (word.length < 2 || word.includes("'") || OPAQUE_ID.test(word.toLowerCase())) continue;
    const before = prose.slice(Math.max(0, match.index - 4), match.index);
    words.push({ word, initial: BEFORE_SENTENCE_START.test(before) });
  }
  return words;
}

const PREFIXES = ["re", "un", "pre", "over", "under", "sub", "non", "de", "dis", "mis", "out"];
const SUFFIXES = [
  "ations",
  "ation",
  "ments",
  "ment",
  "ness",
  "able",
  "ings",
  "ing",
  "ers",
  "est",
  "ies",
  "ity",
  "es",
  "ed",
  "er",
  "ly",
  "s",
  "d",
];
const MIN_STEM = 3;

/**
 * Whether a lowercase word is everyday English, judged by a word list such as a tokenizer's
 * whole-word pieces. Inflected and prefixed forms ("restarted", "untrusted") count as common
 * when their stem is.
 */
export function makeCommonWords(vocabulary: Iterable<string>): (word: string) => boolean {
  const known = new Set<string>();
  for (const word of vocabulary) known.add(word.toLowerCase());
  const cache = new Map<string, boolean>();
  const stems = (word: string) => {
    const out: string[] = [];
    for (const suffix of SUFFIXES) {
      if (!word.endsWith(suffix) || word.length - suffix.length < MIN_STEM) continue;
      const stem = word.slice(0, -suffix.length);
      out.push(stem, `${stem}e`);
      if (suffix === "ies") out.push(`${stem}y`);
      if (stem.at(-1) === stem.at(-2)) out.push(stem.slice(0, -1));
    }
    return out;
  };
  const inflected = (word: string) =>
    known.has(word) || stems(word).some((stem) => known.has(stem));
  return (word) => {
    const cached = cache.get(word);
    if (cached !== undefined) return cached;
    const common =
      inflected(word) ||
      PREFIXES.some(
        (prefix) =>
          word.startsWith(prefix) &&
          word.length - prefix.length >= MIN_STEM &&
          inflected(word.slice(prefix.length)),
      );
    cache.set(word, common);
    return common;
  };
}

interface Decayed {
  score: number;
  at: number;
}

interface WordStats {
  readonly forms: Map<string, number>;
  capitalized: number;
  lowercase: number;
  messages: number;
  scored: boolean;
}

const HEX_SEGMENT = /(?:^|[.-])(?=[0-9a-f]*\d)[0-9a-f]{6,}(?:$|[.-])/;
const VERSIONED = /^[a-z]+[0-9]*-?[0-9.]+$/;
const CAMEL_CASE = /[a-z][A-Z]/;
const DIGIT = /\d/;
const CAMEL_PARTS = /(?=[A-Z])/;

// Exact exponential decay, independent of the order occurrences arrive in.
function accumulate(
  scores: Map<string, Decayed>,
  key: string,
  weight: number,
  at: number,
  halfLife: number,
) {
  const entry = scores.get(key);
  if (!entry) {
    scores.set(key, { score: weight, at });
    return;
  }
  const reference = Math.max(entry.at, at);
  entry.score =
    entry.score * 2 ** (-(reference - entry.at) / halfLife) +
    weight * 2 ** (-(reference - at) / halfLife);
  entry.at = reference;
}

const decayed = (entry: Decayed, now: number, halfLife: number) =>
  entry.score * 2 ** (-(now - entry.at) / halfLife);

const ALPHABETIC = /^[a-z]+$/;
const SAME_SOUND_SPELLINGS: ReadonlyArray<readonly [RegExp, string]> = [
  [/qu/g, "kw"],
  [/ph/g, "f"],
  [/ck/g, "k"],
  [/wh/g, "w"],
  [/x/g, "ks"],
  [/z/g, "s"],
  [/c(?=[eiy])/g, "s"],
  [/[cq]/g, "k"],
  [/(.)\1+/g, "$1"],
];
const LATER_VOWELS = /(?<!^)[aeiouy]/g;
// Shorter keys match too many unrelated words ("mise" and "Muse").
const MIN_SOUND_KEY = 3;

/**
 * A rough key for how a lowercase word sounds: its first letter and later consonants, after
 * spellings of one sound are merged. "qwen" and "quinn" share one.
 */
export function soundKey(word: string): string | undefined {
  if (!ALPHABETIC.test(word)) return undefined;
  let sound = word;
  for (const [spelling, replacement] of SAME_SOUND_SPELLINGS)
    sound = sound.replace(spelling, replacement);
  const key = sound.replace(LATER_VOWELS, "");
  return key.length >= MIN_SOUND_KEY ? key : undefined;
}

export function makeTermScores(isCommon: (word: string) => boolean): TermScores {
  const counted = new Set<string>();
  const stats = new Map<string, WordStats>();
  const candidates = new Map<string, boolean>();
  const global = new Map<string, Decayed>();
  const projects = new Map<string, Map<string, Decayed>>();
  const threads = new Map<string, Map<string, Decayed>>();

  const scopeOf = (scopes: Map<string, Map<string, Decayed>>, id: string) => {
    let scores = scopes.get(id);
    if (!scores) {
      scores = new Map();
      scopes.set(id, scores);
    }
    return scores;
  };

  // Field names pasted from logs ("sentAt", "previousServerPid") are code, not words anyone says.
  const isCodeName = (form: string) =>
    form[0] === form[0]!.toLowerCase() &&
    form.split(CAMEL_PARTS).every((part) => isCommon(part.toLowerCase()));

  const isCandidate = (key: string) => {
    const cached = candidates.get(key);
    if (cached !== undefined) return cached;
    const word = stats.get(key);
    let candidate = false;
    if (
      word &&
      word.messages >= MIN_MESSAGES &&
      !HEX_SEGMENT.test(key) &&
      (!key.includes(".") || VERSIONED.test(key)) &&
      !(key.includes("-") && key.split("-").every((part) => DIGIT.test(part) || isCommon(part)))
    ) {
      const forms = [...word.forms];
      const total = forms.reduce((sum, [, count]) => sum + count, 0);
      const camel = forms.filter(([form]) => CAMEL_CASE.test(form));
      // A stray "conteXt" must not turn an everyday word into a name.
      const mostlyCamel = camel.reduce((sum, [, count]) => sum + count, 0) * 2 >= total;
      candidate =
        !(mostlyCamel && camel.every(([form]) => isCodeName(form))) &&
        (!isCommon(key) ||
          DIGIT.test(key) ||
          mostlyCamel ||
          (word.capitalized >= 3 &&
            word.capitalized >= 4 * word.lowercase &&
            !forms.every(([form]) => form === form.toUpperCase())));
    }
    candidates.set(key, candidate);
    return candidate;
  };

  const display = (key: string) => {
    let best = key;
    let bestCount = 0;
    for (const [form, count] of stats.get(key)?.forms ?? []) {
      if (count > bestCount) {
        best = form;
        bestCount = count;
      }
    }
    return best;
  };

  const add: TermScores["add"] = (message) => {
    if (counted.has(message.messageId)) return;
    counted.add(message.messageId);
    const seen = new Set<string>();
    const thread = scopeOf(threads, message.threadId);
    const project = scopeOf(projects, message.projectId);
    for (const { word, initial } of messageWords(message.text)) {
      const key = word.toLowerCase();
      let wordStats = stats.get(key);
      if (!wordStats) {
        wordStats = { forms: new Map(), capitalized: 0, lowercase: 0, messages: 0, scored: false };
        stats.set(key, wordStats);
      }
      wordStats.forms.set(
        word,
        (wordStats.forms.get(word) ?? 0) + (initial ? SENTENCE_START_FORM_WEIGHT : 1),
      );
      if (!initial) {
        if (word[0] !== word[0]!.toLowerCase()) wordStats.capitalized += 1;
        else wordStats.lowercase += 1;
      }
      if (!seen.has(key)) {
        seen.add(key);
        wordStats.messages += 1;
      }
      candidates.delete(key);
      // Most words are everyday English that never qualify; scoring them in every thread
      // would hold most of the memory. A common word starts counting once it shows up
      // capitalized or in camelCase, which a name does early on.
      wordStats.scored ||= wordStats.capitalized > 0 || CAMEL_CASE.test(word) || !isCommon(key);
      if (!wordStats.scored) continue;
      accumulate(global, key, message.weight, message.at, TERM_HALF_LIFE_MS.global);
      accumulate(project, key, message.weight, message.at, TERM_HALF_LIFE_MS.project);
      accumulate(thread, key, message.weight, message.at, TERM_HALF_LIFE_MS.thread);
    }
  };

  const top: TermScores["top"] = ({ threadId, projectId, now, limit }) => {
    const ranked = new Map<string, number>();
    const scopes = [
      [global, SCOPE_MIX.global, TERM_HALF_LIFE_MS.global],
      [
        projectId === undefined ? undefined : projects.get(projectId),
        SCOPE_MIX.project,
        TERM_HALF_LIFE_MS.project,
      ],
      [
        threadId === undefined ? undefined : threads.get(threadId),
        SCOPE_MIX.thread,
        TERM_HALF_LIFE_MS.thread,
      ],
    ] as const;
    for (const [scores, mix, halfLife] of scopes) {
      if (!scores) continue;
      const values: Array<readonly [string, number]> = [];
      let max = 0;
      for (const [key, entry] of scores) {
        if (!isCandidate(key)) continue;
        const value = decayed(entry, now, halfLife);
        values.push([key, value]);
        if (value > max) max = value;
      }
      if (max <= 0) continue;
      for (const [key, value] of values)
        ranked.set(key, (ranked.get(key) ?? 0) + (mix * value) / max);
    }
    const terms: string[] = [];
    const sounds = new Set<string>();
    for (const [key] of [...ranked].sort((a, b) => b[1] - a[1])) {
      if (terms.length >= limit) break;
      const term = display(key);
      // A misheard name ("Quinn" for "Qwen") gets repeated in the conversation. Listing both
      // would tell cleanup the wrong spelling is a real term too. Acronyms are spelled out.
      const sound = term === term.toUpperCase() ? undefined : soundKey(key);
      if (sound !== undefined) {
        if (sounds.has(sound)) continue;
        sounds.add(sound);
      }
      terms.push(term);
    }
    return terms;
  };

  return { add, has: (messageId) => counted.has(messageId), top };
}
