import { describe, expect, it } from "vitest";
import { brandEnv } from "./brand.ts";
import { DESKTOP_SANDBOX_ENV, desktopSandboxEnv, parseCortexAddress, readDesktopSandbox } from "./desktop.ts";

const sandbox = {
  home: "/tmp/sandbox-wt",
  serverPort: 51_234,
  webPort: 51_235,
  runner: { home: "/tmp/sandbox-wt/local-runner", port: 51_236 },
};
const realHome = "/home/me/.board";

describe("desktopSandboxEnv", () => {
  const env = desktopSandboxEnv(
    {
      PATH: "/bin",
      ELECTRON_RUN_AS_NODE: "1",
      [brandEnv("TOKEN")]: "secret",
      [brandEnv("HOME")]: realHome,
      [brandEnv("CORTEX_HOME")]: `${realHome}-cortex`,
      [brandEnv("RUNNER_HOME")]: `${realHome}-runner`,
      [brandEnv("RUNNER_PORT")]: "4318",
    },
    sandbox,
  );

  it("drops the user's own token and data dir and run-as-node", () => {
    expect(env[brandEnv("TOKEN")]).toBeUndefined();
    expect(env[brandEnv("HOME")]).toBeUndefined();
    expect(env[brandEnv("CORTEX_HOME")]).toBeUndefined();
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });
});

describe("readDesktopSandbox", () => {
  it("refuses a real data dir or anything inside it", () => {
    const homes = [realHome, `${realHome}/`, "/HOME/me/.board/data", `${realHome}-cortex`, `${realHome}-runner/x`];
    for (const home of [...homes, "", "relative/sandbox"]) {
      const env = {
        ...desktopSandboxEnv({}, { ...sandbox, runner: { ...sandbox.runner, home: `${home}/local-runner` } }),
        [DESKTOP_SANDBOX_ENV]: home,
      };
      expect([home, readDesktopSandbox(env, realHome)]).toEqual([
        home,
        expect.objectContaining({ error: expect.any(String) }),
      ]);
    }
    // A sibling that merely shares the prefix is not the real dir.
    const siblingHome = `${realHome}-sandbox`;
    const sibling = desktopSandboxEnv(
      {},
      { ...sandbox, home: siblingHome, runner: { ...sandbox.runner, home: `${siblingHome}/r` } },
    );
    expect(readDesktopSandbox(sibling, realHome)).toMatchObject({ home: siblingHome });
  });

  it("refuses the real servers' ports, an older install's board's too", () => {
    for (const port of [4317, 4318, 4319, 5317]) {
      for (const env of [
        desktopSandboxEnv({}, { ...sandbox, serverPort: port }),
        desktopSandboxEnv({}, { ...sandbox, webPort: port }),
        desktopSandboxEnv({}, { ...sandbox, runner: { ...sandbox.runner, port } }),
      ]) {
        expect(readDesktopSandbox(env, realHome)).toHaveProperty("error");
      }
    }
    // No port at all falls back to the real one.
    for (const name of ["CORTEX_PORT", "RUNNER_PORT"]) {
      const noPort = desktopSandboxEnv({}, sandbox);
      delete noPort[brandEnv(name)];
      expect([name, readDesktopSandbox(noPort, realHome)]).toEqual([
        name,
        expect.objectContaining({ error: expect.any(String) }),
      ]);
    }
  });
});

describe("parseCortexAddress", () => {
  it("takes plain http only for this computer", () => {
    expect(parseCortexAddress("http://127.0.0.1:4319")).toEqual({ url: "http://127.0.0.1:4319" });
    expect(parseCortexAddress("http://localhost:4319/")).toEqual({ url: "http://localhost:4319" });
    expect(parseCortexAddress("http://cortex.example.com")).toHaveProperty("error");
  });
});
