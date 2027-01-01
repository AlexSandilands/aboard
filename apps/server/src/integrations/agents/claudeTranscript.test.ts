import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { condenseTranscript, redact } from "./claudeTranscript.ts";

// Fake secrets are assembled at runtime from short pieces, so no token-shaped string sits in the repo (a gateway may
// kill a session that reads one). Assertions check them with `includes`, so a failure can't print one either.
const glue = (...parts: string[]) => parts.join("");
const jwtHead = glue("ey", "J");
const fake = {
  openai: glue("sk", "-", "Ab1Cd2Ef".repeat(4)),
  github: glue("gh", "p_", "aB3dE5gH7j".repeat(3)),
  bearer: glue("Bear", "er ", "aB3dE5gH7".repeat(3)),
  jwt: [jwtHead, jwtHead, "c2ln"].map((head) => glue(head, "Qw7".repeat(4))).join("."),
  base64: "Zx9Kq2Lm".repeat(4),
  pairing: "ABCD".repeat(3),
  base64std: glue("Ab3+", "Cd4/", "Ef5g").repeat(4),
  base64url: glue("Zx9Kq2Lm".repeat(3), "_", "Pq4Rs7Tu".repeat(2)),
};
const leaks = (text: string) => Object.values(fake).filter((secret) => text.includes(secret)).length;
const pemLine = (edge: string) => glue("-".repeat(5), edge, " PRIVATE", " KEY", "-".repeat(5));

async function* lines(entries: object[]) {
  for (const e of entries) yield JSON.stringify(e);
}

const at = (minute: number) => `2026-10-18T10:${String(minute).padStart(2, "0")}:00.000Z`;
const user = (minute: number, content: unknown, extra: object = {}) => ({
  type: "user",
  timestamp: at(minute),
  message: { role: "user", content },
  ...extra,
});
const assistant = (minute: number, ...content: object[]) => ({
  type: "assistant",
  timestamp: at(minute),
  message: { role: "assistant", content },
});
const text = (value: string) => ({ type: "text", text: value });
const tool = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
const result = (id: string, content: string, isError = false) => ({
  type: "tool_result",
  tool_use_id: id,
  content,
  ...(isError ? { is_error: true } : {}),
});

