import type { AppSettings, MachineBoardAccess, SetupGuide, SetupStatus } from "@repo/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { opensItself, suggestsSetup } from "./setup.logic";
import { useNotSetUpPages, useProviderTrouble, useSetup } from "./useSetupGuide";

// The worker's files share their modules: one loaded before would keep the real module, or that file's mock of it.
vi.hoisted(() => vi.resetModules());
const state = vi.hoisted(() => ({
  manages: true as boolean | undefined,
  archived: false,
  guide: undefined as SetupGuide | undefined,
  status: undefined as SetupStatus | undefined,
  access: undefined as MachineBoardAccess[] | undefined,
}));
vi.mock("~/state/fleet", () => ({ useBoardAccess: (on: boolean) => ({ data: on ? state.access : undefined }) }));
vi.mock("~/state/setup", () => ({ useSetupStatus: () => (state.manages ? state.status : undefined) }));
vi.mock("~/state/connection", () => ({
  useConnection: (select: (s: object) => unknown) => select({ archived: state.archived }),
}));
vi.mock("~/state/queries", () => ({
  useCanManage: () => state.manages,
  useSettingsSelect: (select: (settings: AppSettings) => unknown) =>
    state.guide && select({ setupGuide: state.guide } as AppSettings),
}));
vi.mock("~/state/mutations", () => ({ useUpdateSettings: () => ({ mutate: () => {} }) }));

/** What of the guide shows: its row, the pages with a dot, the top-bar button, and whether it opens by itself. */
function shown() {
  let result = { row: false, dots: [] as string[], button: false, opens: false };
  const Probe = () => {
    const setup = useSetup();
    const pages = useNotSetUpPages();
    result = {
      row: setup !== null,
      dots: [...pages],
      button: setup !== null && suggestsSetup(setup.guide, setup.status),
      opens: setup !== null && opensItself(setup.guide, setup.status),
    };
    return null;
  };
  renderToStaticMarkup(createElement(Probe));
  return result;
}

/** What the dots say is wrong with an agent. */
function trouble() {
  let result: string | null = null;
  const Probe = () => {
    result = useProviderTrouble();
    return null;
  };
  renderToStaticMarkup(createElement(Probe));
  return result as string | null;
}

const NOTHING = { row: false, dots: [], button: false, opens: false };

describe("what shows of the setup guide", () => {
  beforeEach(() => {
    state.manages = true;
    state.archived = false;
    state.guide = { path: null, quiet: {}, buttonDismissed: false, opened: false };
    state.status = { agents: "missing", github: "missing", projects: "missing", sail: "missing", backup: "missing" };
  });

  it("is all of it on a new server, for someone who never opened the guide", () => {
    expect(shown()).toEqual({
      row: true,
      dots: ["providers", "source-control", "projects", "backups"],
      button: true,
      opens: true,
    });
  });

  it("is only the row until the server has said what is there", () => {
    state.status = undefined;
    expect(shown()).toEqual({ ...NOTHING, row: true });
  });

  it("is nothing for what isn't known yet", () => {
    state.status = { agents: "unknown", github: "unknown", projects: "missing", sail: "unknown", backup: "unknown" };
    expect(shown()).toEqual({ row: true, dots: ["projects"], button: false, opens: false });
  });

  it("is nothing on a device that can't manage Cortex, or doesn't know yet, and on an archived board", () => {
    for (const manages of [false, undefined]) {
      state.manages = manages;
      expect(shown()).toEqual(NOTHING);
    }
    state.manages = true;
    state.archived = true;
    expect(shown()).toEqual(NOTHING);
  });

  it("keeps the dots once the button was dismissed, less the ones silenced", () => {
    state.guide = { path: "sail", quiet: { github: true }, buttonDismissed: true, opened: true };
    expect(shown()).toEqual({
      row: true,
      dots: ["providers", "projects", "automations", "backups"],
      button: false,
      opens: false,
    });
  });
});

describe("the dot for an agent that needs something", () => {
  beforeEach(() => {
    state.manages = true;
    state.archived = false;
    state.guide = { path: null, quiet: {}, buttonDismissed: true, opened: true };
    state.status = { agents: "done", github: "done", projects: "done", sail: "done", backup: "done" };
    const codex = { provider: "codex", attention: "board", quiet: false };
    state.access = [{ machineName: "bluesun", providers: [codex] } as unknown as MachineBoardAccess];
  });

  it("names it, once the server has said how things are", () => {
    expect(trouble()).toBe("Codex on bluesun has no board access");
    state.access = undefined;
    expect(trouble()).toBeNull();
  });

  it("is only on a device that can manage Cortex", () => {
    state.manages = false;
    expect(trouble()).toBeNull();
  });

  it("stays away where the user silenced that no agent is connected", () => {
    state.status = { ...state.status!, agents: "missing" };
    expect(trouble()).not.toBeNull();
    state.guide = { ...state.guide!, quiet: { agents: true } };
    expect(trouble()).toBeNull();
  });
});
