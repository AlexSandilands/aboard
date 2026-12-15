import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, DEFAULT_CORTEX_PORT, DEFAULT_RUNNER_PORT, DEFAULT_SERVER_PORT, brandEnv } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { boardUrlOf, defaultHomeDir, loadConfig } from "./config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-config-`));
  dirs.push(home);
  return { [brandEnv("HOME")]: home, [brandEnv("WEB_DIST")]: join(home, "web"), ...extra };
}

describe("loadConfig", () => {
  it("is a board that serves its web app by default", () => {
    const config = loadConfig(env());
    expect(config.role).toBe("board");
    expect(config.webDist).not.toBeNull();
  });

  it("is a runner with no web app when started with --runner or the role env var", () => {
    for (const config of [loadConfig(env(), ["--runner"]), loadConfig(env({ [brandEnv("ROLE")]: "runner" }))]) {
      expect(config.role).toBe("runner");
      expect(config.webDist).toBeNull();
    }
  });

  it("gives a runner its own default data dir and port, so it can run beside a board", () => {
    expect(defaultHomeDir("board", "/home/u")).toBe(join("/home/u", `.${BRAND.id}`));
    expect(defaultHomeDir("runner", "/home/u")).toBe(join("/home/u", `.${BRAND.id}-runner`));
    expect(loadConfig(env()).port).toBe(DEFAULT_SERVER_PORT);
    expect(loadConfig(env(), ["--runner"]).port).toBe(DEFAULT_RUNNER_PORT);
    expect(loadConfig(env({ [brandEnv("PORT")]: "5000" }), ["--runner"]).port).toBe(5000);
  });

  it("is a cloud server that serves its web app, with no hosted runner or address beyond this machine", () => {
    const config = loadConfig(env({ [brandEnv("ROLE")]: "cortex", [brandEnv("SIGN_IN")]: "stand-in" }));
    expect(config).toMatchObject({ role: "cortex", port: DEFAULT_CORTEX_PORT, bind: "loopback" });
    expect(config.webDist).not.toBeNull();
    expect(config.hostedRunnerPort).toBeUndefined();
    expect(defaultHomeDir("cortex", "/home/u")).toBe(join("/home/u", `.${BRAND.id}-cortex`));
  });

  it("keeps a cloud server out of every agent app's folder, whatever the environment says", () => {
    const config = loadConfig(
      env({
        [brandEnv("ROLE")]: "cortex",
        [brandEnv("SIGN_IN")]: "stand-in",
        [brandEnv("USER_HOME")]: "/home/u",
        CLAUDE_CONFIG_DIR: "/home/u/.claude",
        COPILOT_HOME: "/home/u/.copilot",
        CODEX_HOME: "/home/u/.codex",
        T3CODE_HOME: "/home/u/.t3",
      }),
    );
    const folders = [
      config.userHome,
      config.t3Home,
      ...Object.values(config.harnessHomes),
      ...Object.values(config.sessionDirs),
    ];
    expect(folders.filter((folder) => !folder.startsWith(config.homeDir))).toEqual([]);
  });

  it("refuses an unknown role rather than starting as a board", () => {
    expect(() => loadConfig(env({ [brandEnv("ROLE")]: "engine" }))).toThrow(/board, runner, cortex/);
  });

  it("listens on this machine only, unless told to listen on the user's network", () => {
    expect(loadConfig(env()).bind).toBe("loopback");
    expect(loadConfig(env(), ["--runner"]).bind).toBe("loopback");
    expect(loadConfig(env({ [brandEnv("BIND")]: "private" }), ["--runner"]).bind).toBe("private");
    expect(loadConfig(env({ [brandEnv("BIND")]: "private" })).bind).toBe("private");
    expect(() => loadConfig(env({ [brandEnv("BIND")]: "0.0.0.0" }), ["--runner"])).toThrow(
      /loopback, private or public/,
    );
  });
});

