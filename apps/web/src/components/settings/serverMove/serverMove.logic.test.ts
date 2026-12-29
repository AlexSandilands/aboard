import type { ServerMoveMachine, ServerMoveView } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  beforeTheMove,
  defaultSignIn,
  httpsAddress,
  machineChoices,
  moveActions,
  moveFraction,
  moveHeadline,
  platformName,
  serverCounts,
  startBlock,
  startChecked,
  startGate,
  signInOf,
  stageLine,
  runnerLine,
  verifyProblems,
} from "./serverMove.logic";

const machine = (name: string, why: string | null): ServerMoveMachine => ({
  id: name,
  name,
  connected: why === null,
  host: null,
  why,
});

describe("defaultSignIn", () => {
  it("picks a passkey at the machine's tailnet name when it has one, never Tailscale sign-in: agents run there", () => {
    expect(defaultSignIn({ tailnetName: "engine.tail1.ts.net" })).toMatchObject({
      kind: "passkey",
      publicUrl: "https://engine.tail1.ts.net",
    });
  });

  it("picks a passkey otherwise, with no address to guess", () => {
    expect(defaultSignIn({ tailnetName: null })).toMatchObject({ kind: "passkey", publicUrl: "" });
    expect(defaultSignIn(null).kind).toBe("passkey");
  });
});

describe("httpsAddress", () => {
  it("takes a bare host as https and keeps only the origin", () => {
    expect(httpsAddress("cortex.example.com/board")).toEqual({ url: "https://cortex.example.com" });
  });

  it("refuses http and nonsense", () => {
    expect(httpsAddress("http://cortex.example.com")).toEqual({ problem: "Use an https:// address." });
    expect(httpsAddress("")).toHaveProperty("problem");
    expect(httpsAddress("https://")).toHaveProperty("problem");
  });
});

describe("signInOf", () => {
  it("refuses Tailscale sign-in for a Windows machine, which the new Cortex would refuse at start (R11)", () => {
    const form = {
      ...defaultSignIn(null),
      kind: "tailscale" as const,
      publicUrl: "https://e.ts.net",
      ownerEmail: "a@b.c",
    };
    expect(signInOf(form, { platform: "win32" })).toMatchObject({ problem: expect.stringContaining("Windows") });
    expect(signInOf(form, { platform: "linux" })).toHaveProperty("signIn");
  });

  const form = { ...defaultSignIn(null), publicUrl: "cortex.example.com" };

  it("needs no email for a passkey", () => {
    expect(signInOf(form)).toEqual({
      signIn: { kind: "passkey", publicUrl: "https://cortex.example.com", ownerEmail: "", oidc: null, workos: null },
    });
  });

  it("needs the owner's email for every other way", () => {
    expect(signInOf({ ...form, kind: "tailscale" })).toEqual({ problem: "Enter the email you sign in with." });
    expect(signInOf({ ...form, kind: "tailscale", ownerEmail: " me@example.com " })).toMatchObject({
      signIn: { kind: "tailscale", ownerEmail: "me@example.com" },
    });
  });

  it("needs the issuer, client id and secret for OpenID Connect", () => {
    const oidc = { ...form, kind: "oidc" as const, ownerEmail: "me@example.com" };
    expect(signInOf(oidc)).toHaveProperty("problem");
    expect(
      signInOf({ ...oidc, oidcIssuer: "https://id.example.com", oidcClientId: "a", oidcClientSecret: "b" }),
    ).toEqual({
      signIn: {
        kind: "oidc",
        publicUrl: "https://cortex.example.com",
        ownerEmail: "me@example.com",
        oidc: { issuer: "https://id.example.com", clientId: "a", clientSecret: "b" },
        workos: null,
      },
    });
  });

  it("needs the key and client id for WorkOS", () => {
    const workos = { ...form, kind: "workos" as const, ownerEmail: "me@example.com" };
    expect(signInOf(workos)).toHaveProperty("problem");
    expect(signInOf({ ...workos, workosApiKey: "k", workosClientId: "c" })).toMatchObject({
      signIn: { workos: { apiKey: "k", clientId: "c" }, oidc: null },
    });
  });
});

