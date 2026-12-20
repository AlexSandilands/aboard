import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redact } from "./claudeTranscript.ts";

/**
 * Keys that look like real ones, the same for every run: the first `bytes` of sha256("fixture<i>"), encoded.
 * PR #318's review found three tries at keeping temp paths whole that let such keys through; this sweep is how.
 */
const key = (i: number, bytes: number, encoding: "base64" | "base64url") =>
  createHash("sha256").update(`fixture${i}`).digest().subarray(0, bytes).toString(encoding);

const KEYS = 50_000;

const WHERE: Record<string, (key: string) => string> = {
  bare: (k) => k,
  "in a link": (k) => `https://example.test/reset/${k}`,
  "after a numeric id": (k) => `https://example.test/reset/123456/${k}`,
};

/**
 * How many of the KEYS keys of each kind `redact` lets through, as it stood before it kept any temp path whole. Short
 * keys go through bare, as any run under 32 characters does, and some longer ones look too little like a key. A rule
 * that keeps more text whole only lets more through, never less: so while every count here holds, it lets through
 * exactly the keys it did, and none that it redacted.
 */
const LET_THROUGH: Record<string, number> = {
  "16-byte base64, bare": 50_000,
  "16-byte base64, in a link": 17_010,
  "16-byte base64, after a numeric id": 57,
  "16-byte base64url, bare": 50_000,
  "16-byte base64url, in a link": 17_010,
  "16-byte base64url, after a numeric id": 57,
  "24-byte base64, bare": 7_077,
  "24-byte base64, in a link": 7_059,
  "24-byte base64, after a numeric id": 3_963,
  "24-byte base64url, bare": 5_923,
  "24-byte base64url, in a link": 1_256,
  "24-byte base64url, after a numeric id": 1,
  "32-byte base64, bare": 773,
  "32-byte base64, in a link": 754,
  "32-byte base64, after a numeric id": 0,
  "32-byte base64url, bare": 2_279,
  "32-byte base64url, in a link": 229,
  "32-byte base64url, after a numeric id": 0,
};

const KINDS = [16, 24, 32].flatMap((bytes) =>
  (["base64", "base64url"] as const).flatMap((encoding) =>
    Object.entries(WHERE).map(([where, within]) => ({
      name: `${bytes}-byte ${encoding}, ${where}`,
      bytes,
      encoding,
      within,
    })),
  ),
);

// 900,000 calls to redact: seconds here, more on a busy Windows runner.
describe("redact over 50,000 generated keys of each kind", { timeout: 120_000 }, () => {
  it.each(KINDS)("lets through no more keys than before: $name", ({ name, bytes, encoding, within }) => {
    let through = 0;
    for (let i = 0; i < KEYS; i++) {
      const secret = key(i, bytes, encoding);
      if (redact(within(secret)).includes(secret)) through++;
    }
    expect(through).toBe(LET_THROUGH[name]);
  });
});
