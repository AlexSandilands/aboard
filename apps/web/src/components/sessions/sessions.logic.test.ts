import type { AgentSessionRef, AgentSessionStatus, TaskLink } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  folderName,
  isSailSession,
  machineLabelText,
  sessionName,
  sessionStatusLook,
  sessionTitle,
  sessionWarning,
  type SessionLink,
} from "./sessions.logic";
import { threadStatusLook, whileOffline } from "./statusLook.logic";

const ID = "b76a4a91-3196-48df-a421-9a32d5ac9978";

const link = (ref: Partial<AgentSessionRef> = {}, label: string | null = null): SessionLink =>
  ({
    id: "l",
    taskId: "t",
    url: "",
    label,
    syncedAt: null,
    createdAt: "",
    kind: "agent_session",
    ref: { harness: "claude-code", sessionId: ID, cwd: "C:\\Code\\aboard\\", ...ref },
    snapshot: null,
  }) satisfies TaskLink;

describe("sessions", () => {
  it("names a session by harness and folder", () => {
    expect(folderName("C:\\Code\\aboard\\")).toBe("aboard");
    expect(folderName("/home/me/x")).toBe("x");
    expect(folderName("/")).toBe("/");
    expect(machineLabelText("Engine")).toBe("on Engine");
    expect(machineLabelText("Engine", null)).toBe("on Engine");
    expect(machineLabelText("Engine", "/home/engine/work/shop/")).toBe("on Engine · shop");
    expect(machineLabelText("Engine", "C:\\Code\\aboard")).toBe("on Engine · aboard");
    expect(sessionTitle(link())).toBe("Claude Code session in aboard");
    expect(sessionTitle(link({ harness: "copilot-cli" }, "Sail run"))).toBe("Sail run");
  });

  it("names a session by its label, else by the title its harness keeps", () => {
    const titled = (label: string | null, title: string | null): SessionLink => ({
      ...link({}, label),
      snapshot: { status: "idle", inApp: false, title },
    });
    expect(sessionName(titled("Implementing #7", "Fix the thing"))).toBe("Implementing #7");
    expect(sessionName(titled(null, "Fix the thing"))).toBe("Fix the thing");
    expect(sessionTitle(titled(null, "Fix the thing"))).toBe("Fix the thing");
    expect(sessionName(titled("  ", null))).toBeNull();
    expect(sessionName(link())).toBeNull();
  });

  it("tells a Sail session by its run's status or its name", () => {
    expect(isSailSession(link())).toBe(false);
    expect(isSailSession(link({}, "Implementing #7"))).toBe(false);
    expect(isSailSession(link({}, "Sail · Review #7"))).toBe(true);
    expect(isSailSession(link({}, "Sail session"))).toBe(true);
    expect(isSailSession(link({}, "#7 Add a cart · Sail: Review PRs · PR #9"))).toBe(true);
    expect(isSailSession({ ...link(), snapshot: { status: "failed", inApp: false } })).toBe(true);
    expect(isSailSession({ ...link(), snapshot: { status: "idle", inApp: false } })).toBe(false);
  });

  it("shows a Sail session as finished or failed, with when it ended", () => {
    const endedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    expect(sessionStatusLook({ status: "finished", inApp: false, endedAt }).label).toBe("Finished 5m ago");
    expect(sessionStatusLook({ status: "failed", inApp: false, endedAt }).label).toBe("Failed 5m ago");
    expect(sessionStatusLook({ status: "finished", inApp: false }).label).toBe("Finished");
  });

  it("shows a spinner only for one at work, and one only known to be running as open", () => {
    const look = (status: AgentSessionStatus) => sessionStatusLook({ status, inApp: false });
    expect(look("busy")).toMatchObject({ label: "Working", dotClass: null });
    expect(look("running")).toEqual({ ...look("idle"), label: "Open" });
    // The same as a T3 thread's.
    expect(look("busy")).toEqual(threadStatusLook("working"));
    expect(look("input")).toEqual(threadStatusLook("input"));
    expect(look("approval")).toEqual(threadStatusLook("approval"));
    expect(look("idle")).toEqual(threadStatusLook("idle"));
    expect(threadStatusLook("waiting").dotClass).toBeNull();
    // Nothing spins once the machine is offline.
    expect(whileOffline(look("busy"))).toMatchObject({ label: "Working when last seen", dotClass: expect.any(String) });
    expect(whileOffline(look("idle"))).toEqual(look("idle"));
  });

  it("offers fork for Claude and the T3 thread for a session inside T3", () => {
    const w = sessionWarning(link(), { status: "busy", inApp: true }, { hasThread: true });
    expect(w).toMatchObject({ canFork: true, offerThread: true });
    expect(w.body).toMatch(/inside T3 Code and working right now/);
    expect(w.body).toMatch(/Fork it/);
  });

  it("offers neither for a Copilot session in a terminal", () => {
    const w = sessionWarning(
      link({ harness: "copilot-cli" }),
      { status: "running", inApp: false },
      { hasThread: true },
    );
    expect(w).toMatchObject({ canFork: false, offerThread: false });
    expect(w.body).not.toMatch(/Fork/);
  });
});
