import type { CommandName, CommandReply, ServerMoveMachine, ServerMovePreview, ServerMoveView } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stopServers, type BoardsServer } from "../test/boards.ts";
import { commandLine, type CommandLine } from "../test/commandLine.ts";
import { ownerBrowser } from "../test/moves.ts";
import { cortex, seed, until, type Browser } from "../test/serverMoves.ts";
import { onHostIn } from "../test/timeZone.ts";
import type { CommandCaller } from "./types.ts";

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  await stopServers();
  vi.restoreAllMocks();
});

const engine: ServerMoveMachine = {
  id: "m-engine",
  name: "engine",
  connected: true,
  host: {
    service: true,
    platform: "linux",
    tailnetName: "engine.tail1.ts.net",
    port: 4319,
    serveSocket: "/home/me/.cortex/serve/tailscale.sock",
    dataDir: "empty",
    why: null,
  },
  why: null,
};

const PREVIEW: ServerMovePreview = {
  signIn: "passkey",
  onThisComputer: false,
  refusals: [{ kind: "running", message: "Agents are at work.", items: ["Main: #1 Do it"] }],
  counts: { boards: 2, tasks: 4, devices: 3, machines: 2, images: 1 },
  machines: [engine, { id: "m-pi", name: "pi", connected: false, host: null, why: "It isn't connected" }],
  back: null,
};

/** A command line on a server whose machines are as `PREVIEW` has them, and that starts no real move. */
async function withMachines(preview: Partial<ServerMovePreview> = {}) {
  const line = await commandLine();
  const { sender } = line.server.host.serverMoves!;
  vi.spyOn(sender, "preview").mockResolvedValue({ ...PREVIEW, ...preview });
  const start = vi.spyOn(sender, "start").mockImplementation(async (target) => ({
    move: {
      id: "move1",
      to: "engine",
      targetKind: target.kind,
      address: "https://engine.tail1.ts.net",
      stage: "starting",
      progress: null,
      readOnly: false,
      error: null,
      refusals: [],
      signIn: "passkey",
      setupLink: "https://engine.tail1.ts.net/auth/setup#one-time",
      runners: [],
      connectCommand: null,
      ownerSignedIn: false,
      keptUntil: null,
      startedAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
    } satisfies ServerMoveView,
    allowUrl: null,
  }));
  return { ...line, sender, start };
}

