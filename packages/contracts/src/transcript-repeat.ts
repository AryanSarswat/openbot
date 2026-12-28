import { zlibSync } from "fflate";
import { joinTranscriptText } from "./transcript-text";

export const REPEAT_COMPRESSION_RATIO = 2.4;
const SHORTEST_REPEAT_BYTES = 100;
const FEWEST_COPIES = 3;
const THREE_COPIES_IN_A_ROW = /(.{2,}?)\1{2,}/su;
const WORDS =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu;
const REPEATED_LETTER_RUN = 10;
const REPEATED_LETTER_SHARE = 0.6;

interface TextRange {
  start: number;
  end: number;
}

interface Word extends TextRange {
  key: string;
}

export function withoutRepeatLoop(text: string): string {
  let rest = text;
  while (isRepeatLoop(rest)) {
    const run = longestRepeatedRun(rest);
    if (!run) return "";
    rest = joinTranscriptText(rest.slice(0, run.start).trimEnd(), rest.slice(run.end).trimStart());
  }
  return rest;
}

function longestRepeatedRun(text: string): TextRange | null {
  const words = wordsOf(text);
  let longest: TextRange | null = null;
  for (let period = 1; period * FEWEST_COPIES <= words.length; period += 1) {
    let first = 0;
    for (let index = period; index <= words.length; index += 1) {
      if (index < words.length && words[index]?.key === words[index - period]?.key) continue;
      const copies = (index - first) / period;
      const cutOff = index === words.length - 1 && words[index - period]?.key.startsWith(words[index]?.key ?? "");
      const start = words[first]?.start ?? 0;
      const end = words[cutOff ? index : index - 1]?.end ?? 0;
      if (
        copies >= FEWEST_COPIES &&
        isLongRepeat(text.slice(start, end)) &&
        end - start > (longest ? longest.end - longest.start : 0)
      )
        longest = { start, end };
      first = index - period + 1;
    }
  }
  return longest ?? words.find((word) => isRepeatLoop(text.slice(word.start, word.end))) ?? null;
}

function isLongRepeat(run: string): boolean {
  return byteLength(run) > SHORTEST_REPEAT_BYTES || isMostlyOneRepeatedLetter(run);
}

function wordsOf(text: string): Word[] {
  return Array.from(text.matchAll(WORDS), (match) => ({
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
