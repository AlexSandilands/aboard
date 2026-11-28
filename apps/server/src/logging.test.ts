import { createServer, request, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { elapsed, logInfo } from "./integrations/util.ts";
import { installLogStamp, scrub, withLogPrefix } from "./logging.ts";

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

describe("the log stamp", () => {
  it("prefixes every level with the time in ISO UTC", () => {
    const { lines, target } = fakeConsole();
    undo = installLogStamp(target, () => NOW);
    target.log("[aboard] listening");
    target.warn("[git] poll failed: %s", "nope");
    target.error(new Error("boom"));
    target.debug();
    expect(lines).toEqual([
      ["2026-11-29T08:15:30.123Z [aboard] listening"],
      ["2026-11-29T08:15:30.123Z [git] poll failed: %s", "nope"],
      [expect.stringMatching(/^2026-11-29T08:15:30\.123Z Error: boom\n\s+at /)],
      ["2026-11-29T08:15:30.123Z"],
    ]);
  });

  it("stamps once when installed twice, and undoes", () => {
    const { lines, target } = fakeConsole();
    undo = installLogStamp(target, () => NOW);
    installLogStamp(target, () => NOW);
    target.info("once");
    undo();
    undo = undefined;
    target.info("plain");
    expect(lines).toEqual([["2026-11-29T08:15:30.123Z once"], ["plain"]]);
  });

  it("gives what a hosted runner starts its prefix: its own lines, timers and requests", async () => {
    const { lines, target } = fakeConsole();
    undo = installLogStamp(target, () => NOW);
    const server = await withLogPrefix("[runner]", async () => {
      target.info("[runner-side] started");
      setTimeout(() => target.info("[runner-side] timer"), 1);
      const s = createServer((_req, res) => {
        target.info("[runner-side] request");
        res.end("ok");
      });
      await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
      return s;
    });
    target.info("[board] line");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await get(server);
    server.close();
    expect(lines.map((l) => l[0])).toEqual([
      "2026-11-29T08:15:30.123Z [runner] [runner-side] started",
      "2026-11-29T08:15:30.123Z [board] line",
      "2026-11-29T08:15:30.123Z [runner] [runner-side] timer",
      "2026-11-29T08:15:30.123Z [runner] [runner-side] request",
    ]);
  });
});

function get(server: Server): Promise<void> {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return new Promise((resolve, reject) => {
    request(`http://127.0.0.1:${port}/`, (res) => {
      res.resume();
      res.on("end", resolve);
    })
      .on("error", reject)
      .end();
  });
}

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

  it("leaves ordinary lines alone", () => {
    const line = "[git] polled 3 of 4 PRs in 1 reads from https://github.com/o/r/pull/12 (#42)";
    expect(scrub(line)).toBe(line);
  });

  it("keeps secrets out of logInfo and the stamped console", () => {
    const { lines, target } = fakeConsole();
    undo = installLogStamp(target, () => NOW);
    const leaky = `https://u:${SECRETS[1]}@host Bearer ${SECRETS[3]} t3code://app/pair#token=${SECRETS[2]} ${SECRETS[0]} ${SECRETS[4]} ${SECRETS[5]}`;
    logInfo(target, "machines", leaky);
    target.warn(leaky);
    target.error("[api] unhandled error", new Error(`git clone failed: ${leaky}`));
    const out = lines.flat().map(String).join("\n");
    expect(out).toContain("[machines]");
    for (const secret of SECRETS) expect(out).not.toContain(secret);
  });

  it("logInfo is a no-op on a logger that only warns", () => {
    expect(() => logInfo({ warn: () => {} }, "git", "x")).not.toThrow();
  });
});

describe("a span in a log line", () => {
  it("reads in the two units that matter", () => {
    expect(elapsed(8_400)).toBe("8s");
    expect(elapsed(12 * 60_000 + 5_000)).toBe("12m 5s");
    expect(elapsed((4 * 60 + 3) * 60_000 + 20_000)).toBe("4h 3m");
    expect(elapsed(49 * 3_600_000)).toBe("2d 1h");
    expect(elapsed(-5)).toBe("0s");
  });
});
