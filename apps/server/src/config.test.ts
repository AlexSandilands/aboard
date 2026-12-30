import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, DEFAULT_CORTEX_PORT, DEFAULT_RUNNER_PORT, brandEnv } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardUrlOf, defaultHomeDir, listeningOn, loadConfig, oldBoardHomeOf, serviceConfigs } from "./config.ts";
import { loadSignIn } from "./signInConfig.ts";

const dirs: string[] = [];
// The default data dirs are under the user's home: a test reads a throwaway one, never the real folders.
beforeEach(() => {
  const user = mkdtempSync(join(tmpdir(), `${BRAND.id}-user-`));
  dirs.push(user);
  vi.stubEnv("HOME", user);
  vi.stubEnv("USERPROFILE", user);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A Cortex for this computer only, which starts with nothing else set. */
const LOCAL = { [brandEnv("SIGN_IN")]: "local" };

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-config-`));
  dirs.push(home);
  return { [brandEnv("HOME")]: home, [brandEnv("WEB_DIST")]: join(home, "web"), ...extra };
}

describe("loadConfig", () => {
  it("reads what started a Cortex, and says it is something else when nothing did", () => {
    const startedBy = (value: string) => loadConfig(env({ ...LOCAL, [brandEnv("RUN_BY")]: value })).startedBy;
    expect(startedBy("docker")).toBe("docker");
    expect(startedBy(" ")).toBe("other");
    expect(loadConfig(env(LOCAL)).startedBy).toBe("other");
    // A build from source is told by its version.
    expect(() => startedBy("source")).toThrow(/RUN_BY must be service, docker, railway, desktop, other/);
    expect(loadConfig(env({ [brandEnv("RUN_BY")]: "docker" }), ["--runner"]).startedBy).toBeUndefined();
    const page = (value: string) => loadConfig(env({ ...LOCAL, [brandEnv("HOST_PAGE")]: value })).hostPage;
    expect(page("https://railway.com/project/p")).toBe("https://railway.com/project/p");
    expect(page("")).toBeNull();
    // It becomes a link.
    expect(() => page("javascript:alert(1)")).toThrow("HOST_PAGE must be an http or https address");
  });

  it("reads what the image's entry point says of the image, and nothing elsewhere", () => {
    const image = (version: string, level: string, volume: string) =>
      loadConfig(
        env({
          ...LOCAL,
          [brandEnv("IMAGE_VERSION")]: version,
          [brandEnv("IMAGE_LEVEL")]: level,
          [brandEnv("IMAGE_VOLUME")]: volume,
        }),
      ).image;
    expect(image("1.4.2", "1", "1")).toEqual({ version: "1.4.2", level: 1, volume: true });
    expect(image("1.4.2", "3", "0")).toEqual({ version: "1.4.2", level: 3, volume: false });
    expect(image("", "1", "1")).toBeUndefined();
    expect(() => image("1.4.2", "", "1")).toThrow("IMAGE_LEVEL must be a number");
  });

  it("is a Cortex that serves its web app by default, and asks how its owner signs in", () => {
    const config = loadConfig(env(LOCAL));
    expect(config.role).toBe("cortex");
    expect(config.webDist).not.toBeNull();
    expect(() => loadConfig(env())).toThrow(`${brandEnv("SIGN_IN")}=local`);
  });

  it("is a runner with no web app when started with --runner or the role env var", () => {
    for (const config of [loadConfig(env(), ["--runner"]), loadConfig(env({ [brandEnv("ROLE")]: "runner" }))]) {
      expect(config.role).toBe("runner");
      expect(config.webDist).toBeNull();
    }
  });

  it("gives a runner its own default data dir and port, so it can run beside a Cortex", () => {
    expect(defaultHomeDir("cortex", "/home/u")).toBe(join("/home/u", `.${BRAND.id}-cortex`));
    expect(defaultHomeDir("runner", "/home/u")).toBe(join("/home/u", `.${BRAND.id}-runner`));
    expect(loadConfig(env(LOCAL)).port).toBe(DEFAULT_CORTEX_PORT);
    expect(loadConfig(env(), ["--runner"]).port).toBe(DEFAULT_RUNNER_PORT);
    expect(loadConfig(env({ [brandEnv("PORT")]: "5000" }), ["--runner"]).port).toBe(5000);
  });

  it("is a cloud server that serves its web app, with no address beyond this machine", () => {
    const config = loadConfig(env({ [brandEnv("ROLE")]: "cortex", [brandEnv("SIGN_IN")]: "stand-in" }));
    expect(config).toMatchObject({ role: "cortex", port: DEFAULT_CORTEX_PORT, bind: "loopback" });
    expect(config.webDist).not.toBeNull();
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

  it("refuses an unknown role, the old board's too, rather than starting as a Cortex", () => {
    for (const role of ["engine", "board"]) {
      expect(() => loadConfig(env({ ...LOCAL, [brandEnv("ROLE")]: role }))).toThrow(/runner, cortex/);
    }
  });

  it("keeps the old board server's data dir only as the place its boards are brought in from", () => {
    expect(oldBoardHomeOf({}, "/home/u")).toBe(join("/home/u", `.${BRAND.id}`));
    expect(oldBoardHomeOf({ [brandEnv("BOARD_HOME")]: "/elsewhere" }, "/home/u")).toBe("/elsewhere");
    const config = loadConfig(env({ ...LOCAL, [brandEnv("BOARD_HOME")]: "/elsewhere" }));
    expect(config.oldBoardHome).toBe("/elsewhere");
    expect(config.homeDir).not.toBe("/elsewhere");
    expect(loadConfig(env(), ["--runner"]).oldBoardHome).toBeUndefined();
  });

  it("listens on this machine only, unless told to listen on the user's network", () => {
    expect(loadConfig(env(LOCAL)).bind).toBe("loopback");
    expect(loadConfig(env(), ["--runner"]).bind).toBe("loopback");
    expect(loadConfig(env({ [brandEnv("BIND")]: "private" }), ["--runner"]).bind).toBe("private");
    expect(loadConfig(env({ ...LOCAL, [brandEnv("BIND")]: "private" })).bind).toBe("private");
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
      origin: "https://board.example.com",
      cookieSecret: keys.COOKIE_SECRET,
    });
    expect(boardUrlOf(cortex())).toBe("https://board.example.com");
  });

  it("is required, and a server without it says everything that is missing", () => {
    // Without its redirect URL, a WorkOS server needs the address under its own name.
    const named = (key: string) => brandEnv(key === "WORKOS_REDIRECT_URL" ? "PUBLIC_URL" : key);
    for (const key of Object.keys(keys)) expect(() => cortex({ [key]: undefined })).toThrow(named(key));
    const nothing = Object.fromEntries(Object.keys(keys).map((key) => [key, undefined]));
    for (const key of Object.keys(keys)) {
      expect(() => cortex({ ...nothing, SIGN_IN: "workos" })).toThrow(named(key));
    }
    expect(() => cortex({ COOKIE_SECRET: "short" })).toThrow(/32 characters/);
    // Never what a variable holds.
    expect(() => cortex({ COOKIE_SECRET: "short" })).not.toThrow(/"short"/);
    expect(() => cortex({ OWNER_EMAIL: "a@example.com, b@example.com" })).toThrow(/one email address/);
    expect(() => cortex({ SIGN_IN: "none" })).toThrow(/local, tailscale, oidc, passkey, workos, stand-in/);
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
    expect(() => loadConfig(env({ [brandEnv("BIND")]: "public" }))).toThrow(brandEnv("PROXY"));
    expect(() => loadConfig(env({ [brandEnv("BIND")]: "public" }), ["--runner"])).toThrow(/cloud server/);
  });

  it("takes its address from PUBLIC_URL, or from WorkOS's redirect URL as a server set up before it did", () => {
    const moved = cortex({ WORKOS_REDIRECT_URL: undefined, PUBLIC_URL: "https://board.example.com" });
    expect(moved.signIn?.origin).toBe("https://board.example.com");
    expect(boardUrlOf(moved)).toBe("https://board.example.com");
    // Both, when they agree; a slash at the end is the same address.
    expect(cortex({ PUBLIC_URL: "https://board.example.com/" }).signIn?.origin).toBe("https://board.example.com");
    expect(() => cortex({ PUBLIC_URL: "https://other.example.com" })).toThrow(brandEnv("WORKOS_REDIRECT_URL"));
    for (const url of [
      "board.example.com",
      "http://board.example.com",
      "https://board.example.com/board",
      "https://board.example.com/?x=1",
    ]) {
      expect(() => cortex({ WORKOS_REDIRECT_URL: undefined, PUBLIC_URL: url })).toThrow(brandEnv("PUBLIC_URL"));
    }
    expect(cortex({ WORKOS_REDIRECT_URL: undefined, PUBLIC_URL: "http://localhost:4319" }).signIn?.origin).toBe(
      "http://localhost:4319",
    );
  });

  /** A server of `kind` with only what `extra` sets beside the cookie secret. */
  const only = (kind: string, extra: Record<string, string | undefined> = {}) =>
    cortex({
      ...Object.fromEntries(Object.keys(keys).map((key) => [key, undefined])),
      SIGN_IN: kind,
      COOKIE_SECRET: keys.COOKIE_SECRET,
      ...extra,
    });

  // On Windows it is refused, which the next test checks.
  it.skipIf(process.platform === "win32")(
    "signs in with Tailscale only behind tailscale serve on this computer",
    () => {
      const tailnet = { PROXY: "tailscale", PUBLIC_URL: "https://engine.tail1234.ts.net", OWNER_EMAIL: "Alex@GitHub" };
      expect(only("tailscale", tailnet).signIn).toEqual({
        provider: { kind: "tailscale" },
        ownerEmail: "alex@github",
        origin: "https://engine.tail1234.ts.net",
        cookieSecret: keys.COOKIE_SECRET,
      });
      // Anything else before it, or other computers reaching it directly, could name whoever they like.
      for (const where of [{ PROXY: undefined }, { PROXY: "caddy" }, { BIND: "private" }, { BIND: "public" }]) {
        expect(() => only("tailscale", { ...tailnet, ...where })).toThrow(`${brandEnv("PROXY")}=tailscale`);
      }
      for (const key of ["PUBLIC_URL", "OWNER_EMAIL"]) {
        expect(() => only("tailscale", { ...tailnet, [key]: undefined })).toThrow(brandEnv(key));
      }
      expect(() => only("tailscale", { ...tailnet, OWNER_EMAIL: "alex" })).toThrow(/one tailnet login/);
      expect(() => only("tailscale", { ...tailnet, COOKIE_SECRET: undefined })).toThrow(brandEnv("COOKIE_SECRET"));
    },
  );

  it("refuses Tailscale sign-in on Windows, where tailscale serve has no Unix socket to reach the server on", () => {
    const tailscaleEnv = {
      [brandEnv("SIGN_IN")]: "tailscale",
      [brandEnv("PUBLIC_URL")]: "https://engine.tail1234.ts.net",
      [brandEnv("OWNER_EMAIL")]: "alex@github",
      [brandEnv("COOKIE_SECRET")]: keys.COOKIE_SECRET,
    };
    const where = { bind: "loopback", proxy: "tailscale" } as const;
    expect(() => loadSignIn(tailscaleEnv, { ...where, platform: "win32" })).toThrow(/can't on Windows/);
    expect(loadSignIn(tailscaleEnv, { ...where, platform: "linux" }).provider).toEqual({ kind: "tailscale" });
  });

  it("signs in with any OpenID Connect provider, on any address", () => {
    const oidc = {
      PUBLIC_URL: "https://board.example.com",
      OIDC_ISSUER: "https://auth.example.com/application/o/board/",
      OIDC_CLIENT_ID: "the-client",
      OIDC_CLIENT_SECRET: "the-secret",
      OWNER_EMAIL: "Owner@Example.com",
    };
    expect(only("oidc", { ...oidc, BIND: "public", PROXY: "caddy" }).signIn).toEqual({
      // Its issuer as written, slash and all: the ID token has to name it exactly.
      provider: { kind: "oidc", issuer: oidc.OIDC_ISSUER, clientId: "the-client", clientSecret: "the-secret" },
      ownerEmail: "owner@example.com",
      origin: "https://board.example.com",
      cookieSecret: keys.COOKIE_SECRET,
    });
    const error = (() => {
      try {
        only("oidc", { PUBLIC_URL: oidc.PUBLIC_URL });
      } catch (thrown) {
        return String(thrown);
      }
    })();
    for (const key of ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OWNER_EMAIL"]) {
      expect(error).toContain(brandEnv(key));
    }
    expect(error).toContain(`${brandEnv("SIGN_IN")}=oidc needs`);
    expect(() => only("oidc", { ...oidc, OIDC_ISSUER: "http://auth.example.com" })).toThrow(brandEnv("OIDC_ISSUER"));
    expect(() => only("oidc", { ...oidc, OIDC_ISSUER: "auth.example.com" })).toThrow(brandEnv("OIDC_ISSUER"));
    expect(() => only("oidc", { ...oidc, PUBLIC_URL: undefined })).toThrow(brandEnv("PUBLIC_URL"));
  });

  it("signs in with the owner's passkeys, which need no address of theirs", () => {
    const passkey = only("passkey", { PUBLIC_URL: "https://board.example.com", BIND: "public", PROXY: "railway" });
    expect(passkey.signIn).toEqual({
      provider: { kind: "passkey" },
      ownerEmail: "",
      origin: "https://board.example.com",
      cookieSecret: keys.COOKIE_SECRET,
    });
    expect(() => only("passkey")).toThrow(brandEnv("PUBLIC_URL"));
    expect(() => only("passkey", { PUBLIC_URL: "https://b.example.com", COOKIE_SECRET: "short" })).toThrow(/32/);
  });

  it("is local only when chosen, for this computer only, and never on an exposed address", () => {
    const nothing = Object.fromEntries(Object.keys(keys).map((key) => [key, undefined]));
    // Unset, it is WorkOS, which won't start without its variables and names `local` as the other way.
    expect(() => cortex(nothing)).toThrow(brandEnv("WORKOS_API_KEY"));
    expect(() => cortex(nothing)).toThrow(`${brandEnv("SIGN_IN")}=local`);
    expect(() => cortex({ ...nothing, BIND: "private" })).toThrow(brandEnv("WORKOS_API_KEY"));
    const here = cortex({ ...nothing, SIGN_IN: "local" });
    expect(here.signIn).toMatchObject({ provider: { kind: "local" }, origin: null });
    // Not built, as under `pnpm dev`: its pages are Vite's (the next test has the rest).
    expect(boardUrlOf({ ...here, webDist: null })).toBe(`http://127.0.0.1:${here.webPort}`);
    // Other computers on the user's network reach it with a credential (publicGuard.ts).
    expect(cortex({ ...nothing, SIGN_IN: "local", BIND: "private" }).signIn?.provider.kind).toBe("local");
    // Exposed, it needs WorkOS, and says so rather than let everyone in as the owner.
    expect(() => cortex({ ...nothing, BIND: "public", PROXY: "railway" })).toThrow(brandEnv("WORKOS_API_KEY"));
    for (const exposed of [{ BIND: "public", PROXY: "railway" }, { PROXY: "tailscale" }]) {
      expect(() => cortex({ ...nothing, SIGN_IN: "local", ...exposed })).toThrow(
        /SIGN_IN=passkey, oidc, tailscale or workos/,
      );
    }
  });

  it("links to the board where the user opens it: the sign-in's origin, else Cortex when it serves the web app, else Vite", () => {
    const nothing = Object.fromEntries(Object.keys(keys).map((key) => [key, undefined]));
    const built = mkdtempSync(join(tmpdir(), "web-dist-"));
    try {
      // `pnpm dev` and the sandbox: no built web app, so the board is Vite's page.
      const dev = cortex({ ...nothing, SIGN_IN: "local", WEB_DIST: join(built, "missing"), WEB_PORT: "5999" });
      expect(boardUrlOf(dev)).toBe("http://127.0.0.1:5999");
      // Installed: Cortex serves the built web app itself.
      expect(boardUrlOf(cortex({ ...nothing, SIGN_IN: "local", WEB_DIST: built, WEB_PORT: "5999" }))).toBe(
        `http://127.0.0.1:${DEFAULT_CORTEX_PORT}`,
      );
      // In the cloud, the address its owner signs in at, built or not.
      expect(boardUrlOf(cortex({ WEB_DIST: join(built, "missing") }))).toBe("https://board.example.com");
    } finally {
      rmSync(built, { recursive: true, force: true });
    }
  });

  it("runs this computer's runner inside a local Cortex, in the runner's own data dir, unless it is switched off", () => {
    const nothing = { ...Object.fromEntries(Object.keys(keys).map((key) => [key, undefined])), SIGN_IN: "local" };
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
    expect(loadConfig(env(), ["--runner"]).localRunner).toBeUndefined();
  });

  // An empty data dir is unset too, which is the real default folder, so it isn't tried here.
  it("takes an empty port as unset, and refuses a port that isn't one", () => {
    expect(loadConfig(env({ [brandEnv("PORT")]: "" }), ["--runner"]).port).toBe(DEFAULT_RUNNER_PORT);
    expect(cortex({ PORT: "", RUNNER_PORT: "", LOCAL_RUNNER: "on" })).toMatchObject({
      port: DEFAULT_CORTEX_PORT,
      localRunner: { port: DEFAULT_RUNNER_PORT },
    });
    expect(() => cortex({ PORT: "abc" })).toThrow(`${brandEnv("PORT")} must be a port number`);
  });

  it("takes no token for the whole server", () => {
    expect(() => cortex({ TOKEN: "secret" })).toThrow(brandEnv("TOKEN"));
    expect(() => loadConfig(env({ ...LOCAL, [brandEnv("TOKEN")]: "secret" }))).toThrow(brandEnv("TOKEN"));
    expect(loadConfig(env({ [brandEnv("TOKEN")]: "secret" }), ["--runner"])).toMatchObject({ token: "secret" });
    expect(loadConfig(env(), ["--runner"]).signIn).toBeUndefined();
  });
});

