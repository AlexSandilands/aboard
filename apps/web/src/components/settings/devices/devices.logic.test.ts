import { SignInKind, type DeviceList, type ListedDevice } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentSetups,
  credentialStep,
  deviceGroups,
  deviceIcon,
  deviceView,
  passkeyLine,
  pipedConnectCommand,
  revokeQuestion,
  shortList,
  signInView,
  signOutOthersQuestion,
} from "./devices.logic";
import { isWaiting } from "./waitingDevice";

const NOW = new Date("2026-12-15T12:00:00.000Z");
// A day is the browser's own, so these are made in whatever time zone the test runs in.
const NOON_ON_THE_10TH = new Date(2026, 11, 10, 12).toISOString();
const FIVE_AGO = "2026-12-15T11:55:00.000Z";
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
  canManage: false,
  askedAt: null,
  appOf: null,
  ...over,
});
const engine = { id: "m1", name: "engine", online: true, lastSeenAt: "2026-12-15T11:58:00.000Z" };
const view = (over: Partial<ListedDevice>, current: string | null = null) =>
  deviceView(device(over), current, NOW, "en-GB");

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

describe("a command line's key", () => {
  const cli = { kind: "cli", name: "shuttle", expiresAt: new Date(2027, 2, 15, 12).toISOString() } as const;

  it("is listed on its own, and its last day doesn't make it one that waits", () => {
    const devices = [device({ id: "a1" }), device({ id: "c1", ...cli })];
    const groups = deviceGroups({ devices, current: null });
    expect(groups.commandLines.map((d) => d.id)).toEqual(["c1"]);
    expect(groups.apps.map((d) => d.id)).toEqual(["a1"]);
    expect(isWaiting(device(cli))).toBe(false);
  });

  it("says when it was used and when it ends, and how to sign in again", () => {
    expect(view({ ...cli, lastUsedAt: FIVE_AGO })).toEqual({
      tag: null,
      line: "Last used 5m ago · Ends 15 Mar 2027 unless it's used",
    });
    expect(revokeQuestion(device(cli), null, true)).toMatchObject({
      title: "Sign out the command line on shuttle?",
      text: expect.stringContaining("aboard login"),
    });
  });
});

describe("deviceGroups", () => {
  it("sorts devices by what they are, this browser first and then the ones used last", () => {
    const devices = [
      device({ id: "b1", kind: "browser", lastUsedAt: "2026-12-13T12:00:00.000Z" }),
      device({ id: "a1" }),
      device({ id: "b2", kind: "browser", lastUsedAt: "2026-12-12T12:00:00.000Z" }),
      device({ id: "b3", kind: "browser", lastUsedAt: "2026-12-14T12:00:00.000Z" }),
      device({ id: "r1", kind: "runner" }),
      device({ id: "r2", kind: "runner", machine: engine }),
      device({ id: "c1", kind: "connector" }),
    ];
    const groups = deviceGroups({ devices, current: "b2" });
    expect(groups.browsers.map((d) => d.id)).toEqual(["b2", "b3", "b1"]);
    expect(groups.apps.map((d) => d.id)).toEqual(["a1", "c1"]);
    // A machine that joined is on the Cortex page alone.
    expect(groups.machines.map((d) => d.id)).toEqual(["r1"]);
  });

  it("keeps the ones that ask to manage Cortex apart until they are answered, the first to ask first", () => {
    const devices = [
      device({ id: "late", kind: "browser", askedAt: "2026-12-15T11:58:00.000Z" }),
      device({ id: "b1", kind: "browser" }),
      device({ id: "early", kind: "browser", askedAt: "2026-12-15T11:00:00.000Z" }),
    ];
    const groups = deviceGroups({ devices, current: "b1" });
    expect(groups.asking.map((d) => d.id)).toEqual(["early", "late"]);
    expect(groups.browsers.map((d) => d.id)).toEqual(["b1"]);
  });

  it("leaves a group nobody is in empty", () => {
    expect(deviceGroups({ devices: [], current: null })).toEqual({
      browsers: [],
      asking: [],
      apps: [],
      commandLines: [],
      machines: [],
    });
  });
});

it("shows five places of a long list until the rest are asked for", () => {
  const rows = Array.from({ length: 40 }, (_, i) => i);
  expect(shortList(rows, false)).toEqual({ shown: [0, 1, 2, 3, 4], more: 35 });
  expect(shortList(rows, true)).toEqual({ shown: rows, more: 35 });
  expect(shortList(rows.slice(0, 5), false).more).toBe(0);
});

it("draws a device by what it is", () => {
  const icon = (over: Partial<ListedDevice>) => deviceIcon(device({ kind: "browser", ...over }));
  expect(icon({ name: "Board app on Studio PC" })).toBe("app");
  // Renamed, the desktop app is known by the runner beside it.
  expect(icon({ name: "Studio", appOf: "0b1c" })).toBe("app");
  expect(icon({ name: "Safari on iPhone" })).toBe("phone");
  // Renamed, it still says so in most names a person gives one.
  expect(icon({ name: "Sam's phone" })).toBe("phone");
  expect(icon({ name: "Firefox on Linux" })).toBe("browser");
  expect(deviceIcon(device({ kind: "connector", app: { returnsTo: "claude.ai" } }))).toBe("connected");
  expect(deviceIcon(device({}))).toBe("key");
});

