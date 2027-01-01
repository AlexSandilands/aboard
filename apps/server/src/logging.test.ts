import { afterEach, describe, expect, it } from "vitest";
import { logInfo } from "./integrations/util.ts";
import { installLogStamp, scrub } from "./logging.ts";

const NOW = new Date("2026-11-29T08:15:30.123Z");

/** A console that records what it was asked to write. */
function fakeConsole() {
  const lines: unknown[][] = [];
  const record = (...args: unknown[]) => void lines.push(args);
  return { lines, target: { log: record, info: record, warn: record, error: record, debug: record } };
}

let undo: (() => void) | undefined;
afterEach(() => {
  undo?.();
  undo = undefined;
});

describe("scrubbing", () => {
  const SECRETS = [
    "ghp_abcdefghijklmnopqrstuvwxyz0123",
    "s3cr3t-tok3n",
    "PAIRCODE1234",
    "eyJhbGciOiJIUzI1NiJ9.payload",
    "sk-ant-0123456789abcdefghij",
    "github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
  ];

  it("masks credentials in URLs, bearer tokens and pairing links", () => {
    expect(scrub("cloning https://x-access-token:s3cr3t-tok3n@github.com/o/r.git")).toBe(
      "cloning https://***@github.com/o/r.git",
    );
    expect(scrub("auth: Bearer eyJhbGciOiJIUzI1NiJ9.payload, then")).toBe("auth: Bearer ***, then");
    expect(scrub("connect t3code://app/pair#token=PAIRCODE1234")).toBe("connect t3code://app/pair#token=***");
    expect(scrub("http://127.0.0.1:3773/pair?token=PAIRCODE1234&x=1")).toBe("http://127.0.0.1:3773/pair?token=***&x=1");
    expect(scrub("token ghp_abcdefghijklmnopqrstuvwxyz0123 and sk-ant-0123456789abcdefghij")).toBe("token *** and ***");
  });

  it("keeps secrets out of logInfo and the stamped console", () => {
    const { lines, target } = fakeConsole();
    undo = installLogStamp(target, () => NOW);
    const leaky = `https://u:${SECRETS[1]}@host Bearer ${SECRETS[3]} t3code://app/pair#token=${SECRETS[2]} ${SECRETS[0]} ${SECRETS[4]} ${SECRETS[5]}`;
    logInfo(target, "fleet", leaky);
    target.warn(leaky);
    target.error("[api] unhandled error", new Error(`git clone failed: ${leaky}`));
    const out = lines.flat().map(String).join("\n");
    expect(out).toContain("[fleet]");
    for (const secret of SECRETS) expect(out).not.toContain(secret);
  });
});