describe("beforeTheMove", () => {
  const host = { port: 4400, serveSocket: "/home/me/.cortex/serve/tailscale.sock", platform: "linux" };

  it("points tailscale serve at the socket the new Cortex listens on for Tailscale sign-in", () => {
    expect(beforeTheMove("tailscale", host, "https://engine.tail1234.ts.net")).toMatchObject({
      command: "tailscale serve --bg unix:/home/me/.cortex/serve/tailscale.sock",
    });
  });

  it("says Tailscale sign-in can't be had on Windows, and an older runner elsewhere gets the usual path (R11)", () => {
    const windows = { port: 4400, serveSocket: null, platform: "win32" };
    const none = beforeTheMove("tailscale", windows, "https://engine.tail1234.ts.net");
    expect(none.command).toBeNull();
    expect(none.before).toContain("Windows");
    const older = beforeTheMove("tailscale", { ...windows, platform: "linux" }, "https://engine.tail1234.ts.net");
    expect(older.command).toBe("tailscale serve --bg unix:<its Cortex data folder>/serve/tailscale.sock");
  });

  it("quotes a socket path with spaces or quotes as one shell argument (R10)", () => {
    const at = (serveSocket: string) =>
      beforeTheMove("tailscale", { ...host, serveSocket }, "https://engine.tail1234.ts.net").command;
    expect(at("/srv/Team Board/serve/tailscale.sock")).toBe(
      "tailscale serve --bg 'unix:/srv/Team Board/serve/tailscale.sock'",
    );
    expect(at("/srv/it's $(here)/tailscale.sock")).toBe(
      `tailscale serve --bg 'unix:/srv/it'\\''s $(here)/tailscale.sock'`,
    );
  });

  it("gives the tailscale serve line for the port for another sign-in at a tailnet address", () => {
    expect(beforeTheMove("passkey", host, "https://engine.tail1234.ts.net")).toMatchObject({
      command: "tailscale serve --bg 4400",
    });
  });

  it("asks for a proxy for the rest", () => {
    const proxy = beforeTheMove("passkey", host, "https://board.example.com");
    expect(proxy.command).toBeNull();
    expect(proxy.before).toContain("port 4400");
    // The default form is the same: a passkey at the tailnet name when the machine has one.
    const form = defaultSignIn({ tailnetName: "engine.tail1234.ts.net" });
    expect(beforeTheMove(form.kind, host, form.publicUrl).command).toBe("tailscale serve --bg 4400");
  });
});

describe("platformName", () => {
  it("writes the platforms as people do, and leaves others as they are", () => {
    expect(["linux", "darwin", "win32", "freebsd"].map(platformName)).toEqual(["Linux", "macOS", "Windows", "freebsd"]);
  });
});

describe("choices", () => {
  it("lists the machines that can take it first", () => {
    const list = machineChoices({ machines: [machine("old", "update it"), machine("engine", null)] });
    expect(list.map((m) => m.name)).toEqual(["engine", "old"]);
  });

  it("counts what moves, images only when there are some", () => {
    expect(serverCounts({ counts: { boards: 2, tasks: 1, devices: 3, machines: 1, images: 0 } })).toBe(
      "2 boards, 1 task, 3 devices, 1 machine",
    );
    expect(serverCounts({ counts: { boards: 1, tasks: 0, devices: 0, machines: 0, images: 2343 } })).toContain(
      "2,343 images",
    );
  });
});