describe("redact", () => {
  it.each([
    ["an API key", `key ${fake.openai} here`],
    ["a GitHub token", `token is ${fake.github}.`],
    ["a bearer token", `Authorization: ${fake.bearer}`],
    ["a JWT", `jwt ${fake.jwt} end`],
    ["a long mixed-case run", `value ${fake.base64} end`],
    ["a named secret", `API_TOKEN=${"x7".repeat(8)}`],
    ["a pairing code", `pairing code: ${fake.pairing}`],
    ["a pairing link", `open http://127.0.0.1/pair#token=${fake.pairing}`],
    ["standard base64", `value ${fake.base64std} end`],
    ["a word after the secret word", `${glue("AWS_", "SECRET_", "ACCESS_", "KEY")}=${"x7".repeat(8)}`],
    ["a word before the secret word", `export ${glue("PG", "PASS", "WORD")}=${"x7".repeat(8)}`],
    ["a secret name inside a value", `--set=${glue("to", "ken")}=${"x7".repeat(8)}`],
    ["a Basic authorization header", `${glue("Author", "ization")}: ${glue("Ba", "sic")} ${"x7".repeat(8)}`],
    ["a password in a URL", glue("post", "gres:/", "/app", ":", "x7".repeat(8), "@db", ":5432/main")],
    ["a base64url key", `value ${fake.base64url} end`],
    ["a secret flag and its value", `${glue("--pass", "word")} ${"x7".repeat(8)} --verbose`],
    ["a password after curl's -u", `${glue("curl -", "u ", "admin", ":")}${"x7".repeat(8)} host`],
    ["a password after --user=", `${glue("--us", "er=", "admin", ":")}${"x7".repeat(8)} host`],
    ["a quoted value with spaces", `${glue("pass", "word")}: "${glue("x7x7", "x7x7 ", "and more")}"`],
    ["a single-quoted value with spaces", `${glue("api", "Key")}='${glue("x7x7", "x7x7 ", "and more")}'`],
  ])("redacts %s", (_name, input) => {
    const out = redact(input);
    expect(leaks(out)).toBe(0);
    expect(out.includes("x7x7x7x7")).toBe(false);
    expect(out.includes("and more")).toBe(false);
    expect(out.includes("[redacted]")).toBe(true);
  });

  it("redacts a PEM key block", () => {
    const out = redact(
      ["a", pemLine("BEGIN"), glue("MII", "Ev", "Qz8".repeat(10)), "abc", pemLine("END"), "b"].join("\n"),
    );
    expect(out.includes("MIIE")).toBe(false);
    expect(out === "a\n[redacted]\nb").toBe(true);
  });

  it("redacts a PGP key block", () => {
    const pgpLine = (edge: string) =>
      glue("-".repeat(5), edge, " PGP", " PRIVATE", " KEY", " BLO", "CK", "-".repeat(5));
    const out = redact(["a", pgpLine("BEGIN"), "", glue("lQ", "dG", "Bm8".repeat(10)), pgpLine("END"), "b"].join("\n"));
    expect(out.includes("lQdG")).toBe(false);
    expect(out === "a\n[redacted]\nb").toBe(true);
  });

  it("redacts the five keys that path exemptions let through in PR #318", () => {
    const key = (seed: string, bytes: number, encoding: "base64" | "base64url") =>
      createHash("sha256").update(seed).digest().subarray(0, bytes).toString(encoding);
    const reset = createHash("sha256").update("fixture23").digest("base64url");
    const hook = glue("aB3cD4eF5gH6", "_iJ7kL8mN9oP0", "-qR1sT2uV3wX4");
    // A bare 24-byte base64 key with a slash of its own, 16-byte reset tokens with and without a numeric id before
    // them, a 32-byte reset token and a webhook path. `redactSweep.test.ts` covers the shapes beyond these.
    const cases: Array<[string, (k: string) => string]> = [
      [key("fixture598", 24, "base64"), (k) => k],
      [key("fixture4976", 16, "base64url"), (k) => `https://example.test/reset/${k}`],
      [key("fixture18", 16, "base64url"), (k) => `https://example.test/reset/123456/${k}`],
      [reset, (k) => `Reset it at https://example.test/reset/${k}`],
      [hook, (k) => `https://example.test/hook/${k}`],
    ];
    for (const [secret, within] of cases) expect(redact(within(secret)).includes(secret)).toBe(false);
  });

  // Long temp paths stay redacted when their folders' random characters make them look like a key: PR #321 tried
  // keeping them whole and every rule it tried let a key through, as these cases did. Any new try must pass them, and
  // `redactSweep.test.ts`.
  it("redacts a key in a temp path, or a temp-like path that doesn't start at a temp root", () => {
    const key = createHash("sha256").update("fixture23").digest("base64url");
    const within = [
      `/tmp/${key}`,
      `/tmp/aboard-ops-Xy7Pq2/${key}/nope`,
      `/tmp/aboard-${key}`,
      `C:/Users/RUNNER~1/AppData/Local/Temp/${key}`,
      `C:/Users/${key}/AppData/Local/Temp/x`,
      `https://example.test/tmp/${key}`,
      `token=/tmp/${key}`,
    ];
    for (const line of within) expect(redact(line).includes(key)).toBe(false);
  });

  it("redacts keys past the sweep's 50,000 that look like a temp folder's name: fixture 180609, 126924, 985899, 201307", () => {
    const key = (i: number, encoding: "base64url" | "hex") =>
      createHash("sha256").update(`fixture${i}`).digest().subarray(0, 16).toString(encoding);
    const mac = (k: string) => `/var/folders/xy/k8f3n2m1d0s9q7r6p5t4w3v20000gn/T/${k}/work`;
    // Words then random characters (`twygvrxgzwc_5p3WEuBgzg`), and hex that starts with letters (`cfbaab5006…`).
    const cases: Array<[string, string]> = [
      [key(180609, "base64url"), mac(key(180609, "base64url"))],
      [key(126924, "base64url"), mac(key(126924, "base64url"))],
      [key(985899, "hex"), `C:/Users/RUNNER~1/AppData/Local/Temp/${key(985899, "hex")}`],
      // In the temp root itself: as a Windows user's folder, and as macOS's id (`w3bursf_u3dn5qg7iuoqdw`).
      [key(985899, "hex"), `C:/Users/${key(985899, "hex")}/AppData/Local/Temp/aboard-ops-Qw3Er5/nope`],
      [key(201307, "base64url"), `/var/folders/xy/${key(201307, "base64url")}/T/aboard-runner-AbC123/work`],
    ];
    for (const [secret, line] of cases) expect(redact(line).includes(secret)).toBe(false);
  });

  it("redacts a uuid and a key shaped like a mkdtemp name in a temp path whose folders look random", () => {
    const uuid = "72923586-c570-466d-9890-028ff2918275";
    expect(redact(`/tmp/runner-ABC123/${uuid}/work`).includes(uuid)).toBe(false);
    // A real 16-byte base64url key that reads as words then six random characters, as mkdtemp names a folder.
    const key = "correct-battery-AbC12Q";
    expect(Buffer.from(key, "base64url").toString("base64url")).toBe(key);
    expect(redact(`/tmp/runner-AbC123/${key}/work`).includes(key)).toBe(false);
  });

  it("redacts a camelCase or dotted word beside a flag, an env name or a shell assignment", () => {
    const word = glue("horse", "Battery", "Staple");
    const dotted = glue("horse", ".", "battery", ".", "staple");
    for (const input of [
      `${glue("API_", "TOK", "EN")}=${word}`,
      `${glue("DB_", "PASS", "WORD")}: ${dotted}`,
      `${glue("to", "ken")}=${dotted}`,
      `${glue("--to", "ken")} ${word}`,
    ]) {
      const out = redact(input);
      expect(out.includes("horse")).toBe(false);
      expect(out.includes("[redacted]")).toBe(true);
    }
  });

  it("scans a long run once, so a huge hyphenated or plain run is quick", () => {
    for (const run of ["a-".repeat(200_000), "a".repeat(400_000), "a=".repeat(200_000)]) {
      const started = performance.now();
      expect(redact(run) === run).toBe(true);
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });
});

describe("condenseTranscript", () => {
  it("redacts before it cuts, and cuts long text", async () => {
    const { entries } = await condenseTranscript(
      lines([
        user(0, `${"a ".repeat(1400)}${fake.openai}`),
        assistant(1, tool("a", "mcp__board__link", { value: fake.github })),
        user(1, [result("a", `denied for ${fake.bearer}`, true)]),
        assistant(2, text(`The key is ${fake.openai}. ${"word ".repeat(600)}`)),
      ]),
    );
    const all = entries.join("\n");
    expect(leaks(all)).toBe(0);
    expect(entries[0]!.length).toBe("[user #1] ".length + 1500);
    expect(entries[0]!.endsWith("…")).toBe(true);
    expect(entries[1] === "[tool] mcp__board__link [redacted]").toBe(true);
    expect(entries[2] === "[error] mcp__board__link: denied for Bearer [redacted]").toBe(true);
    expect(entries[3]!.startsWith("[assistant] The key is [redacted]. word")).toBe(true);
  });

  it("cuts huge text before redacting it, and drops a secret the first cut splits", async () => {
    // The prompt's limit is 1500 characters, and text is first cut at four times that.
    const { entries } = await condenseTranscript(
      lines([
        user(0, `${"\n".repeat(6000 - 8)}${fake.openai}`),
        assistant(1, tool("a", "Bash", { command: "cat big.log" })),
        user(1, [result("a", "a-b-c-d ".repeat(250_000), true)]),
      ]),
    );
    expect(entries[0]).toBe("[user #1] …");
    expect(entries[0]!.includes(fake.openai.slice(0, 6))).toBe(false);
    expect(entries[2]!.length).toBe("[error] Bash: ".length + 300);
  });

  it("drops only the tail of a long line the first cut splits, and still the split secret", async () => {
    const { entries } = await condenseTranscript(
      lines([
        user(0, `${";".repeat(6000 - 8)}${fake.openai}`),
        assistant(1, tool("a", "Bash", { command: "node build.js" })),
        user(1, [result("a", "x;".repeat(100_000), true)]),
      ]),
    );
    expect(entries[0]!.includes(fake.openai.slice(0, 6))).toBe(false);
    expect(entries[0] === `[user #1] ${";".repeat(1499)}…`).toBe(true);
    expect(entries[2] === `[error] Bash: ${"x;".repeat(150).slice(0, 299)}…`).toBe(true);
  });
});
