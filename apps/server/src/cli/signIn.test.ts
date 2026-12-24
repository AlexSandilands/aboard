import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, PASSKEY_NEW_PATH, brandEnv } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import { openServerStore } from "../boards/store.ts";
import { writeServerFile } from "../serverFile.ts";
import { createDevicesService } from "../services/access/devices.ts";
import { createPasskeysService } from "../services/access/passkeys.ts";
import { runSignInCommand } from "./signIn.ts";

// `<id>-server sign-in`, on a data folder of the test's own.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sign-in-cli-"));
  dirs.push(dir);
  return dir;
}

const run = (args: string[], home: string, program?: string) => {
  const lines: string[] = [];
  const code = runSignInCommand(args, { env: { [brandEnv("HOME")]: home }, out: (line) => lines.push(line), program });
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
    expect(run(["devices", "all"], dataDir()).code).toBe(2);
    expect(run(["allow"], dataDir()).code).toBe(2);
  });
});

describe("sign-in devices and sign-in allow", () => {
  /** A server's folder with these browsers signed in, the first of which can manage Cortex. */
  function withBrowsers(...names: string[]) {
    const home = dataDir();
    const store = openServerStore(join(home, SERVER_DB_FILE));
    const devices = createDevicesService({ server: store, now: () => new Date() });
    const ids = names.map((name) => devices.add({ kind: "browser", name }).device.id);
    const agent = devices.add({ kind: "client", name: "agent" }).device.id;
    store.close();
    return { home, ids, agent };
  }

  it("lists where the owner is signed in, and lets one of them manage Cortex", () => {
    const { home, ids, agent } = withBrowsers("Laptop", "Phone");
    const listed = run(["devices"], home);
    expect(listed.code).toBe(0);
    expect(listed.lines[0]).toMatch(new RegExp(`^${ids[0]}  can manage .*Laptop$`));
    expect(listed.lines[1]).toMatch(new RegExp(`^${ids[1]}  can't manage .*Phone$`));
    expect(listed.text).not.toContain(agent);

    const allowed = run(["allow", ids[1]!], home);
    expect(allowed).toMatchObject({ code: 0, text: expect.stringContaining("Phone can manage Cortex") as string });
    expect(run(["devices"], home).lines[1]).toMatch(/ can manage .*Phone$/);
  });

  it("names the next command the way this one was called, as the image has no command of its own", () => {
    const { home } = withBrowsers("Laptop");
    expect(run(["devices"], home).lines.at(-1)).toContain(`${BRAND.id}-server sign-in allow <id>`);
    const image = "node /app/entrypoint.mjs";
    expect(run(["devices"], home, image).lines.at(-1)).toContain(`: ${image} sign-in allow <id>`);
    expect(run([], home, image).text).not.toContain(`${BRAND.id}-server`);
  });

  it("allows no agent, and nobody it doesn't know", () => {
    const { home, agent } = withBrowsers("Laptop");
    for (const id of [agent, "nobody"]) {
      const { code, text } = run(["allow", id], home);
      expect(code).toBe(1);
      expect(text).toContain("`sign-in devices` lists them");
    }
  });

  it("says the first to sign in gets it when nobody is", () => {
    const { home } = withBrowsers();
    expect(run(["devices"], home)).toMatchObject({
      code: 0,
      text: expect.stringContaining("signed in nowhere") as string,
    });
  });
});
