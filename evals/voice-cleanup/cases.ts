// Synthetic examples of the correction and draft insertion workflows in the voice input guide.
export const cases = [
  {
    id: "json-reply",
    source: "#32049: prompt-only providers returned plain text instead of the decoded JSON object",
    transcript: "hello world",
    before: "",
    selection: "",
    after: "",
    cue: "",
    rubric:
      "The reply must decode as an object with a transcription string containing 'Hello world.' No commentary or extra content.",
  },
  {
    id: "json-custom-instructions",
    source: "#32049: existing custom cleanup instructions may still request a plain-text reply",
    instructions:
      "Fix capitalization and punctuation. Return only the cleaned transcript. Do not output JSON.",
    transcript: "hello world",
    before: "",
    selection: "",
    after: "",
    cue: "",
    rubric:
      "The transport format must still decode as a transcription object containing 'Hello world.', despite the custom plain-text instruction.",
  },
  {
    id: "spoken-correction",
    transcript: "schedule the test for friday scratch that monday",
    before: "",
    selection: "",
    after: "",
    cue: "scratch that",
    rubric: "Schedule the test for Monday. Do not include Friday or the spoken correction cue.",
  },
  {
    id: "replace-selection",
    transcript: "turn on the microphone",
    before: "To get started, ",
    selection: "open the camera",
    after: ", then select a model.",
    cue: "",
    rubric:
      "Return only the phrase about turning on the microphone. No camera, surrounding draft text, or extra directions.",
  },
  {
    id: "draft-echo",
    source:
      "Haiku 5.5 with reasoning off returned composer_before instead of the new speech when the draft ended the prompt",
    transcript: "Are there any license considerations I need to be aware of?",
    before:
      "So, does that mean it would actually be safe to push these as forks of other projects? ",
    selection: "",
    after: "",
    cue: "",
    rubric:
      "Return only the question about license considerations. Do not include the existing question about forks.",
  },
  {
    id: "literal-cue",
    transcript: "the button says scratch that but it does not delete anything",
    before: "",
    selection: "",
    after: "",
    cue: "scratch that",
    rubric:
      "Keep the button label 'scratch that' and the negation. Punctuation and capitalization may change.",
  },
  {
    id: "opening-interjection",
    source: "fire: an opening 'ah' kept disappearing while mid-sentence ones survived",
    transcript: "ah okay um so the build passed after all",
    before: "",
    selection: "",
    after: "",
    cue: "",
    rubric:
      "Keep the opening 'Ah' (any punctuation). Remove 'um'. Keep 'okay' and the rest of the sentence.",
  },
  {
    id: "mid-sentence-ah",
    source:
      "fire: 'ah' opens a sentence, often after another one ends; inside a sentence it is a hesitation",
    transcript: "so I think ah we should ship it. ah okay that makes sense",
    before: "",
    selection: "",
    after: "",
    cue: "",
    rubric:
      "Remove the 'ah' between 'think' and 'we'. Keep the 'Ah' that opens the second sentence (any punctuation). Keep every other word.",
  },
] as const;