describe("a move under way", () => {
  const at = (stage: ServerMoveView["stage"], readOnly = false) => ({ stage, readOnly, progress: null, to: "engine" });
  const MB = 1024 * 1024;

  it("says on the page what it is, and that the boards are read-only only while they are", () => {
    expect(moveHeadline(at("allowing"))).toEqual({
      title: "Moving Cortex to engine",
      line: "Waiting for you to allow it on engine.",
    });
    const images = { done: 120, total: 2_343, bytes: 12 * MB, totalBytes: 257 * MB };
    expect(moveHeadline({ ...at("images"), progress: images }).line).toBe(
      "Copying images, 120 of 2,343 (12.0 MB of 257.0 MB). You can keep working.",
    );
    const rest = { done: 1, total: 5, bytes: 4 * MB, totalBytes: 50 * MB };
    expect(moveHeadline({ ...at("copying", true), progress: rest }).line).toBe(
      "Copying the databases and what is new, 1 of 5 (4.0 MB of 50.0 MB). Boards are read-only while the rest is copied.",
    );
    expect(moveHeadline(at("building", true)).line).toContain("Your boards are read-only until it's done.");
    // The new host can go quiet in either part.
    expect(moveHeadline(at("waiting")).line).toContain("You can keep working.");
    expect(moveHeadline(at("waiting", true)).line).toContain("Your boards are read-only until it's done.");
    expect(moveHeadline(at("verifying")).title).toBe("Cortex runs on engine now");
    expect(moveHeadline(at("failed")).title).toBe("The move to engine didn't finish");
  });

  it("says it is on hold for work here, with the boards open, and offers to try again or cancel", () => {
    const { title, line } = moveHeadline(at("on-hold"));
    expect(title).toBe("The move to engine is on hold");
    expect(line).toContain("Your boards stay open");
    expect(moveActions({ stage: "on-hold" })).toMatchObject({ retry: true, cancel: true, dismiss: false });
  });

  it("says where it stands", () => {
    expect(stageLine(at("allowing"))).toBe("Waiting for you to allow it on engine");
    expect(stageLine(at("images"))).toBe("Copying images");
    expect(stageLine(at("verifying"))).toContain("finish or roll back");
  });

  it("shows a bar only while copying", () => {
    const progress = { done: 1, total: 10, bytes: 50, totalBytes: 100 };
    expect(moveFraction({ stage: "images", progress })).toBe(0.5);
    expect(moveFraction({ stage: "copying", progress })).toBe(0.5);
    expect(moveFraction({ stage: "copying", progress: { ...progress, bytes: 0, totalBytes: 0 } })).toBeNull();
    expect(moveFraction({ stage: "verifying", progress })).toBeNull();
  });

  it("cancels before the switch, finishes or rolls back after it", () => {
    expect(moveActions({ stage: "images" })).toMatchObject({ retry: false, cancel: true, finish: false });
    expect(moveActions({ stage: "copying" })).toMatchObject({ cancel: true, finish: false, rollback: false });
    expect(moveActions({ stage: "switching" })).toMatchObject({ cancel: false, finish: false, rollback: false });
    expect(moveActions({ stage: "verifying" })).toMatchObject({ cancel: false, finish: true, rollback: true });
    expect(moveActions({ stage: "waiting" })).toMatchObject({ retry: true, cancel: true });
    expect(moveActions({ stage: "rolling-back" })).toMatchObject({ retry: true, cancel: true, rollback: false });
  });

  it("keeps a done move on screen, for its week, and lets the rest be dismissed", () => {
    expect(moveActions({ stage: "done" }).dismiss).toBe(false);
    expect(moveActions({ stage: "rolled-back" }).dismiss).toBe(true);
    expect(moveActions({ stage: "failed" }).dismiss).toBe(true);
  });

  it("lists what is still to check before finishing", () => {
    const runners = [
      { id: "m-engine", name: "engine", state: "moved" as const, why: null, connected: true },
      { id: "m-laptop", name: "laptop", state: "unreached" as const, why: null, connected: false },
    ];
    expect(verifyProblems({ runners, ownerSignedIn: false })).toEqual([
      "laptop hasn't connected to the new host yet.",
      "You haven't signed in on the new host yet.",
    ]);
    expect(verifyProblems({ runners: runners.slice(0, 1), ownerSignedIn: true })).toEqual([]);
    const two = [...runners, { id: "m-pi", name: "pi", state: "moved" as const, why: null, connected: false }];
    expect(verifyProblems({ runners: two, ownerSignedIn: true })).toEqual([
      "laptop and pi haven't connected to the new host yet.",
    ]);
  });
});

