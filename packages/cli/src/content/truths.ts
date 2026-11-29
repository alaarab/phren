const TEMPORARY_WORDING = /\b(?:today|tonight|tomorrow|yesterday|for\s+now|for\s+the\s+time\s+being|until|temporar(?:y|ily)|supersedes?|(?:this|next|last)\s+(?:week|month|quarter|year))\b/i;
const NUMERIC_DATE = /\b(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})\b/;
const MONTH = "Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?";
const WORD_DATE = new RegExp(`\\b(?:(?:${MONTH})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTH}))\\b`, "i");

export function looksTemporary(text: string): boolean {
  return TEMPORARY_WORDING.test(text) || NUMERIC_DATE.test(text) || WORD_DATE.test(text);
}
