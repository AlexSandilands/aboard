import { commandAnswerPath, commandRunPath, COMMANDS_PATH, type CommandReply, type Passkey } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SignInConfig } from "../signInConfig.ts";
import { stopServers } from "../test/boards.ts";
import { commandLine } from "../test/commandLine.ts";
import { ownFetch } from "../test/ownFetch.ts";

afterEach(stopServers);

describe("devices", () => {
  it("lists them at once for the owner, and to an agent only after a yes", async () => {
    const { own, agent, onMachine, answer, services } = await commandLine();
    services.devices.add({ kind: "browser", name: "phone" });
    const list = await own("devices list");
    expect(list.state).toBe("read");
    expect(list.text).toMatch(/phone +browser +never used +can manage Cortex/);
    expect(list.text).toMatch(/laptop +command line +used just now/);
    expect((await own("history")).data).toEqual({ runs: [] });
    for (const run of [agent, onMachine]) {
      const asked = await run("devices list");
      expect(asked).toMatchObject({ state: "waiting", text: "", data: null });
      expect(asked.run?.question?.title).toBe("Show what is signed in to Cortex?");
    }
    const refused = await answer(await agent("devices list"), false);
    expect(refused).toMatchObject({ state: "refused", data: null });
    expect((await answer(await agent("devices list"))).text).toContain("phone");
  });

  it("renames one, and lets a browser manage Cortex or stops it, after the yes", async () => {
    const { own, answer, services } = await commandLine();
    const laptop = services.devices.add({ kind: "browser", name: "first" }).device;
    const phone = services.devices.add({ kind: "browser", name: "phone" }).device;
    expect((await own("devices rename", { device: "phone", name: "pocket" })).text).toBe("phone is called pocket now.");
    expect((await own("devices allow", { device: "laptop" })).error).toContain("Only a browser");
    expect((await own("devices allow", { device: "first" })).error).toContain("already");
    expect((await own("devices allow", { device: "first", off: true })).error).toContain("is the last device");
    const asked = await own("devices allow", { device: "pocket" });
    expect(services.devices.canManage(phone.id)).toBe(false);
    expect((await answer(asked)).text).toBe("pocket can manage Cortex now.");
    expect(services.devices.canManage(phone.id)).toBe(true);
    await answer(await own("devices allow", { device: "first", off: true }));
    expect(services.devices.canManage(laptop.id)).toBe(false);
  });

  it("signs a browser out, and names the other command for a key", async () => {
    const { own, answer, server, services, machineId } = await commandLine();
    const phone = services.devices.add({ kind: "browser", name: "phone" }).device;
    const cutOff = vi.spyOn(server.host, "credentialRevoked");
    expect((await own("devices sign-out", { device: "engine" })).error).toContain("`keys revoke` ends that");
    expect((await own("keys revoke", { key: "phone" })).error).toContain("`devices sign-out` ends that");
    const asked = await own("devices sign-out", { device: "phone" });
    expect(asked.run?.question?.body).toContain("the last device that can manage Cortex");
    expect(services.devices.active(phone.id)).toBe(true);
    await answer(asked);
    expect(services.devices.active(phone.id)).toBe(false);
    await answer(await own("keys revoke", { key: "engine" }));
    expect(services.devices.active(machineId)).toBe(false);
    expect(cutOff.mock.calls).toEqual([[phone.id], [machineId]]);
  });

  it("tells an agent nothing of what is on the list before a yes, in a refusal or in the question", async () => {
    const { own, agent, onMachine, answer, services } = await commandLine();
    const app = services.devices.add({ kind: "connector", name: "Assistant" }).device;
    const twins = [1, 2].map(() => services.devices.add({ kind: "browser", name: "Twin" }).device);
    const known = [app.id, ...twins.map((d) => d.id), "Assistant", "Twin", "assistant", "browser", "never", "ago"];
    for (const run of [agent, onMachine]) {
      const refusals = [
        await run("devices sign-out", { device: "nobody" }),
        await run("devices sign-out", { device: "twin" }),
        await run("keys revoke", { key: "nobody" }),
        await run("devices sign-out", { device: "engine" }),
      ].map(({ error }) => error);
      expect(refusals).toEqual([
        expect.stringMatching(/^There is no device or key nobody\. `devices list` shows them, after a yes/),
        expect.stringMatching(/^More than one of the devices is called twin\. Pass the id/),
        expect.stringMatching(/^There is no device or key nobody/),
        "This command isn't for that one: `keys revoke` ends it",
      ]);
      const asked = await run("devices rename", { device: "ASSISTANT", name: "mine" });
      expect(asked.run).toMatchObject({
        state: "waiting",
        question: { title: "A yes to `devices rename`", facts: [] },
      });
      // That it can manage Cortex already, or never could, is on the list too.
      const allowed = await run("devices allow", { device: app.id });
      expect(allowed.state).toBe("waiting");
      const read = [refusals, asked, allowed, await run("requests list"), await run("history", { id: asked.run!.id })];
      const said = JSON.stringify(read).replaceAll(app.id, "").replaceAll("ASSISTANT", "");
      for (const word of known.filter((w) => w !== app.id)) expect([word, said.includes(word)]).toEqual([word, false]);
      // The owner reads all of it.
      const [there] = ((await own("requests list")).data as { requests: Array<{ question: unknown }> }).requests;
      expect(JSON.stringify(there!.question)).toContain("Assistant → mine");
      expect((await answer(allowed)).error).toContain("Only a browser");
      await answer(asked, false);
    }
    expect((await own("devices sign-out", { device: "nobody" })).error).toContain("Assistant");
  });

  it("changes nothing while the server moves", async () => {
    const { own, server } = await commandLine();
    vi.spyOn(server.host.serverMoves!, "devicesRefusal").mockReturnValue("The server is moving to there");
    for (const [command, args] of [
      ["devices rename", { device: "laptop", name: "x" }],
      ["devices sign-out", { device: "laptop" }],
      ["keys create", { name: "x" }],
      ["keys revoke", { key: "engine" }],
    ] as const) {
      expect([command, (await own(command, args)).error]).toEqual([command, "The server is moving to there"]);
    }
    expect((await own("devices list")).state).toBe("read");
  });
});

