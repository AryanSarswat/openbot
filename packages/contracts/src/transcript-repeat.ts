import { zlibSync } from "fflate";

export const REPEAT_COMPRESSION_RATIO = 2.4;
const SHORTEST_REPEAT_BYTES = 100;
const THREE_COPIES_IN_A_ROW = /(.{2,}?)\1{2,}/su;
const REPEATED_LETTER_RUN = 10;
const REPEATED_LETTER_SHARE = 0.6;

export function isRepeatLoop(text: string): boolean {
  if (isMostlyOneRepeatedLetter(text)) return true;
  return (
    new TextEncoder().encode(text).byteLength > SHORTEST_REPEAT_BYTES &&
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