describe("a cloud server's sign-in", () => {
  const keys = {
    WORKOS_API_KEY: "sk_test_123",
    WORKOS_CLIENT_ID: "client_123",
    WORKOS_REDIRECT_URL: "https://board.example.com/auth/callback",
    COOKIE_SECRET: "0123456789abcdef0123456789abcdef",
    OWNER_EMAIL: "Owner@Example.com",
  };
  /** The role with `extra` on top of the keys; undefined leaves a variable out. */
  const cortex = (extra: Record<string, string | undefined> = {}) => {
    const set = Object.entries({ ROLE: "cortex", ...keys, ...extra }).filter((e): e is [string, string] => !!e[1]);
    return loadConfig(env(Object.fromEntries(set.map(([key, value]) => [brandEnv(key), value]))));
  };

  it("is read from the environment, as pasted", () => {
    expect(cortex({ WORKOS_API_KEY: " sk_test_123\n" }).signIn).toEqual({
      provider: { kind: "workos", apiKey: "sk_test_123", clientId: "client_123" },
      ownerEmail: "owner@example.com",
      redirectUrl: "https://board.example.com/auth/callback",
      cookieSecret: keys.COOKIE_SECRET,
    });
    expect(boardUrlOf(cortex())).toBe("https://board.example.com");
  });

  it("is required, and a server without it says everything that is missing", () => {
    for (const key of Object.keys(keys)) expect(() => cortex({ [key]: undefined })).toThrow(brandEnv(key));
    const nothing = Object.fromEntries(Object.keys(keys).map((key) => [key, undefined]));
    for (const key of Object.keys(keys)) {
      expect(() => cortex({ ...nothing, SIGN_IN: "workos" })).toThrow(brandEnv(key));
    }
    expect(() => cortex({ COOKIE_SECRET: "short" })).toThrow(/32 characters/);
    // Never what a variable holds.
    expect(() => cortex({ COOKIE_SECRET: "short" })).not.toThrow(/"short"/);
    expect(() => cortex({ OWNER_EMAIL: "a@example.com, b@example.com" })).toThrow(/one email address/);
    expect(() => cortex({ SIGN_IN: "none" })).toThrow(/local, workos, stand-in/);
  });

  it("comes back over https to its own callback, or to this computer", () => {
    for (const url of [
      "board.example.com",
      "http://board.example.com/auth/callback",
      "https://board.example.com",
      "https://board.example.com/auth/callback/",
      "https://board.example.com/auth/callback?x=1",
    ]) {
      expect(() => cortex({ WORKOS_REDIRECT_URL: url })).toThrow(brandEnv("WORKOS_REDIRECT_URL"));
    }
    const here = cortex({ WORKOS_REDIRECT_URL: "http://127.0.0.1:4319/auth/callback" });
    expect(boardUrlOf(here)).toBe("http://127.0.0.1:4319");
  });

  it("is open to the internet only behind a proxy it was told of, and never with the stand-in", () => {
    expect(cortex()).toMatchObject({ bind: "loopback", proxy: null });
    expect(cortex({ BIND: "public", PROXY: "railway" })).toMatchObject({ bind: "public", proxy: "railway" });
    expect(() => cortex({ BIND: "public" })).toThrow(brandEnv("PROXY"));
    expect(() => cortex({ PROXY: "nginx" })).toThrow(/must be railway, caddy, tailscale/);
    for (const proxy of ["caddy", "tailscale"])
      expect(cortex({ BIND: "public", PROXY: proxy })).toMatchObject({ proxy });
    expect(cortex({ BIND: "private" })).toMatchObject({ bind: "private", proxy: null });
    expect(() => cortex({ SIGN_IN: "stand-in", BIND: "public", PROXY: "railway" })).toThrow(/lets anyone in/);
    expect(() => cortex({ SIGN_IN: "stand-in", PROXY: "railway" })).toThrow(/lets anyone in/);
    expect(() => cortex({ SIGN_IN: "stand-in", BIND: "private" })).toThrow(/lets anyone in/);
    for (const args of [[], ["--runner"]]) {
      expect(() => loadConfig(env({ [brandEnv("BIND")]: "public" }), args)).toThrow(/cloud server/);
    }
  });

  it("is local, for this computer only, when nothing says otherwise, and never on an exposed address", () => {
    const nothing = Object.fromEntries(Object.keys(keys).map((key) => [key, undefined]));
    const here = cortex(nothing);
    expect(here.signIn).toMatchObject({ provider: { kind: "local" }, redirectUrl: null });
    expect(boardUrlOf(here)).toBe(`http://127.0.0.1:${DEFAULT_CORTEX_PORT}`);
    // Other computers on the user's network reach it with a credential (publicGuard.ts).
    expect(cortex({ ...nothing, BIND: "private" }).signIn?.provider.kind).toBe("local");
    expect(cortex({ ...nothing, SIGN_IN: "local", BIND: "private" }).signIn?.provider.kind).toBe("local");
    // Set up for WorkOS, it signs in with WorkOS, also on this computer's own address.
    expect(cortex({ WORKOS_REDIRECT_URL: "http://127.0.0.1:4319/auth/callback" }).signIn?.provider.kind).toBe("workos");
    expect(() => cortex({ ...nothing, WORKOS_API_KEY: "sk_test_123" })).toThrow(brandEnv("OWNER_EMAIL"));
    // Exposed, it needs WorkOS, and says so rather than let everyone in as the owner.
    expect(() => cortex({ ...nothing, BIND: "public", PROXY: "railway" })).toThrow(brandEnv("WORKOS_API_KEY"));
    for (const exposed of [{ BIND: "public", PROXY: "railway" }, { PROXY: "tailscale" }]) {
      expect(() => cortex({ ...nothing, SIGN_IN: "local", ...exposed })).toThrow(/SIGN_IN=workos/);
    }
  });

  it("runs this computer's runner inside a local Cortex, in the runner's own data dir, unless it is switched off", () => {
    const nothing = Object.fromEntries(Object.keys(keys).map((key) => [key, undefined]));
    const here = cortex({ ...nothing, RUNNER_HOME: "/tmp/runner-home", USER_HOME: "/home/u" });
    expect(here.localRunner).toMatchObject({
      homeDir: "/tmp/runner-home",
      port: DEFAULT_RUNNER_PORT,
      userHome: "/home/u",
    });
    // Cortex itself still reads none of this computer's agent apps.
    expect(here.userHome.startsWith(here.homeDir)).toBe(true);
    expect(cortex({ ...nothing, RUNNER_PORT: "5000" }).localRunner?.port).toBe(5000);
    expect(cortex({ ...nothing }).localRunner?.homeDir).toBe(defaultHomeDir("runner"));
    expect(cortex({ ...nothing, LOCAL_RUNNER: "off" }).localRunner).toBeNull();
    // A Cortex that signs in with WorkOS is likely in the cloud, with no agents: only when told.
    expect(cortex().localRunner).toBeNull();
    expect(cortex({ LOCAL_RUNNER: "on" }).localRunner).not.toBeNull();
    expect(() => cortex({ LOCAL_RUNNER: "yes" })).toThrow(/on or off/);
    expect(loadConfig(env()).localRunner).toBeUndefined();
  });

  it("takes no token for the whole server", () => {
    expect(() => cortex({ TOKEN: "secret" })).toThrow(brandEnv("TOKEN"));
    expect(loadConfig(env({ [brandEnv("TOKEN")]: "secret" }))).toMatchObject({ token: "secret" });
    expect(loadConfig(env()).signIn).toBeUndefined();
  });
});
