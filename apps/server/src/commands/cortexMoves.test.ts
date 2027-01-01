import type { ServerMoveMachine, ServerMovePreview, ServerMoveView } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stopServers } from "../test/boards.ts";
import { commandLine } from "../test/commandLine.ts";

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

describe("cortex move start", () => {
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
});
