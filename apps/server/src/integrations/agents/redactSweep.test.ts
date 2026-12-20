import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redact } from "./claudeTranscript.ts";

/**
 * Keys that look like real ones, the same for every run: the first `bytes` of sha256("fixture<i>"), encoded.
 * PR #318's and #321's reviews found every try at keeping temp paths whole letting such keys through; this sweep is
 * how, though a sample can't prove a rule loses none (`claudeTranscript.test.ts` keeps the keys found past it).
 */
const key = (i: number, bytes: number, encoding: "base64" | "base64url" | "hex") =>
  createHash("sha256").update(`fixture${i}`).digest().subarray(0, bytes).toString(encoding);

const KEYS = 50_000;

const WHERE: Record<string, (key: string) => string> = {
  bare: (k) => k,
  "in a link": (k) => `https://example.test/reset/${k}`,
  "after a numeric id": (k) => `https://example.test/reset/123456/${k}`,
  // In temp paths, where a rule that kept a temp folder's name whole would let them through.
  "in /tmp": (k) => `/tmp/${k}`,
  "in a temp folder's name": (k) => `/tmp/aboard-ops-${k}/nope`,
  "in a macOS temp path": (k) => `/var/folders/xy/k8f3n2m1d0s9q7r6p5t4w3v20000gn/T/${k}/work`,
  "in a Windows temp path": (k) => `C:/Users/RUNNER~1/AppData/Local/Temp/${k}`,
  // And in the folders a temp root has before its own: macOS's two, a Windows user's.
  "in a macOS temp root": (k) => `/var/folders/xy/${k}/T/aboard-runner-AbC123/work`,
  "as a Windows user's folder": (k) => `C:/Users/${k}/AppData/Local/Temp/aboard-ops-Qw3Er5/nope`,
};

/**
 * How many of the KEYS keys of each kind `redact` lets through. Short keys go through bare, as any run under 32
 * characters does, and some longer ones look too little like a key; hex is redacted only inside a path whose capitals
 * make the whole run look like one. A change that only keeps more text whole lets more through, never less: while
 * every count here holds, it lets through exactly the keys this rule does.
 */
const LET_THROUGH: Record<string, number> = {
  "16-byte base64, bare": 50_000,
  "16-byte base64, in a link": 17_010,
  "16-byte base64, after a numeric id": 57,
  "16-byte base64, in /tmp": 50_000,
  "16-byte base64, in a temp folder's name": 9_629,
  "16-byte base64, in a macOS temp path": 7,
  "16-byte base64, in a Windows temp path": 6_912,
  "16-byte base64, in a macOS temp root": 16_999,
  "16-byte base64, as a Windows user's folder": 49_974,
  "16-byte base64url, bare": 50_000,
  "16-byte base64url, in a link": 17_010,
  "16-byte base64url, after a numeric id": 57,
  "16-byte base64url, in /tmp": 50_000,
  "16-byte base64url, in a temp folder's name": 6_613,
  "16-byte base64url, in a macOS temp path": 7,
  "16-byte base64url, in a Windows temp path": 6_912,
  "16-byte base64url, in a macOS temp root": 0,
  "16-byte base64url, as a Windows user's folder": 1_448,
  "16-byte hex, bare": 50_000,
  "16-byte hex, in a link": 50_000,
  "16-byte hex, after a numeric id": 50_000,
  "16-byte hex, in /tmp": 50_000,
  "16-byte hex, in a temp folder's name": 50_000,
  "16-byte hex, in a macOS temp path": 50_000,
  "16-byte hex, in a Windows temp path": 0,
  "16-byte hex, in a macOS temp root": 0,
  "16-byte hex, as a Windows user's folder": 0,
  "24-byte base64, bare": 7_077,
  "24-byte base64, in a link": 7_059,
  "24-byte base64, after a numeric id": 3_963,
  "24-byte base64, in /tmp": 7_059,
  "24-byte base64, in a temp folder's name": 3_501,
  "24-byte base64, in a macOS temp path": 0,
  "24-byte base64, in a Windows temp path": 4_938,
  "24-byte base64, in a macOS temp root": 0,
  "24-byte base64, as a Windows user's folder": 4_180,
  "24-byte base64url, bare": 5_923,
  "24-byte base64url, in a link": 1_256,
  "24-byte base64url, after a numeric id": 1,
  "24-byte base64url, in /tmp": 1_256,
  "24-byte base64url, in a temp folder's name": 1_256,
  "24-byte base64url, in a macOS temp path": 0,
  "24-byte base64url, in a Windows temp path": 611,
  "24-byte base64url, in a macOS temp root": 0,
  "24-byte base64url, as a Windows user's folder": 233,
  "24-byte hex, bare": 50_000,
  "24-byte hex, in a link": 50_000,
  "24-byte hex, after a numeric id": 50_000,
  "24-byte hex, in /tmp": 50_000,
  "24-byte hex, in a temp folder's name": 50_000,
  "24-byte hex, in a macOS temp path": 50_000,
  "24-byte hex, in a Windows temp path": 0,
  "24-byte hex, in a macOS temp root": 0,
  "24-byte hex, as a Windows user's folder": 0,
  "32-byte base64, bare": 773,
  "32-byte base64, in a link": 754,
  "32-byte base64, after a numeric id": 0,
  "32-byte base64, in /tmp": 754,
  "32-byte base64, in a temp folder's name": 597,
  "32-byte base64, in a macOS temp path": 0,
  "32-byte base64, in a Windows temp path": 192,
  "32-byte base64, in a macOS temp root": 754,
  "32-byte base64, as a Windows user's folder": 754,
  "32-byte base64url, bare": 2_279,
  "32-byte base64url, in a link": 229,
  "32-byte base64url, after a numeric id": 0,
  "32-byte base64url, in /tmp": 229,
  "32-byte base64url, in a temp folder's name": 229,
  "32-byte base64url, in a macOS temp path": 0,
  "32-byte base64url, in a Windows temp path": 108,
  "32-byte base64url, in a macOS temp root": 0,
  "32-byte base64url, as a Windows user's folder": 31,
  "32-byte hex, bare": 50_000,
  "32-byte hex, in a link": 50_000,
  "32-byte hex, after a numeric id": 50_000,
  "32-byte hex, in /tmp": 50_000,
  "32-byte hex, in a temp folder's name": 50_000,
  "32-byte hex, in a macOS temp path": 50_000,
  "32-byte hex, in a Windows temp path": 0,
  "32-byte hex, in a macOS temp root": 0,
  "32-byte hex, as a Windows user's folder": 0,
};

const KINDS = [16, 24, 32].flatMap((bytes) =>
  (["base64", "base64url", "hex"] as const).flatMap((encoding) =>
    Object.entries(WHERE).map(([where, within]) => ({
      name: `${bytes}-byte ${encoding}, ${where}`,
      bytes,
      encoding,
      within,
    })),
  ),
);

// 4,050,000 calls to redact: seconds here, more on a busy Windows runner.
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
