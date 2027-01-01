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
  it("offers Check now when up to date, with when it last checked", () => {
    const view = updateStatusView({ ...base, status: "up-to-date", checkedAt: now - 12 * 60_000 }, now);
    expect(view.badge).toEqual({ label: "Up to date", tone: "success" });
    expect(view.text).toBe("Checked 12 minutes ago.");
    expect(view.button).toEqual({ label: "Check now", action: "check", primary: false });
  });

  it("offers Restart to update once ready, and says why an install failed", () => {
    const ready = { ...base, status: "ready" as const, version: "1.5.0" };
    expect(updateStatusView(ready, now).button).toEqual({
      label: "Restart to update",
      action: "install",
      primary: true,
    });
    expect(updateStatusView({ ...ready, error: "Access denied" }, now).text).toMatch(/couldn't start: Access denied/);
  });

  it("points notice-only installs at their package manager or the release page", () => {
    const available = { ...base, mode: "notice-only" as const, status: "available" as const, version: "1.5.0" };
    expect(updateStatusView({ ...available, noticeVia: "pacman" }, now).text).toMatch(/pacman -Syu/);
    expect(updateStatusView({ ...available, noticeVia: "download" }, now).text).toMatch(/release page/);
    expect(updateStatusView(available, now).button.action).toBe("notes");
  });

  it("reports a failed check with Try again", () => {
    const view = updateStatusView({ ...base, status: "error", error: "No connection." }, now);
    expect(view.badge?.tone).toBe("error");
    expect(view.button).toMatchObject({ label: "Try again", action: "check" });
  });
});
