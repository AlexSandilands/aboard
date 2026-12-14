import { randomInt } from "node:crypto";

// The codes a person reads off one screen and types on another: to pair a runner (fleetAuth.ts) and to let a machine
// join (joinCodes.ts). Each works once and not for long.

// No 0/O or 1/I/L, so a code read aloud or retyped can't be got wrong. Each symbol is just under 5 bits.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export function newCode(length: number): string {
  let code = "";
  for (let i = 0; i < length; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

/** How long the code is that a machine joins with: typed by hand, good for ten minutes and limited in tries. */
export const JOIN_CODE_LENGTH = 8;

/** As it is shown: in fours, `XXXX-XXXX`. */
export const formatCode = (code: string): string => code.replace(/(.{4})(?=.)/g, "$1-");

/** A code as typed: any case, with or without the dashes. */
export const normalizeCode = (code: string): string => code.toUpperCase().replace(/[^0-9A-Z]/g, "");

/** Whether it could be a join code, so that something else pasted in its place isn't sent off as one. */
export const looksLikeJoinCode = (text: string): boolean => {
  const code = normalizeCode(text);
  return code.length === JOIN_CODE_LENGTH && !/[^\w\s-]|_/.test(text);
};
