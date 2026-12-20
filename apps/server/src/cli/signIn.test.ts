import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PASSKEY_NEW_PATH, brandEnv } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import { openServerStore } from "../boards/store.ts";
import { writeServerFile } from "../serverFile.ts";
import { createPasskeysService } from "../services/access/passkeys.ts";
import { runSignInCommand } from "./signIn.ts";

// `<id>-server sign-in setup`, on a data folder of the test's own.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sign-in-cli-"));
  dirs.push(dir);
  return dir;
}

const run = (args: string[], home: string) => {
  const lines: string[] = [];
  const code = runSignInCommand(args, { env: { [brandEnv("HOME")]: home }, out: (line) => lines.push(line) });
  return { code, text: lines.join("\n"), lines };
};

describe("sign-in setup", () => {
  it("prints a link whose code adds a passkey, at the address the server last said", () => {
    const home = dataDir();
    openServerStore(join(home, SERVER_DB_FILE)).close();
    writeServerFile(home, "http://127.0.0.1:8080", "https://board.example.com");
    const { code, lines } = run(["setup"], home);
    expect(code).toBe(0);
    const link = new URL(lines[0]!);
    expect(link.origin + link.pathname).toBe(`https://board.example.com${PASSKEY_NEW_PATH}`);
    // In the fragment, which no request carries.
    expect(link.search).toBe("");
    const setup = new URLSearchParams(link.hash.slice(1)).get("code")!;
    const store = openServerStore(join(home, SERVER_DB_FILE));
    try {
      expect(
        createPasskeysService({ server: store, now: () => new Date() }, { rpName: "x" }).setupCodeLive(setup),
      ).toBe(true);
    } finally {
      store.close();
    }
  });

  it("gives the path alone when the server hasn't said its address", () => {
    const home = dataDir();
    openServerStore(join(home, SERVER_DB_FILE)).close();
    const { code, text } = run(["setup"], home);
    expect(code).toBe(0);
    expect(text).toContain(`<the board's address>${PASSKEY_NEW_PATH}#code=`);
  });

  it("makes nothing for a folder no server has run on", () => {
    const home = dataDir();
    const { code, text } = run(["setup"], home);
    expect(code).toBe(1);
    expect(text).toContain("No server has run");
  });

  it("shows how to use it otherwise", () => {
    expect(run([], dataDir()).code).toBe(2);
    expect(run(["setup", "now"], dataDir()).code).toBe(2);
  });
});