describe("runnerLine", () => {
  it("doesn't name an unreached machine twice, and puts a refusal's reason after what happened", () => {
    expect(runnerLine({ state: "unreached", why: "pi isn't connected.", connected: false })).toBe("wasn't connected");
    expect(runnerLine({ state: "refused", why: "Its version can't follow a move: update it", connected: false })).toBe(
      "didn't take the new address: its version can't follow a move: update it",
    );
    expect(runnerLine({ state: "moved", why: null, connected: true })).toBe("connected there");
    expect(runnerLine({ state: "moved", why: null, connected: false })).toBe("took the new address, not connected yet");
  });
});

describe("startBlock", () => {
  const preview = { refusals: [] as string[] };
  const fresh = { error: null, isFetching: false };
  const idle = { move: null, movedTo: null };
  it("lets a move start only on a fresh preview and with no move under way; work here only counts later", () => {
    expect(startBlock({ ...fresh, data: preview }, { ...fresh, data: idle })).toBeNull();
    expect(startBlock({ ...fresh, data: { refusals: ["An agent is working"] } }, { ...fresh, data: idle })).toBeNull();
  });

  it("refuses a cached preview or idle answer once reading it again failed, or while it is read again", () => {
    expect(startBlock({ data: preview, error: new Error("503"), isFetching: false }, { ...fresh, data: idle })).toBe(
      "preview",
    );
    expect(startBlock({ data: preview, error: null, isFetching: true }, { ...fresh, data: idle })).toBe("preview");
    expect(startBlock({ ...fresh, data: preview }, { data: idle, error: new Error("503"), isFetching: false })).toBe(
      "current",
    );
    expect(startBlock({ ...fresh, data: preview }, { data: idle, error: null, isFetching: true })).toBe("current");
  });

  it("refuses while a move is under way or after one, as a second start would cancel it", () => {
    const move = { stage: "copying" } as unknown as ServerMoveView;
    expect(startBlock({ ...fresh, data: preview }, { ...fresh, data: { move, movedTo: null } })).toBe("moving");
    expect(startBlock({ ...fresh, data: preview }, { ...fresh, data: { move: null, movedTo: { url: "x" } } })).toBe(
      "moving",
    );
  });
});

describe("startChecked", () => {
  const idle = { data: { move: null, movedTo: null }, error: null };
  it("starts only once a fresh read of where a move stands finds none", async () => {
    const start = vi.fn<() => void>();
    await expect(startChecked(() => Promise.resolve(idle), start)).resolves.toBe("started");
    expect(start).toHaveBeenCalledOnce();
  });

  it("stops when another window started a move since the dialog opened, or after a preview retry", async () => {
    const start = vi.fn<() => void>();
    const moving = { data: { move: { stage: "allowing" }, movedTo: null }, error: null };
    await expect(startChecked(() => Promise.resolve(moving), start)).resolves.toBe("moving");
    await expect(
      startChecked(() => Promise.resolve({ data: { move: null, movedTo: { url: "x" } }, error: null }), start),
    ).resolves.toBe("moving");
    expect(start).not.toHaveBeenCalled();
  });

  it("stops when the read fails, though an earlier answer said none", async () => {
    const start = vi.fn<() => void>();
    await expect(startChecked(() => Promise.resolve({ ...idle, error: new Error("503") }), start)).resolves.toBe(
      "failed",
    );
    expect(start).not.toHaveBeenCalled();
  });

  it("posts nothing once the dialog is cancelled, escaped, edited or gone while the read is held", async () => {
    const start = vi.fn<() => void>();
    const gate = startGate();
    let answer: (value: typeof idle) => void = () => {};
    const held = new Promise<typeof idle>((resolve) => (answer = resolve));
    const result = startChecked(() => held, start, gate.next());
    // Cancel, Escape, an edit and the dialog unmounting all drop the attempt.
    gate.drop();
    answer(idle);
    await expect(result).resolves.toBe("dropped");
    expect(start).not.toHaveBeenCalled();
  });

  it("lets only the latest attempt start", async () => {
    const start = vi.fn<() => void>();
    const gate = startGate();
    const first = gate.next();
    const second = gate.next();
    await expect(startChecked(() => Promise.resolve(idle), start, first)).resolves.toBe("dropped");
    await expect(startChecked(() => Promise.resolve(idle), start, second)).resolves.toBe("started");
    expect(start).toHaveBeenCalledOnce();
  });
});