describe("the background service's servers", () => {
  it("runs this computer's Cortex with local sign-in and the service runner's data dir and port, whatever is set", () => {
    const base = env({
      [brandEnv("PORT")]: "4400",
      [brandEnv("CORTEX_PORT")]: "4500",
      [brandEnv("CORTEX_HOME")]: mkdtempSync(join(tmpdir(), `${BRAND.id}-config-cortex-`)),
      // An unset SIGN_IN would be WorkOS, which wouldn't start: the service never leaves it to that.
      [brandEnv("SIGN_IN")]: "workos",
      [brandEnv("LOCAL_RUNNER")]: "off",
      // An install from before Cortex served every board; the service sets each server's role itself.
      [brandEnv("ROLE")]: "board",
    });
    dirs.push(base[brandEnv("CORTEX_HOME")]!);
    const { runner, cortex } = serviceConfigs(base);
    expect(runner).toMatchObject({ role: "runner", port: 4400, homeDir: base[brandEnv("HOME")] });
    const local = cortex();
    expect(local).toMatchObject({ role: "cortex", port: 4500, homeDir: base[brandEnv("CORTEX_HOME")] });
    expect(local.signIn?.provider.kind).toBe("local");
    expect(local.localRunner).toMatchObject({ homeDir: runner.homeDir, port: 4400 });
    // A proxy is still refused: local sign-in can't see past one.
    expect(() => serviceConfigs({ ...base, [brandEnv("PROXY")]: "tailscale" }).cortex()).toThrow(
      /SIGN_IN=local lets in whoever is on this computer/,
    );
  });

  it("says the service runs Cortex, and what the service was installed with", () => {
    const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-config-cortex-`));
    dirs.push(home);
    const set = { [brandEnv("CORTEX_HOME")]: home, [brandEnv("CORTEX_PORT")]: "4500" };
    // A shell's own `RUN_BY` says nothing about the service.
    const base = env({ ...set, [brandEnv("RUN_BY")]: "desktop" });
    const cortex = serviceConfigs(base).cortex();
    expect(cortex.startedBy).toBe("service");
    expect(cortex.serviceEnv).toEqual({ ...set, [brandEnv("HOME")]: base[brandEnv("HOME")] });
  });

  it("gives Cortex its own default port, not the runner's", () => {
    const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-config-cortex-`));
    dirs.push(home);
    expect(serviceConfigs(env({ [brandEnv("CORTEX_HOME")]: home })).cortex().port).toBe(DEFAULT_CORTEX_PORT);
  });
});

describe("listeningOn", () => {
  it("says loopback's address, and every interface for the others", () => {
    const host = "127.0.0.1";
    expect(listeningOn({ bind: "loopback", host }, 4319)).toBe("http://127.0.0.1:4319");
    expect(listeningOn({ bind: "private", host }, 4319)).toBe(
      "every network interface, port 4319, for private networks only",
    );
    expect(listeningOn({ bind: "public", host }, 8080)).toBe("every network interface, port 8080, behind its proxy");
  });
});