describe("cortex move preview", () => {
  it("shows anyone what goes along, what is at work, and which machines can take it", async () => {
    const { agent } = await withMachines();
    const { text, state } = await agent("cortex move preview");
    expect(state).toBe("read");
    expect(text).toContain("A move takes along 2 boards, 4 tasks, 3 devices, 2 machines, 1 image.");
    expect(text).toContain("Agents are at work.\n    Main: #1 Do it");
    expect(text).toMatch(/engine +can take it, on your tailnet as engine\.tail1\.ts\.net/);
    expect(text).toMatch(/pi +It isn't connected/);
  });
});

describe("cortex move start", () => {
  const refusal = async (line: CommandLine, args: Record<string, unknown>) =>
    (await line.own("cortex move start", args)).error;

  it("goes to a machine only after a yes, with a passkey at its tailnet name, and never gives its setup link", async () => {
    const { own, answer, start } = await withMachines();
    const asked = await own("cortex move start", { machine: "Engine" });
    expect(asked.state).toBe("waiting");
    expect(asked.run!.question).toMatchObject({ title: "Move Cortex to engine?" });
    expect(asked.run!.question!.body).toContain("tailscale serve --bg 4319");
    expect(start).not.toHaveBeenCalled();
    const done = await answer(asked);
    expect(done).toMatchObject({ state: "done", error: null });
    expect(start).toHaveBeenCalledWith(
      {
        kind: "machine",
        machineId: "m-engine",
        signIn: { kind: "passkey", publicUrl: "https://engine.tail1.ts.net", ownerEmail: "", oidc: null, workos: null },
      },
      expect.stringMatching(/^http:\/\/127\.0\.0\.1:/),
      null,
    );
    expect(JSON.stringify(done)).not.toContain('one-time"');
    expect(JSON.stringify(done)).not.toContain("/auth/setup");
    expect(done.text).toContain("is on the board, in Settings → Cortex");
  });

  it("refuses before the yes what can't be: no place or two, a machine that can't, an address that isn't one", async () => {
    const line = await withMachines();
    expect(await refusal(line, {})).toContain("Say where it goes");
    expect(await refusal(line, { machine: "engine", back: true })).toContain("Say where it goes");
    expect(await refusal(line, { url: "https://c.example.com", email: "a@b.c" })).toContain(
      "for a move to a --machine",
    );
    expect(await refusal(line, { machine: "pi" })).toBe("pi can't take the server: It isn't connected");
    expect(await refusal(line, { machine: "nuc" })).toContain("There is no machine nuc");
    expect(await refusal(line, { url: "http://c.example.com" })).toContain("--to takes an https address");
    expect(await refusal(line, { machine: "engine", signIn: "tailscale" })).toContain("--email");
    expect(await refusal(line, { back: true })).toBe("There is nothing to move back to");
    expect(line.start).not.toHaveBeenCalled();
  });

  it("refuses Tailscale sign-in on Windows, and a machine without an address that is given none", async () => {
    const host = { ...engine.host!, platform: "win32", tailnetName: null };
    const line = await withMachines({ machines: [{ ...engine, host }] });
    const machine = "engine";
    expect(await refusal(line, { machine })).toContain("Pass --address");
    const address = "cortex.example.com";
    expect(await refusal(line, { machine, address, signIn: "tailscale", email: "a@b.c" })).toContain("Windows");
    expect((await line.own("cortex move start", { machine, address })).state).toBe("waiting");
  });
});

describe("a move from the command line, between two real Cortexes", () => {
  /** The owner's terminal on `server`, and what they say yes to on its board. */
  const terminal = (server: BoardsServer) => {
    const { device } = server.server.ctx.services.devices.add({ kind: "cli", name: "laptop" });
    const requester = { kind: "owner", id: device.id, name: "laptop" } as const;
    const caller: CommandCaller = { agent: false, name: "laptop", deviceId: device.id, requester };
    const { commands } = server.host;
    const run = (command: CommandName, args = {}): Promise<CommandReply> => commands.run({ command, args }, caller);
    const yes = async ({ run: asked }: CommandReply): Promise<CommandReply> => {
      expect(asked!.state).toBe("waiting");
      commands.answer(asked!.id, true, requester);
      return vi.waitFor(
        async () => {
          const now = await commands.look(asked!.id, caller, 500);
          expect(["waiting", "running"]).not.toContain(now.run!.state);
          return now;
        },
        { timeout: 20_000 },
      );
    };
    const again = (id: string) => commands.look(id, caller);
    return { run, yes, again };
  };

  const allow = async (from: Browser, to: Browser, allowUrl: string) => {
    const fields = Object.fromEntries(new URL(allowUrl).searchParams);
    const answer = await to.request("/auth/server-move", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...fields, decision: "allow" }).toString(),
    });
    const back = new URL(answer.headers.get("location")!);
    expect((await from.request(`${back.pathname}${back.search}`)).status).toBe(200);
  };

  it("starts, is allowed on the new one, rolls back, and is refused while there is nothing to finish", async () => {
    const [old, fresh] = await Promise.all([cortex(), cortex()]);
    await seed(old.now());
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const { run, yes, again } = terminal(old.now());
    await expect(run("cortex move finish")).rejects.toThrow("No move is under way");

    const { url } = fresh.now().server;
    const started = await yes(await run("cortex move start", { url }));
    const { allowUrl } = started.result!.data as { allowUrl: string };
    expect(allowUrl).toContain(`${url}/auth/server-move?`);
    expect(started.result!.text).toContain(allowUrl);
    // Given once, and never written down.
    expect(JSON.stringify(await again(started.run!.id))).not.toContain("challenge=");
    expect(JSON.stringify(old.now().host.store.commandRuns.get(started.run!.id))).not.toContain("challenge=");

    // One that still waits for its owner is replaced, and the question says so.
    const second = await run("cortex move start", { url });
    expect(second.run!.question!.facts).toContainEqual({
      label: "Takes the place of",
      value: `the move to ${url} that waits for you`,
    });
    const { allowUrl: now } = (await yes(second)).result!.data as { allowUrl: string };

    await allow(atOld, atNew, now);
    await until(atOld, "verifying");
    await fresh.restarted();
    await expect(run("cortex move start", { url })).rejects.toThrow("being moved already");
    const preview = await run("cortex move preview");
    expect(preview.result!.text).toContain("`cortex move rollback` to bring it back here");
    const back = await run("cortex move rollback");
    expect(back.run!.question!.facts).toContainEqual({ label: "engine", value: "wasn't connected" });
    const rolledBack = await yes(back);
    expect(rolledBack.result!.data).toMatchObject({ stage: "rolled-back" });
    expect(
      old
        .now()
        .host.list()
        .every((b) => b.state === "open"),
    ).toBe(true);
  }, 45_000);

  it("finishes, and the copy left behind says where the server is", async () => {
    const [old, fresh] = await Promise.all([cortex(), cortex()]);
    await seed(old.now());
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const { run, yes } = terminal(old.now());
    const { url } = fresh.now().server;
    const started = await yes(await run("cortex move start", { url }));
    await allow(atOld, atNew, (started.result!.data as { allowUrl: string }).allowUrl);
    await until(atOld, "verifying");
    await fresh.restarted();
    const done = await yes(await run("cortex move finish"));
    expect(done.result!.data).toMatchObject({ stage: "done", address: url });
    await expect(run("cortex move start", { url })).rejects.toThrow(`The server moved to ${url}`);
    await expect(run("cortex name", { name: "elsewhere" })).rejects.toThrow(url);
    // The new one can go back.
    const there = terminal(fresh.now());
    expect((await there.run("cortex move preview")).result!.text).toContain("`cortex move start --back`");
    expect((await there.run("cortex move start", { back: true })).run).toMatchObject({ state: "waiting" });
  }, 45_000);
});

