import { OFFERED_PROVIDERS } from "@repo/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAbsentSettings } from "./useAbsentSettings";

const state = vi.hoisted(() => ({ canManage: true, asked: [] as string[], machines: [] as { id: string }[] }));

/** A query that has its answer once it is asked. */
const query = vi.hoisted(() => (name: string, data: unknown) => (enabled: boolean) => {
  if (enabled) state.asked.push(name);
  return { data: enabled ? data : undefined, error: null };
});

vi.mock("~/state/backups", () => ({ useBackups: query("backups", { bucket: null }) }));
vi.mock("~/state/boardFiles", () => ({ useOldBoards: query("old boards", { found: false }) }));
vi.mock("~/state/serverMoves", () => ({
  useCurrentServerMove: query("server move", { move: null, arrived: null, movedTo: null }),
}));
vi.mock("~/state/devices", () => ({
  useDevices: query("devices", { current: "here", devices: [{ id: "here", kind: "browser", askedAt: null }] }),
}));
vi.mock("~/state/fleet", () => ({
  useFleet: (enabled: boolean) => query("fleet", { machines: state.machines })(enabled),
  useBoardAccess: query("board access", [
    { machineId: "m1", needsUpdate: false, providers: [{ provider: "codex", state: "connected" }] },
  ]),
}));
vi.mock("~/state/githubApp", () => ({
  useGithubStatus: query("github", { app: { state: "none" }, gh: { kind: "github", available: true } }),
}));
vi.mock("~/state/queries", () => ({
  useCanManage: () => state.canManage,
  useSessionInfo: () => ({ data: { signIn: "passkey" } }),
  useSettingsSelect: () => OFFERED_PROVIDERS.map((id) => ({ id, enabled: true })),
}));
vi.mock("../fleet/thisComputer", () => ({
  useThisComputerLineShown: (enabled: boolean) => query("this computer", true)(enabled).data === true,
}));

function absent(enabled: boolean): ReadonlySet<string> {
  let result: ReadonlySet<string> = new Set();
  const Probe = () => {
    result = useAbsentSettings(enabled);
    return null;
  };
  renderToStaticMarkup(createElement(Probe));
  return result;
}

describe("useAbsentSettings", () => {
  beforeEach(() => {
    state.canManage = true;
    state.asked = [];
    state.machines = [{ id: "m1" }];
  });

  it("finds the Providers and GitHub rows on a device that can't manage Cortex, and asks nothing it may not", () => {
    state.canManage = false;
    const ids = absent(true);
    for (const id of ["agents.providers.codex.mcp", "agents.providers.codex.cli-path", "integrations.github.gh"])
      expect([id, ids.has(id)]).toEqual([id, false]);
    expect(state.asked.sort()).toEqual(["board access", "fleet", "github"]);
  });

  it("finds a project's Runs on once a second machine has joined", () => {
    const hidden = (count: number) => {
      state.machines = Array.from({ length: count }, (_, i) => ({ id: `m${i}` }));
      return absent(true).has("project.general.run-on");
    };
    expect([0, 1, 2].map(hidden)).toEqual([true, true, false]);
  });

  it("asks for the Server pages too on one that can", () => {
    const ids = absent(true);
    expect([ids.has("server.devices.list"), ids.has("server.devices.sign-out-others")]).toEqual([false, true]);
    expect(state.asked).toEqual(
      expect.arrayContaining(["backups", "old boards", "server move", "devices", "this computer"]),
    );
  });

  it("asks nothing while nothing is typed", () => {
    absent(false);
    expect(state.asked).toEqual([]);
  });
});
