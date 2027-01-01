import type { DesktopUpdateState } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { updateStatusView } from "./desktopUpdate.logic";

const base: DesktopUpdateState = {
  mode: "self-update",
  disabledReason: null,
  currentVersion: "1.4.2",
  autoCheck: true,
  status: "idle",
  version: null,
  percent: null,
  checkedAt: null,
  error: null,
  noticeVia: null,
  insiders: false,
  insidersFrom: "setting",
};
const now = Date.UTC(2026, 10, 8, 12);

describe("updateStatusView", () => {
  // Without its button an update can't be installed, and nor can the one that would bring the button back.
  it("has a button for every state that needs the user: to check, to install, or to read how to", () => {
    const noticeOnly = { mode: "notice-only" as const, version: "1.5.0" };
    const states: Record<DesktopUpdateState["status"] | "ready, install failed", Partial<DesktopUpdateState>> = {
      idle: {},
      checking: {},
      "up-to-date": { checkedAt: now },
      downloading: { version: "1.5.0", percent: 40 },
      ready: { version: "1.5.0" },
      "ready, install failed": { status: "ready", version: "1.5.0", error: "Access denied" },
      installing: { version: "1.5.0" },
      available: noticeOnly,
      error: { error: "No connection." },
    };
    const actions = Object.entries(states).map(([status, state]) => {
      const view = updateStatusView({ ...base, status: status as DesktopUpdateState["status"], ...state }, now);
      return [status, view.button.action];
    });
    expect(Object.fromEntries(actions)).toEqual({
      idle: "check",
      checking: null,
      "up-to-date": "check",
      downloading: null,
      ready: "install",
      "ready, install failed": "install",
      installing: null,
      available: "notes",
      error: "check",
    });
  });
});
