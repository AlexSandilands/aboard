import { SignInKind, type DeviceList, type ListedDevice } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentSetups,
  credentialStep,
  deviceGroups,
  deviceView,
  isWaiting,
  passkeyFacts,
  pipedConnectCommand,
  revokeQuestion,
  signInView,
} from "./devices.logic";

const NOW = new Date("2026-12-15T12:00:00.000Z");
// A day is the browser's own, so these are made in whatever time zone the test runs in.
const NOON_ON_THE_10TH = new Date(2026, 11, 10, 12).toISOString();
const IN_NINE = "2026-12-15T12:09:00.000Z";

const device = (over: Partial<ListedDevice>): ListedDevice => ({
  id: "d1",
  kind: "client",
  name: "Claude Code",
  createdAt: NOON_ON_THE_10TH,
  lastUsedAt: null,
  expiresAt: null,
  machine: null,
  app: null,
  trust: null,
  ...over,
});
const engine = { id: "m1", name: "engine", online: true, lastSeenAt: "2026-12-15T11:58:00.000Z" };
const view = (over: Partial<ListedDevice>, current: string | null = null) =>
  deviceView(device(over), current, NOW, "en-GB");

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

describe("deviceGroups", () => {
  it("sorts devices by what they are, this browser first and the connector with the agents", () => {
    const devices = [
      device({ id: "b1", kind: "browser" }),
      device({ id: "a1" }),
      device({ id: "b2", kind: "browser" }),
      device({ id: "r1", kind: "runner" }),
      device({ id: "c1", kind: "connector" }),
    ];
    const groups = deviceGroups({ devices, current: "b2" });
    expect(groups.browsers.map((d) => d.id)).toEqual(["b2", "b1"]);
    expect(groups.agents.map((d) => d.id)).toEqual(["a1", "c1"]);
    expect(groups.machines.map((d) => d.id)).toEqual(["r1"]);
  });

  it("leaves a group nobody is in empty", () => {
    expect(deviceGroups({ devices: [], current: null })).toEqual({ browsers: [], agents: [], machines: [] });
  });
});

describe("deviceView", () => {
  it("says of an app that connected by signing in where it returns to, and that its name isn't checked", () => {
    const app = view({ kind: "connector", name: "Claude", lastUsedAt: IN_NINE, app: { returnsTo: "claude.ai" } });
    expect(app.badge).toEqual({ tone: "info", label: "Can approve tasks" });
    expect(app.facts.slice(0, 2)).toEqual(["Connected app, name not checked", "Returns to claude.ai"]);
    expect(
      revokeQuestion(device({ kind: "connector", name: "Claude", app: { returnsTo: "claude.ai" } }), null),
    ).toMatchObject({
      title: "Disconnect Claude?",
      confirm: "Disconnect",
    });
  });

  it("says until when a browser is signed in, and marks this one", () => {
    const browser = {
      kind: "browser",
      lastUsedAt: "2026-12-15T11:55:00.000Z",
      expiresAt: new Date(2027, 2, 1, 12).toISOString(),
    } as const;
    expect(view(browser, "d1")).toMatchObject({
      badge: { label: "This browser" },
      facts: ["Last used 5m ago", "Signed in until 1 Mar 2027"],
    });
    expect(view(browser, "other").badge).toBeNull();
  });

  it("counts down an agent's unused credential", () => {
    expect(view({ expiresAt: IN_NINE })).toMatchObject({
      badge: { label: "Not used yet" },
      facts: ["Stops working in 9:00"],
    });
  });

  it("marks a credential from before the limit that was never used", () => {
    expect(view({})).toMatchObject({ badge: { label: "Not used yet" }, facts: ["Added 10 Dec 2026"] });
  });

  it("says when an agent was last used and added", () => {
    const used = { lastUsedAt: "2026-12-15T11:55:00.000Z" };
    expect(view(used)).toMatchObject({ badge: null, facts: ["Last used 5m ago", "Added 10 Dec 2026"] });
    expect(view({ ...used, kind: "connector" }).badge?.label).toBe("Can approve tasks");
  });

  it("goes by the Fleet for a machine, not by when its credential was checked", () => {
    const machine = { kind: "runner", name: "by hand", lastUsedAt: "2026-12-01T12:00:00.000Z" } as const;
    expect(view({ ...machine, machine: engine })).toEqual({
      name: "engine",
      badge: null,
      online: true,
      facts: ["Online", "Last contact 2m ago"],
    });
    expect(view({ ...machine, machine: { ...engine, online: false, lastSeenAt: null } })).toMatchObject({
      online: false,
      facts: ["Offline"],
    });
  });

  it("shows a joined machine's trust beside it, and nothing for Ask", () => {
    const joined = {
      kind: "runner",
      name: "by hand",
      machine: engine,
    } as const;
    expect(view({ ...joined, trust: "ask" }).badge).toBeNull();
    expect(view({ ...joined, trust: "trusted" }).badge).toEqual({
      tone: "info",
      label: "Trusted",
    });
    expect(view({ ...joined, trust: "full" }).badge).toEqual({
      tone: "info",
      label: "Full trust",
    });
    expect(view({ ...joined, trust: "self" }).badge).toEqual({
      tone: "info",
      label: "Always trusted",
    });
  });

  it("shows a machine's credential by its own name until one joins with it", () => {
    const waiting = { kind: "runner", name: "by hand" } as const;
    expect(view({ ...waiting, expiresAt: IN_NINE })).toEqual({
      name: "by hand",
      badge: { tone: "warning", label: "Not joined yet" },
      online: null,
      facts: ["Stops working in 9:00"],
    });
    // One that was checked and refused has been used, but nothing joined.
    expect(view({ ...waiting, lastUsedAt: "2026-12-14T12:00:00.000Z" }).badge?.label).toBe("Not joined yet");
  });
});

