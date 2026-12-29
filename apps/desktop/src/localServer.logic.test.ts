import { join } from "node:path";
import { BRAND, Health, brandEnv } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  FOLLOWED_MOVE,
  afterLocalStart,
  localCortexUrl,
  managedServer,
  oldBoardPlace,
  runnerPlace,
  sandboxPlaceProblem,
  ownServerProblem,
  serviceHandover,
  withEnv,
} from "./localServer.logic.ts";
import { isOwnHealth } from "./shell.logic.ts";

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

  it("takes Cortex's own port and data dir, and the runner's, from their variables", () => {
    const env = {
      [brandEnv("CORTEX_PORT")]: "5000",
      [brandEnv("CORTEX_HOME")]: "/data/cortex",
      [brandEnv("RUNNER_HOME")]: "/data/runner",
      [brandEnv("RUNNER_PORT")]: "5001",
    };
    const cortex = plan("this-computer", env);
    expect(cortex.port).toBe(5000);
    expect(cortex.env[brandEnv("PORT")]).toBe("5000");
    expect(cortex.env[brandEnv("HOME")]).toBe("/data/cortex");
    expect(cortex.env[brandEnv("RUNNER_HOME")]).toBe("/data/runner");
    expect(localCortexUrl(env)).toBe("http://127.0.0.1:5000");
    expect(localCortexUrl({})).toBe("http://127.0.0.1:4319");
    expect(runnerPlace(env, HOME)).toEqual({ home: "/data/runner", port: 5001 });
  });

  it("offers the old board folder the Cortex it starts reads", () => {
    const [own, set] = [join(HOME, `.${BRAND.id}`), "/data/board"];
    expect(oldBoardPlace({}, HOME)).toBe(own);
    expect(oldBoardPlace({ [brandEnv("HOME")]: set }, HOME)).toBe(set);
    expect(oldBoardPlace({ [brandEnv("HOME")]: "/data/other", [brandEnv("BOARD_HOME")]: set }, HOME)).toBe(set);
    for (const env of [{}, { [brandEnv("HOME")]: set }, { [brandEnv("BOARD_HOME")]: set }]) {
      expect(plan("this-computer", env).env[brandEnv("BOARD_HOME")] ?? own).toBe(oldBoardPlace(env, HOME));
    }
  });

  it("runs the runner alone for a Cortex elsewhere", () => {
    expect(plan("elsewhere")).toMatchObject({
      role: "runner",
      port: 4318,
      args: ["--runner"],
      servicePart: "runner",
      env: { [brandEnv("HOME")]: RUNNER_HOME, [brandEnv("PORT")]: "4318" },
    });
  });

  it("attaches only to a server of ours in the role it wants", () => {
    const health = (role: string) => Health.parse({ ok: true, id: BRAND.id, version: "1", role });
    expect(isOwnHealth(health("cortex"), "cortex")).toBe(true);
    expect(isOwnHealth(health("runner"), "cortex")).toBe(false);
    expect(isOwnHealth(health("board"), "cortex")).toBe(false);
    expect(isOwnHealth(health("runner"), "runner")).toBe(true);
    expect(isOwnHealth({ ok: true, id: "other", version: "1", role: "cortex" }, "cortex")).toBe(false);
  });
});

describe("handing the background service over to the choice", () => {
  const on =
    (...parts: string[]) =>
    (part: string) =>
      parts.includes(part);

  it("asks nothing of a computer without the service", () => {
    expect(serviceHandover("this-computer", on())).toEqual([]);
    expect(serviceHandover("elsewhere", on())).toEqual([]);
  });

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

  it("goes to a server that was moved to this computer, at its own address, whatever the app showed", () => {
    for (const setup of ["elsewhere", "this-computer", null] as const) {
      expect(ownServerProblem({ setup, to: ownUrl, ownUrl }, on("cortex"))).toBeNull();
    }
  });

  it("doesn't leave the server that was moved here for another, which would stop it", () => {
    for (const setup of ["elsewhere", "this-computer", null] as const) {
      expect(ownServerProblem({ setup, to, ownUrl }, on("cortex"))).toContain(`at ${ownUrl}. Switching to another`);
    }
    // One the user switched on, whose address the app doesn't know.
    expect(ownServerProblem({ setup: "elsewhere", to, ownUrl: null }, on("cortex"))).toMatch(/would stop it/);
  });

  it("takes any address where the service runs no Cortex, or this computer's own, which is being left", () => {
    expect(ownServerProblem({ setup: "elsewhere", to, ownUrl: null }, on("runner"))).toBeNull();
    expect(ownServerProblem({ setup: "this-computer", to, ownUrl: null }, on("cortex"))).toBeNull();
    expect(ownServerProblem({ setup: null, to, ownUrl: null }, on("cortex"))).toBeNull();
  });
});

describe("the sandbox shell's Cortex and runner", () => {
  const SANDBOX = join("/tmp", "sandbox-1");
  const env = {
    [brandEnv("CORTEX_PORT")]: "47001",
    [brandEnv("RUNNER_PORT")]: "47002",
    [brandEnv("RUNNER_HOME")]: join(SANDBOX, "cortex", "runner"),
  };

  it("takes the sandbox's own", () => {
    expect(sandboxPlaceProblem(env, SANDBOX)).toBeNull();
  });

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

describe("what the app does once this computer's start is done", () => {
  it("shows the server, or joins the Cortex chosen", () => {
    expect(afterLocalStart(null, "this-computer")).toBe("show");
    expect(afterLocalStart(null, "elsewhere")).toBe("join");
    expect(afterLocalStart(null, null)).toBe("show");
  });

  // Following the server where it moved showed a page already: the address that didn't answer, or the server there,
  // and joined it. Showing again would put "starting" over the first, and join twice.
  it("does nothing once following a move showed a page", () => {
    expect(afterLocalStart(FOLLOWED_MOVE, "this-computer")).toBe("nothing");
    expect(afterLocalStart(FOLLOWED_MOVE, "elsewhere")).toBe("nothing");
  });
});
