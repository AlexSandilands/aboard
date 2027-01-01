import { join } from "node:path";
import { BRAND, brandEnv } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { managedServer, sandboxPlaceProblem, ownServerProblem, serviceHandover, withEnv } from "./localServer.logic.ts";

const HOME = "/home/u";
// Joined as the app joins it, with the platform's separator.
const RUNNER_HOME = join(HOME, `.${BRAND.id}-runner`);
const plan = (setup: Parameters<typeof managedServer>[0], env: Record<string, string> = {}) =>
  managedServer(setup, { env, home: HOME });

describe("the server the app looks after", () => {
  it("runs this computer's Cortex with local sign-in, whatever the environment says, and the runner inside it", () => {
    const cortex = plan("this-computer", {
      [brandEnv("SIGN_IN")]: "workos",
      [brandEnv("HOME")]: "/home/u/.board-data",
      [brandEnv("TOKEN")]: "the runner's",
    });
    expect(cortex).toMatchObject({ role: "cortex", port: 4319, args: [], servicePart: "cortex" });
    // Never left to the default, which is WorkOS and wouldn't start without its variables.
    expect(cortex.env[brandEnv("SIGN_IN")]).toBe("local");
    expect(cortex.env[brandEnv("ROLE")]).toBe("cortex");
    expect(cortex.env[brandEnv("RUN_BY")]).toBe("desktop");
    expect(cortex.env[brandEnv("LOCAL_RUNNER")]).toBe("on");
    expect(cortex.env[brandEnv("RUNNER_HOME")]).toBe(RUNNER_HOME);
    expect(cortex.env[brandEnv("RUNNER_PORT")]).toBe("4318");
    // The old board server's data dir is only where Cortex looks for boards to bring in, and Cortex takes no token.
    const env = withEnv(
      { [brandEnv("HOME")]: "/home/u/.board-data", [brandEnv("TOKEN")]: "x", PATH: "/bin" },
      cortex.env,
    );
    expect(env[brandEnv("HOME")]).toBeUndefined();
    expect(brandEnv("HOME") in env).toBe(false);
    expect(env[brandEnv("TOKEN")]).toBeUndefined();
    expect(env.PATH).toBe("/bin");
  });
});

describe("handing the background service over to the choice", () => {
  const on =
    (...parts: string[]) =>
    (part: string) =>
      parts.includes(part);

  it("switches the service's Cortex on for this computer, in place of its runner", () => {
    expect(serviceHandover("this-computer", on("runner"))).toEqual([["service", "cortex", "on"]]);
    expect(serviceHandover("this-computer", on("cortex"))).toEqual([]);
  });

  it("gives a Cortex elsewhere the service's runner, switching its local Cortex off", () => {
    expect(serviceHandover("elsewhere", on("cortex"))).toEqual([
      ["service", "cortex", "off"],
      ["service", "runner", "on"],
    ]);
    expect(serviceHandover("elsewhere", on("runner"))).toEqual([]);
  });

  const to = "https://board.example.com";
  const ownUrl = "https://here.example.com";

  it("doesn't leave the server that was moved here for another, which would stop it", () => {
    for (const setup of ["elsewhere", "this-computer", null] as const) {
      expect(ownServerProblem({ setup, to, ownUrl }, on("cortex"))).toContain(`at ${ownUrl}. Switching to another`);
    }
    // One the user switched on, whose address the app doesn't know.
    expect(ownServerProblem({ setup: "elsewhere", to, ownUrl: null }, on("cortex"))).toMatch(/would stop it/);
  });
});

describe("the sandbox shell's Cortex and runner", () => {
  const SANDBOX = join("/tmp", "sandbox-1");
  const env = {
    [brandEnv("CORTEX_PORT")]: "47001",
    [brandEnv("RUNNER_PORT")]: "47002",
    [brandEnv("RUNNER_HOME")]: join(SANDBOX, "cortex", "runner"),
  };

  it("refuses this computer's own Cortex and runner", () => {
    expect(sandboxPlaceProblem({ ...env, [brandEnv("CORTEX_PORT")]: undefined }, SANDBOX)).toMatch(/CORTEX_PORT/);
    expect(sandboxPlaceProblem({ ...env, [brandEnv("CORTEX_PORT")]: "4319" }, SANDBOX)).toMatch(/CORTEX_PORT/);
    expect(sandboxPlaceProblem({ ...env, [brandEnv("RUNNER_PORT")]: undefined }, SANDBOX)).toMatch(/RUNNER_PORT/);
    // Left to its default, the runner's data dir is the user's.
    for (const runnerHome of [undefined, "", RUNNER_HOME, SANDBOX, `${SANDBOX}-2`]) {
      expect(sandboxPlaceProblem({ ...env, [brandEnv("RUNNER_HOME")]: runnerHome }, SANDBOX)).toMatch(/RUNNER_HOME/);
    }
  });
});