describe("keys create", () => {
  it("shows the key once, to whoever asked, and keeps only its hash", async () => {
    const { own, answer, look, server, services } = await commandLine();
    const warned = vi.spyOn(console, "info");
    const asked = await own("keys create", { name: "codex" });
    expect(services.devices.list().some((d) => d.name === "codex")).toBe(false);
    const done = await answer(asked);
    const { key, url, kind } = done.data as { key: string; url: string; kind: string };
    expect(kind).toBe("client");
    expect(url).toMatch(/\/mcp$/);
    expect(done.text).toContain(key);
    expect(services.devices.verify(key)).toMatchObject({ name: "codex", kind: "client" });

    const later = await look(asked);
    expect(later.data).toMatchObject({ name: "codex", key: null });
    const db = server.server.ctx.server!.db;
    const everything = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map(({ name }) => db.prepare(`SELECT * FROM "${String(name)}"`).all());
    const seen = [later, await own("history"), await own("logs"), everything, warned.mock.calls];
    // Its secret half: the id before it is no secret.
    expect(JSON.stringify(seen)).not.toContain(key.split(".")[1]);
    const notices = services.notifications.list({});
    expect(JSON.stringify(notices)).not.toContain(key.split(".")[1]);
  });

  it("keeps the key for who looks next when nobody was left to read the answer", async () => {
    const { server, services } = await commandLine();
    const { token } = services.devices.add({ kind: "cli", name: "tablet" });
    const call = async (path: string, init: RequestInit = {}) => {
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const res = await ownFetch(`${server.server.url}${path}`, { ...init, headers });
      return (await res.json()) as CommandReply;
    };
    const body = JSON.stringify({ command: "keys create", args: { name: "codex" } });
    const { id } = (await call(COMMANDS_PATH, { method: "POST", body })).run!;
    const looks = vi.spyOn(server.host.commands, "look");
    const terminal = new AbortController();
    const lost = call(`${commandRunPath(id)}?wait=25`, { signal: terminal.signal }).catch(() => "lost");
    await vi.waitFor(() => expect(looks).toHaveBeenCalledOnce());
    terminal.abort();
    expect(await lost).toBe("lost");
    // It stops waiting at once, rather than take the key when the yes comes.
    expect(await looks.mock.results[0]!.value).toMatchObject({ run: { state: "waiting" }, result: null });
    await server.json(commandAnswerPath(id), { method: "POST", json: { yes: true } });
    await vi.waitFor(() => expect(server.host.commands.waiting()).toEqual([]));
    const { result } = await call(`${commandRunPath(id)}?wait=5`);
    expect(services.devices.verify((result!.data as { key: string }).key)).toMatchObject({ name: "codex" });
  });

  it("gives a machine's key with the line that uses it", async () => {
    const { own, answer } = await commandLine();
    const done = await answer(await own("keys create", { name: "bridge", kind: "runner" }));
    const { key } = done.data as { key: string };
    expect(done.text).toMatch(new RegExp(`connect http\\S+ ${key.replace(".", "\\.")}`));
  });

  it("names an address that answers, and says so when only Cortex's computer reaches it", async () => {
    const { own, answer, server } = await commandLine();
    const { fleet } = server.host.contexts()[0]!.integrations;
    const list = fleet.list();
    const at = vi.spyOn(fleet, "list");
    const text = async (joinAddress: Partial<typeof list.joinAddress>) => {
      at.mockReturnValue({ ...list, joinAddress: { ...list.joinAddress, ...joinAddress } });
      return (await answer(await own("keys create", { name: "codex" }))).text;
    };
    const closed = await text({ url: "http://100.64.0.1:4319", listens: false });
    expect(closed).toContain("Send it to http://127.0.0.1:");
    expect(closed).toContain("for its own computer only");
    const open = await text({ url: "http://100.64.0.1:4319", listens: true });
    expect(open).toContain("Send it to http://100.64.0.1:4319/mcp");
    expect(open).not.toContain("own computer only");
  });

  it("goes to the agent that asked, and to no other terminal", async () => {
    const { agent, answer, look } = await commandLine();
    const asked = await agent("keys create", { name: "codex" });
    const seen = await answer(asked);
    expect(seen.text).toContain("make another");
    // Another agent with the same key finds the request in the list, and gets no more than what was kept.
    const others = { ...asked, claim: undefined };
    for (const other of [others, { ...asked, claim: "guessed" }]) {
      expect((await look(other, "codex")).data).toMatchObject({ name: "codex", key: null });
    }
    expect(JSON.stringify(await agent("history", { id: asked.run!.id }))).not.toContain(asked.claim);
    expect((await look(asked, "claude-code")).data).toMatchObject({ key: expect.stringContaining(".") });
    expect((await look(asked, "claude-code")).data).toMatchObject({ key: null });
  });
});