describe("cortex name and time-zone", () => {
  onHostIn("UTC");

  it("names the server at once for the owner, after a yes for an agent, and takes the name back", async () => {
    const { own, agent, services } = await commandLine();
    const before = services.settings.get().machineName;
    expect((await own("cortex name", { name: "bridge-cortex" })).text).toContain("is called bridge-cortex now");
    expect(services.settings.get()).toMatchObject({ machineName: "bridge-cortex", machineNameIsDefault: false });
    expect((await own("cortex name", { name: "bridge-cortex" })).error).toContain("already");
    expect((await agent("cortex name", { name: "x1" })).state).toBe("waiting");
    expect((await own("cortex name", {})).error).toContain("--reset");
    expect((await own("cortex name", { name: "a", reset: true })).error).toContain("--reset");
    expect((await own("cortex name", { reset: true })).data).toEqual({ was: "bridge-cortex", name: before });
    expect((await own("cortex name", { name: "no spaces" })).error).toContain("Use letters");
  });

  it("names the first board's server, also when another board is the default one", async () => {
    const { own, services, server } = await commandLine();
    const other = await server.host.create({ name: "Work", color: 100 });
    await server.host.archive(server.host.first()!.id);
    expect(server.host.defaultId()).toBe(other.id);
    expect((await own("cortex name", { name: "bridge" })).error).toContain("is archived");
    await server.host.restore(server.host.first()!.id);
    expect((await own("cortex name", { name: "bridge" })).state).toBe("done");
    expect(services.settings.get().machineName).toBe("bridge");
  });

  it("sets the time zone at once for the owner, and an agent's waits", async () => {
    const { own, agent, services } = await commandLine();
    const args = { zone: "Asia/Tokyo" };
    const asked = await agent("cortex time-zone", args);
    expect(asked.run).toMatchObject({ state: "waiting", question: { yes: "Set time zone" } });
    expect((await own("cortex time-zone", args)).text).toBe("Cortex's clock runs in Asia/Tokyo now.");
    expect(services.settings.get().timeZone).toBe("Asia/Tokyo");
    expect((await own("cortex time-zone", args)).error).toContain("runs in Asia/Tokyo already");
    expect((await own("cortex time-zone", { zone: "Mars/Olympus" })).error).toContain("Use a time zone's name");
  });
});
