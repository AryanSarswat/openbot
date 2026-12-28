import { zlibSync } from "fflate";
import { joinTranscriptText } from "./transcript-text";

export const REPEAT_COMPRESSION_RATIO = 2.4;
const SHORTEST_REPEAT_BYTES = 100;
const FEWEST_COPIES = 3;
const THREE_COPIES_IN_A_ROW = /(.{2,}?)\1{2,}/su;
const WORDS =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu;
const SENTENCE_END = /[.!?…。！？]\p{P}*$/u;
const PHRASE_END = /\p{P}$/u;
const REPEATED_LETTER_RUN = 10;
const REPEATED_LETTER_SHARE = 0.6;

interface TextRange {
  start: number;
  end: number;
}

interface Word extends TextRange {
  text: string;
  key: string;
}

interface WordRun {
  first: number;
  after: number;
  period: number;
}

export function withoutRepeatLoop(text: string): string {
  let rest = text;
  while (isRepeatLoop(rest)) {
    const repeat = repeatedText(rest);
    if (!repeat) return isMostlyOneRepeatedLetter(rest) ? "" : rest;
    rest = joinTranscriptText(rest.slice(0, repeat.start).trimEnd(), rest.slice(repeat.end).trimStart());
  }
  return rest;
}

function repeatedText(text: string): TextRange | null {
  const words = wordsOf(text);
  const repeatedWord = words.find((word) => isRepeatLoop(word.text)) ?? null;
  const run = longestRun(words);
  if (!run) return repeatedWord;
  const first = firstWholeCopy(words, run);
  const last = lastRepeatedWord(words, run, first);
  const repeat = { start: words[first]?.start ?? 0, end: words[last]?.end ?? text.length };
  return repeatedWord && lengthOf(repeatedWord) > lengthOf(repeat) ? repeatedWord : repeat;
}

function lengthOf({ start, end }: TextRange): number {
  return end - start;
}

function longestRun(words: readonly Word[]): WordRun | null {
  let longest: WordRun | null = null;
  let longestLength = 0;
  for (let period = 1; period * FEWEST_COPIES <= words.length; period += 1) {
    let first = 0;
    for (let after = period; after <= words.length; after += 1) {
      if (after < words.length && words[after]?.key === words[after - period]?.key) continue;
      const length = (words[after - 1]?.end ?? 0) - (words[first]?.start ?? 0);
      if (after - first >= period * FEWEST_COPIES && length > longestLength) {
        longest = { first, after, period };
        longestLength = length;
      }
      first = after - period + 1;
    }
  }
  return longest;
}

function firstWholeCopy(words: readonly Word[], { first, period }: WordRun): number {
  if (first === 0) return first;
  const starts = Array.from({ length: period + 1 }, (_, offset) => first + offset);
  const startsAfter = (mark: RegExp) => starts.find((start) => mark.test(words[start - 1]?.text ?? ""));
  return startsAfter(SENTENCE_END) ?? startsAfter(PHRASE_END) ?? first;
}

function lastRepeatedWord(words: readonly Word[], { after, period }: WordRun, first: number): number {
  const isCutOff = after === words.length - 1 && words[after - period]?.key.startsWith(words[after]?.key ?? "");
  if (after === words.length || isCutOff) return words.length - 1;
  const last = first + Math.floor((after - first) / period) * period - 1;
  return startsNextSentence(words[last]?.text ?? "", words[last - period]?.text ?? "") ? last - period : last;
}

function startsNextSentence(lastWord: string, sameWordBefore: string): boolean {
  return (
    PHRASE_END.test(sameWordBefore) &&
    !SENTENCE_END.test(lastWord) &&
    lastWord.toLowerCase() !== sameWordBefore.toLowerCase()
  );
}

function wordsOf(text: string): Word[] {
  return Array.from(text.matchAll(WORDS), (match) => ({
    text: match[0],
    key: match[0].toLowerCase().replace(/[\p{P}\p{S}]/gu, "") || match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function isRepeatLoop(text: string): boolean {
  if (isMostlyOneRepeatedLetter(text)) return true;
  return (
    byteLength(text) > SHORTEST_REPEAT_BYTES &&
    compressionRatio(text) > REPEAT_COMPRESSION_RATIO &&
    THREE_COPIES_IN_A_ROW.test(text.toLowerCase())
  );
}

export function isMostlyOneRepeatedLetter(text: string): boolean {
  const letters = Array.from(text).filter((character) => /\p{L}/u.test(character));
  let longestRun = 0;
  let run = 0;
  letters.forEach((letter, index) => {
    run = letter === letters[index - 1] ? run + 1 : 1;
    longestRun = Math.max(longestRun, run);
  });
  return longestRun >= REPEATED_LETTER_RUN && longestRun >= letters.length * REPEATED_LETTER_SHARE;
}

export function characterCodes(text: string): Uint8Array {
  const codes = new Map<string, number>();
  return Uint8Array.from(Array.from(text), (character) => {
    const code = codes.get(character) ?? codes.size % 256;
    codes.set(character, code);
    return code;
  });
}

function compressionRatio(text: string): number {
  const characters = characterCodes(text);
  return characters.byteLength / zlibSync(characters).byteLength;
}