describe("passkeys", () => {
  const listed: Passkey[] = [
    { id: "p1", name: "YubiKey", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null },
    { id: "p2", name: "Phone", createdAt: "2026-12-02T00:00:00.000Z", lastUsedAt: null },
  ];

  it("are refused on a Cortex that signs in otherwise", async () => {
    const { own, agent } = await commandLine();
    for (const run of [own, agent])
      expect((await run("passkeys list")).error).toContain("doesn't sign in with passkeys");
  });

  it("are listed, renamed and removed, but for the last", async () => {
    const { own, agent, answer, server, services } = await commandLine();
    const { config } = server.host.contexts()[0]!;
    config.signIn = { ...config.signIn, provider: { kind: "passkey" } } as SignInConfig;
    vi.spyOn(services.passkeys, "list").mockReturnValue(listed);
    const last = vi.spyOn(services.passkeys, "revokeRefusal").mockReturnValue("This is the last passkey");
    const rename = vi.spyOn(services.passkeys, "rename").mockReturnValue({ ...listed[0]!, name: "Key" });
    const revoke = vi.spyOn(services.passkeys, "revoke").mockReturnValue();
    expect((await own("passkeys list")).text).toContain("YubiKey");
    expect((await agent("passkeys list")).state).toBe("waiting");
    expect((await agent("passkeys remove", { passkey: "none" })).error).not.toMatch(/YubiKey|Phone/);
    const removal = await agent("passkeys remove", { passkey: "p1" });
    expect(removal.state).toBe("waiting");
    expect(JSON.stringify(removal)).not.toMatch(/YubiKey|never|ago/);
    expect((await own("passkeys rename", { passkey: "yubikey", name: "Key" })).state).toBe("done");
    expect(rename).toHaveBeenCalledWith("p1", "Key");
    expect((await own("passkeys remove", { passkey: "Phone" })).error).toBe("This is the last passkey");
    last.mockReturnValue(null);
    const asked = await own("passkeys remove", { passkey: "Phone" });
    expect(revoke).not.toHaveBeenCalled();
    expect((await answer(asked)).text).toBe("Removed the passkey Phone.");
    expect(revoke).toHaveBeenCalledWith("p2");
  });
});
