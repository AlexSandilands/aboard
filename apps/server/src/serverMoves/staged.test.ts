import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { BOARD_DB_FILE, SERVER_DB_FILE } from "../boards/onDisk.ts";
import type { ServerMoveManifest } from "@repo/contracts";
import { openServerStore } from "../boards/store.ts";
import type { ServerMoveRecord } from "../db/repos/serverMoves.ts";
import { applySwitch, prepareStaged, replacedDir, requestSwitch, stagedDir } from "./staged.ts";

// The switch to a server move's copy, on the data dir alone (ADR 0043).

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("switching to the copy", () => {
  it("puts the data in use aside with Litestream's state of it, and the copy in its place", () => {
    const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-switch-`));
    dirs.push(home);
    const moveId = "abcdefgh12345678";
    writeFileSync(join(home, SERVER_DB_FILE), "in use");
    mkdirSync(join(home, `.${SERVER_DB_FILE}-litestream`, "ltx"), { recursive: true });
    mkdirSync(stagedDir(home, moveId), { recursive: true });
    writeFileSync(join(stagedDir(home, moveId), SERVER_DB_FILE), "the copy");
    writeFileSync(join(home, "server.log"), "kept");

    requestSwitch(home, moveId);
    expect(applySwitch(home)).toBe(moveId);

    expect(readFileSync(join(home, SERVER_DB_FILE), "utf8")).toBe("the copy");
    // Litestream starts on the copy afresh, not from the position it had in the file it replaced.
    expect(existsSync(join(home, `.${SERVER_DB_FILE}-litestream`))).toBe(false);
    const before = replacedDir(home, moveId);
    expect(readFileSync(join(before, SERVER_DB_FILE), "utf8")).toBe("in use");
    expect(existsSync(join(before, `.${SERVER_DB_FILE}-litestream`, "ltx"))).toBe(true);
    expect(readFileSync(join(home, "server.log"), "utf8")).toBe("kept");
    // Once done, a start does nothing more.
    expect(applySwitch(home)).toBeNull();
  });
});

describe("switching to the copy after a crash part way", () => {
  const moveId = "abcdefgh12345678";
  /** A data dir with a server and a board database in use, a copy of each staged, and the switch asked for. */
  const asked = () => {
    const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-switch-`));
    dirs.push(home);
    for (const file of [SERVER_DB_FILE, BOARD_DB_FILE]) {
      writeFileSync(join(home, file), `${file} in use`);
      mkdirSync(stagedDir(home, moveId), { recursive: true });
      writeFileSync(join(stagedDir(home, moveId), file), `${file} copied`);
    }
    requestSwitch(home, moveId);
    return home;
  };
  const marker = (home: string) => join(home, "server-move-switch.json");
  /** What the data dir holds once the switch is done: the copies in use, the data that was in use put aside. */
  const switched = (home: string) => {
    for (const file of [SERVER_DB_FILE, BOARD_DB_FILE]) {
      expect(readFileSync(join(home, file), "utf8")).toBe(`${file} copied`);
      expect(readFileSync(join(replacedDir(home, moveId), file), "utf8")).toBe(`${file} in use`);
    }
    expect(existsSync(marker(home))).toBe(false);
    expect(applySwitch(home)).toBeNull();
  };

  it("carries on after one database was put aside and the other wasn't", () => {
    const home = asked();
    // As far as the first rename of the step that puts the data aside.
    mkdirSync(replacedDir(home, moveId), { recursive: true });
    renameSync(join(home, SERVER_DB_FILE), join(replacedDir(home, moveId), SERVER_DB_FILE));
    expect(applySwitch(home)).toBe(moveId);
    switched(home);
  });

  it("carries on after the data was put aside and before the copy took its place", () => {
    const home = asked();
    mkdirSync(replacedDir(home, moveId), { recursive: true });
    for (const file of [SERVER_DB_FILE, BOARD_DB_FILE]) {
      renameSync(join(home, file), join(replacedDir(home, moveId), file));
    }
    writeFileSync(marker(home), JSON.stringify({ moveId, step: "in" }));
    expect(applySwitch(home)).toBe(moveId);
    switched(home);
  });

  it("carries on after one copy took its place, and never puts that copy aside as data in use", () => {
    const home = asked();
    mkdirSync(replacedDir(home, moveId), { recursive: true });
    for (const file of [SERVER_DB_FILE, BOARD_DB_FILE]) {
      renameSync(join(home, file), join(replacedDir(home, moveId), file));
    }
    writeFileSync(marker(home), JSON.stringify({ moveId, step: "in" }));
    renameSync(join(stagedDir(home, moveId), SERVER_DB_FILE), join(home, SERVER_DB_FILE));
    expect(applySwitch(home)).toBe(moveId);
    switched(home);
  });
});

describe("preparing the copy", () => {
  /** A copy with one passkey of the old host's, prepared for a move from `from` to `to` with passkey sign-in. */
  function prepared(from: string, to: string): number {
    const staged = mkdtempSync(join(tmpdir(), `${BRAND.id}-staged-`));
    dirs.push(staged);
    const before = openServerStore(join(staged, SERVER_DB_FILE));
    before.write(() =>
      before.passkeys.insert({
        id: "old",
        credentialId: "cred-old",
        publicKey: "key",
        counter: 0,
        transports: [],
        name: "Laptop",
        createdAt: new Date(0).toISOString(),
        lastUsedAt: null,
      }),
    );
    before.close();
    prepareStaged(staged, { boards: [] } as unknown as ServerMoveManifest, {
      move: (): ServerMoveRecord => ({
        id: "abcdefgh12345678",
        side: "to",
        state: "switching",
        keyHash: null,
        returnKeyHash: null,
        data: {},
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      }),
      secrets: null,
      cookieSecret: "x".repeat(32),
      passkeySetup: true,
      from,
      to,
      now: new Date(),
    });
    const after = openServerStore(join(staged, SERVER_DB_FILE));
    try {
      return after.passkeys.count();
    } finally {
      after.close();
    }
  }

  it("drops the old host's passkeys when the address's host changes: they can't sign in there (U-G2)", () => {
    // Left, they would count as keys: no setup instructions, and the last working one could be removed.
    expect(prepared("https://old.example.com", "https://engine.tail1.ts.net")).toBe(0);
  });

  it("keeps them at the same host, another port alike, where they still sign in", () => {
    expect(prepared("https://board.example.com", "https://board.example.com:8443")).toBe(1);
  });
});
