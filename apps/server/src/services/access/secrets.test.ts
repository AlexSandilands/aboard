import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, brandEnv, localCortexEnv } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { openServerStore } from "../../boards/store.ts";
import { loadConfig } from "../../config.ts";
import { COOKIE_SECRET_FILE } from "../../signInConfig.ts";
import { scrub } from "../../logging.ts";
import { createTestHarness, TEST_SIGN_IN } from "../../test/harness.ts";
import { createKeyPair } from "../../integrations/backup/deployKey.ts";
import { createCore } from "../core.ts";
import { createRepos } from "../../db/repos/index.ts";
import { createSecretsService, createServerSecretsService } from "./secrets.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-secrets-`));
  dirs.push(dir);
  return dir;
};

describe("secrets", () => {
  const setup = () => {
    const h = createTestHarness({ role: "cortex" });
    const core = createCore({
      db: h.db,
      bus: h.bus,
      repos: createRepos(h.db),
      t3Status: () => h.integrations.t3Status(),
    });
    return { ...h, with: (cookieSecret: string | null) => createSecretsService(core, cookieSecret) };
  };

  it("come back with the same cookie secret only, and aren't in the database as they are", () => {
    const { services, db, with: withSecret } = setup();
    services.secrets.set("a", "the value");
    expect(services.secrets.get("a")).toEqual({ state: "ok", value: "the value" });
    expect(withSecret(TEST_SIGN_IN.cookieSecret).get("a")).toEqual({ state: "ok", value: "the value" });
    expect(withSecret("something else").get("a")).toEqual({ state: "unreadable" });
    expect(withSecret(null).get("a")).toEqual({ state: "unreadable" });
    expect(JSON.stringify(db.prepare("SELECT * FROM secrets").all())).not.toContain("the value");
    services.secrets.remove("a");
    expect(services.secrets.get("a")).toEqual({ state: "none" });
  });

  it("can't stand in for one another, or be changed", () => {
    const { services, db } = setup();
    services.secrets.set("a", "one");
    services.secrets.set("b", "two");
    db.exec("UPDATE secrets SET sealed = (SELECT sealed FROM secrets WHERE name = 'a') WHERE name = 'b'");
    expect(services.secrets.get("b")).toEqual({ state: "unreadable" });
    db.exec("UPDATE secrets SET sealed = 'v1.AAAA' WHERE name = 'a'");
    expect(services.secrets.get("a")).toEqual({ state: "unreadable" });
  });

  it("aren't kept by a machine's own server", () => {
    expect(() => createTestHarness({ role: "runner" }).services.secrets.set("a", "x")).toThrow("in the cloud");
  });

  it("stay out of a backup, and a private key out of the log", () => {
    const { services } = setup();
    const { privateKey } = createKeyPair("test");
    services.secrets.set("a", privateKey);
    expect(Object.keys(services.backup.dump())).not.toContain("secrets");
    expect(scrub(`it failed:\n${privateKey}after`)).toBe("it failed:\n***\nafter");
  });
});

describe("a local Cortex's secrets across a restart", () => {
  // What the desktop app, the service and `--cortex` start this computer's Cortex with: no cookie secret in it.
  const startEnv = (home: string, extra: Record<string, string> = {}) => ({
    ...localCortexEnv({ [brandEnv("CORTEX_HOME")]: home, ...extra }, { home: join(home, "runner"), port: 1 }),
    [brandEnv("WEB_DIST")]: join(home, "web"),
    [brandEnv("BOARD_HOME")]: join(home, "old"),
  });

  it("reads the GitHub App and the backup's deploy key it kept before the restart", () => {
    const home = tempDir();
    const { db, bus } = createTestHarness({ role: "cortex" });
    const core = createCore({ db, bus, repos: createRepos(db), t3Status: () => ({}) as never });
    const start = () => {
      const config = loadConfig(startEnv(home));
      const server = openServerStore(join(config.homeDir, "server.sqlite"));
      const cookieSecret = config.signIn!.cookieSecret;
      return {
        server,
        app: createServerSecretsService({ server, now: () => new Date() }, cookieSecret),
        board: createSecretsService(core, cookieSecret),
      };
    };
    const first = start();
    first.app.set("githubApp", JSON.stringify({ appId: 1, pem: "app key" }));
    first.board.set("backupKey", "deploy key");
    const before = [first.app.get("githubApp").state, first.board.get("backupKey").state];
    first.server.close();

    const second = start();
    const after = [second.app.get("githubApp").state, second.board.get("backupKey").state];
    second.server.close();
    expect({ before, after }).toEqual({ before: ["ok", "ok"], after: ["ok", "ok"] });
  });

  it("keeps the secret in its data dir, for its user only, and the variable still wins", () => {
    const home = tempDir();
    const first = loadConfig(startEnv(home)).signIn!.cookieSecret;
    expect(loadConfig(startEnv(home)).signIn!.cookieSecret).toBe(first);
    // Windows has no such bits.
    const mode = process.platform === "win32" ? 0o600 : statSync(join(home, COOKIE_SECRET_FILE)).mode & 0o777;
    expect(mode).toBe(0o600);
    const set = "0123456789abcdef0123456789abcdef";
    expect(loadConfig(startEnv(home, { [brandEnv("COOKIE_SECRET")]: set })).signIn!.cookieSecret).toBe(set);
    // Another computer's Cortex, or a new data dir, makes its own.
    expect(loadConfig(startEnv(tempDir())).signIn!.cookieSecret).not.toBe(first);
  });
});
