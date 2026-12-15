import { describe, expect, it } from "vitest";
import { brandEnv } from "./brand.ts";
import {
  DESKTOP_SANDBOX_ENV,
  DesktopBoards,
  desktopSandboxEnv,
  parseCortexAddress,
  readDesktopSandbox,
  splitReleaseNotes,
} from "./desktop.ts";

const sandbox = { home: "/tmp/sandbox-wt", serverPort: 51_234, webPort: 51_235 };
const realHome = "/home/me/.board";

describe("desktopSandboxEnv", () => {
  const env = desktopSandboxEnv(
    {
      PATH: "/bin",
      ELECTRON_RUN_AS_NODE: "1",
      [brandEnv("TOKEN")]: "secret",
      [brandEnv("HOME")]: realHome,
    },
    sandbox,
  );

  it("points the shell at the sandbox's server and Vite", () => {
    expect(env[brandEnv("PORT")]).toBe("51234");
    expect(env[brandEnv("WEB_PORT")]).toBe("51235");
    expect(env[brandEnv("DEV_URL")]).toBe("http://127.0.0.1:51235/");
    expect(env[DESKTOP_SANDBOX_ENV]).toBe(sandbox.home);
    expect(env.PATH).toBe("/bin");
  });

  it("drops the user's own token and data dir and run-as-node", () => {
    expect(env[brandEnv("TOKEN")]).toBeUndefined();
    expect(env[brandEnv("HOME")]).toBeUndefined();
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });
});

describe("readDesktopSandbox", () => {
  it("is null for a normal run", () => {
    expect(readDesktopSandbox({ [brandEnv("PORT")]: "4317" }, realHome)).toBeNull();
  });

  it("reads back what desktopSandboxEnv wrote", () => {
    expect(readDesktopSandbox(desktopSandboxEnv({}, sandbox), realHome)).toEqual(sandbox);
  });

  it("refuses the real data dir or anything inside it", () => {
    for (const home of [realHome, `${realHome}/`, "/HOME/me/.board/data", "", "relative/sandbox"]) {
      const env = { ...desktopSandboxEnv({}, sandbox), [DESKTOP_SANDBOX_ENV]: home };
      expect(readDesktopSandbox(env, realHome)).toHaveProperty("error");
    }
    // A sibling that merely shares the prefix is not the real dir.
    const sibling = { ...desktopSandboxEnv({}, sandbox), [DESKTOP_SANDBOX_ENV]: `${realHome}-sandbox` };
    expect(readDesktopSandbox(sibling, realHome)).toMatchObject({ home: `${realHome}-sandbox` });
  });

  it("refuses the real board's ports", () => {
    const onRealServer = desktopSandboxEnv({}, { ...sandbox, serverPort: 4317 });
    expect(readDesktopSandbox(onRealServer, realHome)).toHaveProperty("error");
    const onRealWeb = desktopSandboxEnv({}, { ...sandbox, webPort: 5317 });
    expect(readDesktopSandbox(onRealWeb, realHome)).toHaveProperty("error");
    // No port at all falls back to the real one.
    const noPort = desktopSandboxEnv({}, sandbox);
    delete noPort[brandEnv("PORT")];
    expect(readDesktopSandbox(noPort, realHome)).toHaveProperty("error");
  });

  it("needs the sandbox's Vite on localhost", () => {
    for (const url of [undefined, "", "not a url", "http://example.com:51235/", "http://127.0.0.1/"]) {
      const env = { ...desktopSandboxEnv({}, sandbox), [brandEnv("DEV_URL")]: url };
      expect(readDesktopSandbox(env, realHome)).toHaveProperty("error");
    }
  });
});

describe("splitReleaseNotes", () => {
  it("splits Highlights from Details and drops both headings", () => {
    const body = [
      "## Highlights",
      "",
      "### New",
      "- **Saved views** in the header.",
      "",
      "## Details",
      "",
      "* feat(web): saved views by @me in #118",
      "",
      "**Full Changelog**: https://github.com/o/r/compare/v0.9.0...v0.10.0",
    ].join("\n");
    expect(splitReleaseNotes(body)).toEqual({
      highlights: "### New\n- **Saved views** in the header.",
      details:
        "* feat(web): saved views by @me in #118\n\n**Full Changelog**: https://github.com/o/r/compare/v0.9.0...v0.10.0",
    });
  });

  it("reads an old generated body as details only", () => {
    const body = "## What's Changed\n* fix(desktop): keep the tray icon by @me in #116\n";
    expect(splitReleaseNotes(body)).toEqual({
      highlights: "",
      details: "* fix(desktop): keep the tray icon by @me in #116",
    });
  });

  it("reads a body with neither heading as highlights", () => {
    expect(splitReleaseNotes("Just a note.\n")).toEqual({ highlights: "Just a note.", details: "" });
  });

  it("handles CRLF line endings and a heading's case", () => {
    expect(splitReleaseNotes("## highlights\r\n- One\r\n## DETAILS\r\n* PR #1\r\n")).toEqual({
      highlights: "- One",
      details: "* PR #1",
    });
  });

  it("doesn't split at a Details heading of another level", () => {
    expect(splitReleaseNotes("## Highlights\n### Details of the fix\n- One")).toEqual({
      highlights: "### Details of the fix\n- One",
      details: "",
    });
  });
});

describe("parseCortexAddress", () => {
  it("keeps the origin of an https address, typed with or without the scheme", () => {
    expect(parseCortexAddress("cortex.example.com")).toEqual({ url: "https://cortex.example.com" });
    expect(parseCortexAddress(" https://cortex.example.com/ ")).toEqual({ url: "https://cortex.example.com" });
    expect(parseCortexAddress("https://cortex.example.com:8443")).toEqual({ url: "https://cortex.example.com:8443" });
  });

  it("takes plain http only for this computer", () => {
    expect(parseCortexAddress("http://127.0.0.1:4319")).toEqual({ url: "http://127.0.0.1:4319" });
    expect(parseCortexAddress("http://localhost:4319/")).toEqual({ url: "http://localhost:4319" });
    expect(parseCortexAddress("http://cortex.example.com")).toHaveProperty("error");
  });

  it("refuses what isn't a server's own address", () => {
    expect(parseCortexAddress("")).toHaveProperty("error");
    expect(parseCortexAddress("https://cortex.example.com/b/k3f9x2ab/")).toHaveProperty("error");
    expect(parseCortexAddress("https://cortex.example.com/?task=1")).toHaveProperty("error");
    expect(parseCortexAddress("https://me:secret@cortex.example.com")).toHaveProperty("error");
    expect(parseCortexAddress("ftp://cortex.example.com")).toHaveProperty("error");
    expect(parseCortexAddress("https://")).toHaveProperty("error");
  });
});

describe("DesktopBoards between a page and a shell of other versions", () => {
  const boards = {
    shown: { server: "local", board: null },
    cortexUrl: null,
    groups: [{ server: "local", status: "ok", boards: [], error: null }],
    signIn: { status: "idle", error: null },
  };
  it("reads a shell's answer without what an older shell doesn't send", () => {
    expect(DesktopBoards.parse(boards).canChangeCortex).toBe(false);
  });

  it("keeps what a newer shell sends besides", () => {
    expect(DesktopBoards.safeParse({ ...boards, somethingNew: 1, canChangeCortex: true }).success).toBe(true);
  });

  it("refuses a state it doesn't know, rather than showing it wrong", () => {
    const groups = [{ server: "local", status: "teleporting", boards: [], error: null }];
    expect(DesktopBoards.safeParse({ ...boards, groups }).success).toBe(false);
  });
});