describe("deviceView", () => {
  it("says of an app that connected by signing in where it signed in from, as its name is its own word", () => {
    expect(view({ kind: "connector", lastUsedAt: FIVE_AGO, app: { returnsTo: "claude.ai" } })).toEqual({
      tag: { tone: "info", label: "Can approve tasks" },
      line: "Signed in from claude.ai · Last used 5m ago",
    });
  });

  it("marks this browser, and the others that can't manage Cortex", () => {
    const browser = { kind: "browser", lastUsedAt: FIVE_AGO, expiresAt: "2027-03-01T12:00:00.000Z" } as const;
    expect(view({ ...browser, canManage: true }, "d1")).toMatchObject({
      tag: { label: "You're here" },
      line: "Active now",
    });
    expect(view(browser, "other")).toMatchObject({ tag: { label: "Can't manage" }, line: "Last used 5m ago" });
    expect(view({ ...browser, canManage: true }, "other").tag).toBeNull();
  });

  it("counts down an unused key, and marks one from before the limit that was never used", () => {
    expect(view({ expiresAt: IN_NINE })).toEqual({
      tag: { tone: "warning", label: "Not used yet" },
      line: "Stops working in 9:00",
    });
    expect(view({})).toMatchObject({ tag: { label: "Not used yet" }, line: "Added 10 Dec 2026" });
  });

  it("says when a key was last used", () => {
    expect(view({ lastUsedAt: FIVE_AGO })).toEqual({ tag: null, line: "Uses a key · Last used 5m ago" });
    expect(view({ lastUsedAt: FIVE_AGO, kind: "connector" }).tag?.label).toBe("Can approve tasks");
  });

  it("shows a machine's credential until one joins with it", () => {
    expect(view({ kind: "runner", expiresAt: IN_NINE })).toMatchObject({
      tag: { label: "Not joined yet" },
      line: "Stops working in 9:00",
    });
    // One that was checked and refused has been used, but nothing joined.
    expect(view({ kind: "runner", lastUsedAt: "2026-12-14T12:00:00.000Z" }).tag?.label).toBe("Not joined yet");
  });
});

describe("the questions", () => {
  const ask = (over: Partial<ListedDevice>, current: string | null = null, others = true) =>
    revokeQuestion(device(over), current, others);

  it("say what letting go of each kind does", () => {
    expect(ask({ kind: "browser" }, "d1")).toMatchObject({
      title: "Sign out here?",
      text: "You'll have to sign in again.",
    });
    expect(ask({ kind: "browser", name: "Phone" }, "other").title).toBe("Sign out Phone?");
    expect(ask({ kind: "connector", name: "Claude", app: { returnsTo: "claude.ai" } })).toMatchObject({
      title: "Disconnect Claude?",
      confirm: "Disconnect",
    });
    expect(ask({ kind: "runner" }).text).toContain("No machine has joined");
  });

  it("say who manages Cortex after the last device that can", () => {
    const last = "the next browser to sign in can";
    expect(ask({ kind: "browser", canManage: true }, "d1", false).text).toContain(last);
    expect(ask({ kind: "browser", canManage: true }, "d1", true).text).not.toContain(last);
    expect(ask({ kind: "browser" }, "other", false).text).not.toContain(last);
  });

  it("count the other places", () => {
    expect(signOutOthersQuestion(1).text).toMatch(/^1 other place is /);
    expect(signOutOthersQuestion(2).text).toMatch(/^2 other places are /);
  });
});

describe("credentialStep", () => {
  const made = device({ id: "new", expiresAt: IN_NINE });
  const list = (...devices: ListedDevice[]): DeviceList => ({
    devices,
    current: null,
    othersManage: true,
    signInAs: null,
    signInAt: null,
  });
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

it("says when a passkey was last used, and of a new one that it wasn't", () => {
  const passkey = { id: "p1", name: "MacBook", createdAt: NOON_ON_THE_10TH, lastUsedAt: null };
  expect(passkeyLine(passkey)).toBe("Not used yet");
  expect(passkeyLine({ ...passkey, lastUsedAt: FIVE_AGO })).toBe("Last used 5m ago");
});

describe("the sign-in line", () => {
  it("has a title and a sentence for every way of signing in but passkeys, which are a list", () => {
    for (const kind of SignInKind.exclude(["passkey"]).options) {
      const line = signInView(kind);
      expect(line.title).not.toBe("");
      expect(line.text).toMatch(/\.$/);
    }
  });

  it("names the account and the provider", () => {
    const account = { signInAs: "sam@example.com", signInAt: "accounts.example.com" };
    expect(signInView("oidc", account)).toEqual({
      title: "accounts.example.com",
      text: "You sign in as sam@example.com.",
    });
    expect(signInView("tailscale", account).text).toBe("You sign in as sam@example.com, from your own tailnet.");
  });
});