describe("revokeQuestion", () => {
  it("says what it does for each kind", () => {
    const ask = (over: Partial<ListedDevice>, current: string | null = null) => revokeQuestion(device(over), current);
    expect(ask({ kind: "browser" }, "d1").text).toContain("You are signed out here");
    expect(ask({ kind: "browser", name: "Phone" }, "other").title).toBe("Sign Phone out?");
    expect(ask({}).text).toContain("from its next request");
    expect(ask({ kind: "runner" }).text).toContain("No machine has joined");
    const machine = ask({ kind: "runner", machine: engine });
    expect(machine.inFleet).toBe(true);
    expect(machine.text).toContain("agents at work there carry on");
    expect(machine.text).toContain("stay in the Fleet");
    expect(machine.text).not.toContain("trust");
    const trusted = ask({ kind: "runner", machine: engine, trust: "full" });
    expect(trusted.text).toContain("if it joins again it starts at Ask");
    expect(trusted.text).toContain("the tasks its trust approved that haven't started wait for your approval");
  });
});

describe("credentialStep", () => {
  const made = device({ id: "new", expiresAt: IN_NINE });
  const list = (...devices: ListedDevice[]): DeviceList => ({ devices, current: null });
  const later = new Date("2026-12-15T12:09:01.000Z");

  it("waits until the credential is used, then is connected", () => {
    expect(credentialStep(made, undefined, NOW)).toBe("waiting");
    expect(credentialStep(made, list(made), NOW)).toBe("waiting");
    expect(credentialStep(made, list({ ...made, expiresAt: null }), NOW)).toBe("connected");
  });

  it("leaves it to the server to say that the time is up", () => {
    expect(credentialStep(made, list(made), later)).toBe("waiting");
    expect(credentialStep(made, list(), later)).toBe("expired");
  });

  it("tells one that was revoked from one that ran out", () => {
    expect(credentialStep(made, list(), NOW)).toBe("gone");
  });
});

it("waits for agents and machines only: a browser's expiry is the end of its sign-in", () => {
  expect(isWaiting({ kind: "browser", expiresAt: IN_NINE })).toBe(false);
  expect(isWaiting({ kind: "runner", expiresAt: IN_NINE })).toBe(true);
  expect(isWaiting({ kind: "client", expiresAt: null })).toBe(false);
});

describe("what to paste", () => {
  it("has the address and the credential for each agent app", () => {
    const setups = agentSetups("cortex", "https://board.example.com", "secret");
    expect(setups.map((s) => s.provider)).toEqual(["claude-code", "codex", "antigravity"]);
    for (const { text } of setups) {
      expect(text).toContain("https://board.example.com/mcp");
      expect(text).toContain("Bearer secret");
      expect(text).toContain("cortex");
    }
  });

  it("never puts a machine's credential in the command itself", () => {
    expect(pipedConnectCommand("https://board.example.com")).toMatch(
      / connect https:\/\/board\.example\.com < credential\.txt$/,
    );
  });
});

describe("passkeys", () => {
  const passkey = { id: "p1", name: "MacBook", createdAt: NOON_ON_THE_10TH, lastUsedAt: null };

  it("says when one was added, and that it hasn't been used", () => {
    expect(passkeyFacts(passkey, "en-GB")).toEqual(["Added 10 Dec 2026", "Not used yet"]);
  });

  it("says when one was last used", () => {
    expect(passkeyFacts({ ...passkey, lastUsedAt: new Date().toISOString() }, "en-GB")[1]).toMatch(/^Last used /);
  });
});

describe("the sign-in line", () => {
  it("has a title and a sentence for every way of signing in", () => {
    for (const kind of SignInKind.options) {
      const line = signInView(kind);
      expect(line.title).not.toBe("");
      expect(line.text).toMatch(/\.$/);
    }
  });
});
