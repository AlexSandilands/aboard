import { createServer, connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { DEVICES_PATH, type AddDeviceResult } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../app.ts";
import type { RunGit } from "../integrations/backup/backup.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { onFreePort } from "../test/moves.ts";
import { ownFetch } from "../test/ownFetch.ts";
import { LOCAL_SIGN_IN } from "../test/serverConfig.ts";
import { asOwner } from "../test/signIn.ts";
import { PROCESS_TEST_TIMEOUT, SERVER_WAIT } from "../test/timeouts.ts";
import { createConnectionFile } from "./runner/connectionFile.ts";
import type { HoldTimes } from "./runner/outward.ts";

// An agent's calls while Cortex is away for a short time (docs/features/fleet.md#a-short-outage): a real Cortex of two
// boards, a real runner, and between them a line the test can cut.

const cleanups: Array<() => Promise<void> | void> = [];
beforeEach(() => {
  for (const level of ["info", "warn", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(async () => {
  await stopServers();
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  vi.restoreAllMocks();
});

const until = <T>(check: () => T) => vi.waitFor(check, { ...SERVER_WAIT, interval: 10 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Work that ends when the test says so, however busy the computer is. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open: () => open(), opened };
}

/** A line to `port`: cut, it hangs up on everyone; deaf, what the server says is lost, though it hears. */
async function line(port: number) {
  const open = new Set<Socket>();
  const state = { cut: false, deaf: false, tries: 0 };
  const server = createServer((from) => {
    state.tries += 1;
    if (state.cut) return from.destroy();
    const to = connect(port, "127.0.0.1");
    for (const [socket, other] of [
      [from, to],
      [to, from],
    ] as const) {
      open.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        open.delete(socket);
        other.destroy();
      });
    }
    from.on("data", (data) => to.write(data));
    to.on("data", (data) => state.deaf || from.write(data));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const hangUp = () => open.forEach((socket) => socket.destroy());
  cleanups.push(() => {
    hangUp();
    server.close();
  });
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    state,
    cut() {
      state.cut = true;
      hangUp();
    },
    mend() {
      state.cut = false;
      state.deaf = false;
    },
  };
}

interface Answer {
  text: string;
  isError: boolean;
}

/** The runner reconnects by itself only after a minute: sooner is what a held call has it do. */
async function working(hold: Partial<HoldTimes> = {}, runGit?: RunGit) {
  let cloud: BoardsServer = await onFreePort((port) =>
    boardsServer({ signIn: LOCAL_SIGN_IN, port, pollers: true }, { fleet: { pollWaitMs: 200 } }),
  );
  const side = (await cloud.host.create({ name: "Side", color: 3 })).id;
  const contextOf = (id: string): AppContext => cloud.host.moving.contextOf(id)!;
  const ctx = () => contextOf(side);
  const project = ctx().services.projects.create({ title: "App", repository: "github.com/acme/app" });
  const task = asOwner(() => ctx().services.tasks.create({ projectId: project.id, title: "At the side" }));
  const wire = await line(cloud.config.port);
  /** What the connection file of a machine that joins this Cortex says. */
  const join = async () => {
    const { token } = await cloud.json<AddDeviceResult>(DEVICES_PATH, {
      method: "POST",
      json: { kind: "runner", name: "engine" },
    });
    return { url: wire.url, token, board: { instanceId: cloud.server.ctx.instanceId, name: "board" } };
  };
  const joined = await join();
  /** After how many failures each wait before a try was asked for. */
  const failures: number[] = [];
  const retryDelay = (count: number) => {
    failures.push(count);
    return 60_000;
  };
  const runner = await boardsServer(
    { role: "runner" },
    {
      ...(runGit ? { runGit } : {}),
      runnerHost: { outward: { fileCheckMs: 50, retryDelay, hold: { retryMs: 50, ...hold } } },
    },
  );
  const connection = createConnectionFile(runner.config.homeDir);
  connection.write(joined);
  const outward = runner.server.ctx.outward!;
  await until(() => expect(outward.status().state).toBe("connected"));
  await until(() => expect(runner.server.contexts()).toHaveLength(2));

  let lastId = 0;
  const post = (body: unknown, signal?: AbortSignal, run?: string) =>
    ownFetch(`${runner.server.url}/mcp${run ? "/run" : ""}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(run ? { authorization: `Bearer ${run}` } : {}),
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  /** A tool call as an agent on the machine makes it. */
  const call = (name: string, args: Record<string, unknown>, signal?: AbortSignal, run?: string, id = ++lastId) => {
    const answer = post(
      { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
      signal,
      run,
    ).then(async (res): Promise<Answer> => {
      const { result } = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      return { text: result.content.map((c) => c.text).join("\n"), isError: result.isError === true };
    });
    const cancel = () =>
      post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "no longer" } });
    return Object.assign(answer, { cancel });
  };
  /** By the task's id, so that Cortex is asked first which of its two boards it is on. */
  const note = (text: string, signal?: AbortSignal) => call("add_note", { task: task.id, text }, signal);
  /** The notes on the task, oldest first. */
  const notes = () =>
    ctx()
      .services.tasks.detail(task.id)
      .events.filter((e) => e.type === "note")
      .map((e) => e.payload.text);
  /** Has each of the runner's asks answered only after `later`, and lists the methods and tools asked. */
  const slowed = (later: (method: string) => Promise<unknown> | undefined) => {
    const asked: string[] = [];
    const ask = outward.ask.bind(outward);
    vi.spyOn(outward, "ask").mockImplementation(async (...args: Parameters<typeof ask>) => {
      asked.push(args[1] === "callTool" ? (args[2] as { name: string }).name : args[1]);
      const answer = await ask(...args);
      await later(args[1]);
      return answer;
    });
    return asked;
  };
  const cut = async () => {
    wire.cut();
    await until(() => expect(outward.epoch()).toBeNull());
  };
  return {
    runner: runner.server.ctx,
    connection,
    join,
    failures,
    revoke: () => cloud.server.ctx.services.devices.revoke(joined.token.split(".")[0]!),
    wire,
    outward,
    project,
    task,
    ctx,
    call,
    note,
    notes,
    slowed,
    cut,
    restart: async (whileDown: () => Promise<void>) => {
      await cloud.stop();
      await whileDown();
      cloud = await boardsServer(cloud.config, { fleet: { pollWaitMs: 200 } });
    },
  };
}

describe("an agent's calls while Cortex is away", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("wait out its restart, and each is made once, in the order they came", async () => {
    const { note, notes, call, task, project, ctx, restart } = await working();
    expect((await note("before")).isError).toBe(false);
    const made: Array<Promise<Answer>> = [];
    await restart(async () => {
      for (const text of ["one", "two", "three"]) {
        made.push(note(text));
        await pause(50);
      }
      made.push(call("create_task", { projectId: project.id, title: "Made meanwhile", markdown: "## Do\n- [ ] It" }));
      made.push(call("get_task", { task: task.id }));
    });
    for (const answer of await Promise.all(made)) expect(answer).toMatchObject({ isError: false });
    expect(notes()).toEqual(["before", "one", "two", "three"]);
    const titles = ctx()
      .services.tasks.summaries({})
      .map((t) => t.title);
    expect(titles.filter((title) => title === "Made meanwhile")).toHaveLength(1);
  });

  it("share one try to reconnect at a time", async () => {
    const { wire, note, notes, cut } = await working({ retryMs: 200 });
    await cut();
    wire.state.tries = 0;
    const waiting = ["a", "b", "c", "d", "e", "f"].map((text) => note(text));
    await pause(1_100);
    // About one each 200 ms, for all six.
    expect(wire.state.tries).toBeGreaterThan(1);
    expect(wire.state.tries).toBeLessThan(8);
    wire.mend();
    for (const answer of await Promise.all(waiting)) expect(answer.isError).toBe(false);
    expect(notes()).toHaveLength(6);
  });

  it("are refused once they have waited long enough, and aren't made later", async () => {
    const { wire, note, notes, cut } = await working({ callMs: 500 });
    await cut();
    const startedAt = Date.now();
    const refused = await note("too late");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(450);
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^UNAVAILABLE: .* can't be reached from .* since .*This call wasn't sent/);
    wire.mend();
    expect((await note("again")).isError).toBe(false);
    expect(notes()).toEqual(["again"]);
  });

  it("wait for one try alone once the outage is long, and a call that finds Cortex back is made", async () => {
    const { wire, note, notes, cut, outward, failures } = await working({ outageMs: 300, lateEveryMs: 1_500 });
    await cut();
    await pause(350);
    wire.state.tries = 0;
    const startedAt = Date.now();
    // With the clock standing still: a try can fail in the very millisecond it began, and still was one.
    vi.useFakeTimers({ toFake: ["Date"], now: startedAt });
    try {
      for (const answer of await Promise.all([note("a"), note("b")])) expect(answer.isError).toBe(true);
      expect((await note("c")).isError).toBe(true);
      expect(wire.state.tries).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    // Far less than the 45 seconds of a short outage.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    await pause(1_600);
    expect((await note("d")).isError).toBe(true);
    // The tries of calls don't make the runner's own rarer.
    expect(wire.state.tries).toBe(2);
    expect(Math.max(...failures.filter(Number.isFinite))).toBe(1);
    wire.mend();
    await pause(1_600);
    expect(outward.status().state).toBe("waiting");
    expect((await note("back")).isError).toBe(false);
    expect(notes()).toEqual(["back"]);
  });

  it("aren't made twice when the answer is lost: the agent is told to look", async () => {
    const { wire, note, notes, outward } = await working();
    // The ask before it, for which board it is, is answered.
    const ask = outward.ask.bind(outward);
    vi.spyOn(outward, "ask").mockImplementation((...args: Parameters<typeof ask>) => {
      if (args[1] === "callTool") wire.state.deaf = true;
      return ask(...args);
    });
    const lost = note("once");
    await until(() => expect(notes()).toEqual(["once"]));
    wire.cut();
    wire.mend();
    expect(await lost).toMatchObject({ isError: true, text: expect.stringMatching(/^UNAVAILABLE: .* may have been/) });
    vi.restoreAllMocks();
    expect((await note("after")).isError).toBe(false);
    expect(notes()).toEqual(["once", "after"]);
  });

  it("are made again when the answer is lost and a second time changes nothing", async () => {
    const { wire, call, task, ctx, outward } = await working();
    const ask = outward.ask.bind(outward);
    for (const [name, args] of [
      ["get_task", { task: task.id }],
      ["link", { task: task.id, value: "https://example.com/spec", label: "Spec" }],
    ] as const) {
      let sent = 0;
      const spy = vi.spyOn(outward, "ask").mockImplementation((...given: Parameters<typeof ask>) => {
        const answer = ask(...given);
        // The first is sent, and the line goes before its answer.
        if (given[1] === "callTool" && ++sent === 1) {
          wire.state.deaf = true;
          setTimeout(() => {
            wire.cut();
            wire.mend();
          }, 200);
        }
        return answer;
      });
      expect(await call(name, args)).toMatchObject({ isError: false });
      expect(sent).toBe(2);
      spy.mockRestore();
    }
    expect(
      ctx()
        .services.tasks.detail(task.id)
        .links.filter((l) => l.label === "Spec"),
    ).toHaveLength(1);
  });

  it("are held for an agent of one of Sail's runs too", async () => {
    const { runner, wire, task, call, cut } = await working({ callMs: 1_000 });
    const project = runner.services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const { token } = runner.integrations.runTools.tokens.mint(
      "run-1",
      {
        board: { tools: ["get_task"], projectId: project.id, actor: "orchestrate", onServer: true },
        host: { projectId: project.id, onServer: true },
      },
      60_000,
    );
    const read = () => call("get_task", { task: task.id }, undefined, token);
    await cut();
    expect((await read()).text).toMatch(/^UNAVAILABLE: .*This call wasn't sent/);
    expect((await call("pr_status", { pr: "acme/app#1" }, undefined, token)).text).toMatch(/^UNAVAILABLE: /);
    const held = read();
    await pause(100);
    wire.mend();
    // Cortex got it, which knows no such run.
    expect((await held).text).toMatch(/^CONFLICT: /);
  });

  it("aren't made once the agent cancels them or hangs up", async () => {
    const { wire, note, notes, cut } = await working();
    await cut();
    const hangUp = new AbortController();
    const left = note("hung up", hangUp.signal);
    const cancelled = note("cancelled");
    const kept = note("kept");
    left.catch(() => {});
    await pause(200);
    hangUp.abort();
    await cancelled.cancel();
    // Answered at once, for whoever still reads it.
    expect(await cancelled).toMatchObject({ isError: true });
    await pause(100);
    wire.mend();
    expect((await kept).isError).toBe(false);
    expect((await note("last")).isError).toBe(false);
    expect(notes()).toEqual(["kept", "last"]);
  });

  it("are let go when the outage gets long, not after their whole wait", async () => {
    const { note, cut } = await working({ outageMs: 800 });
    await cut();
    const startedAt = Date.now();
    expect(await note("a")).toMatchObject({ isError: true });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("aren't held for a server that turned this machine down, nor for one it no longer connects to", async () => {
    const { wire, note, cut, revoke, connection } = await working();
    await cut();
    const refused = note("revoked");
    revoke();
    wire.mend();
    expect(await refused).toMatchObject({ isError: true });
    // And the next isn't held at all.
    const startedAt = Date.now();
    expect(await note("next")).toMatchObject({ isError: true });
    expect(Date.now() - startedAt).toBeLessThan(5_000);

    const other = await working();
    await other.cut();
    const left = other.note("left");
    await pause(200);
    other.connection.remove();
    expect(await left).toMatchObject({ isError: true });
    connection.remove();
  });

  it("aren't taken for each other's when two agents use one id and one cancels", async () => {
    const { wire, call, task, notes, cut } = await working();
    await cut();
    const [one, two] = ["one", "two"].map((text) =>
      call("add_note", { task: task.id, text }, undefined, undefined, 1_000),
    ) as [ReturnType<typeof call>, ReturnType<typeof call>];
    await pause(200);
    await one.cancel();
    await pause(100);
    wire.mend();
    expect((await one).isError).toBe(false);
    expect((await two).isError).toBe(false);
    expect(new Set(notes())).toEqual(new Set(["one", "two"]));
    expect(notes()).toHaveLength(2);
  });

  it("wait to hear whether a Cortex that comes back chooses the board", async () => {
    const { wire, outward, call, task, cut } = await working();
    await cut();
    const read = call("get_task", { task: task.id });
    await pause(100);
    // One of before it did, which `ask` would tell by refusing.
    const chooses = outward.choosesBoard.bind(outward);
    vi.spyOn(outward, "choosesBoard").mockImplementation(() => (chooses() === null ? null : false));
    const ask = vi.spyOn(outward, "ask");
    wire.mend();
    expect((await read).text).toContain("At the side");
    expect(ask.mock.calls.map(([, method]) => method)).not.toContain("chooseBoard");
  });

  it("never follow this machine to another Cortex", async () => {
    const [here, there] = [await working(), await working()];
    // The task has the same number on both.
    const args = { task: "#1", text: "for the first" };
    const asked = here.slowed(() => undefined);
    await here.cut();
    const held = here.call("add_note", args);
    await pause(200);
    here.connection.write(await there.join());
    expect(await held).toMatchObject({ isError: true, text: expect.stringMatching(/another board.*wasn't sent/) });
    await until(() => expect(here.outward.cortex()?.url).toBe(there.wire.url));
    await until(() => expect(here.outward.status().state).toBe("connected"));
    expect(asked).not.toContain("chooseBoard");
    expect(asked).not.toContain("add_note");
    expect(there.notes()).toEqual([]);
  });

  it("aren't sent to another Cortex that this machine was connected to while they were got ready", async () => {
    const [here, there] = [await working(), await working()];
    const next = await there.join();
    const asked = here.slowed(async (method) => {
      if (method !== "chooseBoard") return;
      here.connection.write(next);
      await until(() => expect(here.outward.cortex()?.url).toBe(there.wire.url));
    });
    expect(await here.note("for the first")).toMatchObject({
      isError: true,
      text: expect.stringMatching(/another board.*wasn't sent/),
    });
    expect(asked).toContain("chooseBoard");
    expect(asked).not.toContain("add_note");
  });

  it("go out in the order they came, however long each takes to get ready", async () => {
    const { wire, call, task, note, notes, cut, slowed } = await working();
    const tools = (asked: string[]) => asked.filter((name) => ["link", "add_note"].includes(name));
    // Looked up first: which task it is, for the terminal the board opened.
    const session = (sessionId: string) =>
      call("link", {
        task: task.id,
        agentSession: { harness: "codex", sessionId, cwd: "/work", launch: "a-launch-token" },
      });
    const asked = slowed((method) => (method === "findTask" ? pause(500) : undefined));
    await cut();
    const slow = session("11111111-1111-4111-8111-111111111111");
    await pause(100);
    const quick = note("after the link");
    await pause(100);
    wire.mend();
    expect((await quick).isError).toBe(false);
    await slow;
    expect(tools(asked)).toEqual(["link", "add_note"]);

    // One that is cancelled while it is got ready holds up nobody.
    vi.restoreAllMocks();
    let done = () => {};
    const stuck = new Promise<void>((resolve) => (done = resolve));
    const again = slowed((method) => (method === "findTask" ? stuck : undefined));
    await cut();
    const cancelled = session("22222222-2222-4222-8222-222222222222");
    await pause(100);
    const next = note("after the cancelled one");
    await pause(100);
    wire.mend();
    await until(() => expect(again).toContain("findTask"));
    await pause(200);
    expect(tools(again)).toEqual([]);
    await cancelled.cancel();
    expect((await next).isError).toBe(false);
    done();
    expect((await cancelled).isError).toBe(true);
    expect(tools(again)).toEqual(["add_note"]);
    expect(notes()).toEqual(["after the link", "after the cancelled one"]);
  });

  it("aren't sent when their answer could come too late, and one that is lost is said to be in time", async () => {
    const { wire, call, project, note, notes, slowed } = await working({ answerMs: 3_000, leastAskMs: 1_000 });
    let wait = 2_300;
    const asked = slowed((method) => {
      if (method === "chooseBoard") return pause(wait);
      return undefined;
    });
    expect(await note("late")).toMatchObject({
      isError: true,
      text: expect.stringMatching(/^UNAVAILABLE: .*before it changed anything/),
    });
    expect(asked).not.toContain("add_note");
    expect(notes()).toEqual([]);

    // A task made from a ticket may take Cortex long, and the agent's own limit is the same.
    vi.restoreAllMocks();
    wait = 1_000;
    slowed((method) => {
      if (method !== "chooseBoard") return undefined;
      return pause(wait).then(() => void (wire.state.deaf = true));
    });
    const startedAt = Date.now();
    const lost = await call("create_task", { projectId: project.id, title: "Slow", markdown: "## Do\n- [ ] It" });
    expect(lost).toMatchObject({ isError: true, text: expect.stringMatching(/may have been made/) });
    expect(Date.now() - startedAt).toBeGreaterThan(2_400);
    // The limit of 3 seconds, and what a busy computer adds.
    expect(Date.now() - startedAt).toBeLessThan(6_000);
  });

  it("are sent while Cortex is there, though getting them ready took longer than they would be held", async () => {
    const { note, notes, slowed } = await working({ callMs: 200 });
    slowed((method) => (method === "chooseBoard" ? pause(500) : undefined));
    expect((await note("slow")).isError).toBe(false);
    expect(notes()).toEqual(["slow"]);
  });

  it.each([
    ["its remote", "remote"],
    ["its checkout", "rev-parse"],
  ])("are refused in time when git is slow to say %s, and no more git is run nor anything sent", async (_, slow) => {
    let stopped = false;
    const looking = gate();
    const ran: string[] = [];
    const { call, slowed } = await working({ answerMs: 1_500, leastAskMs: 500 }, async (args, _cwd, _env, signal) => {
      ran.push(args[0]!);
      if (args[0] === slow) {
        signal?.addEventListener("abort", () => (stopped = true));
        await looking.opened;
      }
      return { code: 1, stdout: "", stderr: "" };
    });
    const asked = slowed(() => undefined);
    const late = await call("add_to_backlog", { workspacePath: tmpdir(), title: "Late" });
    expect(late).toMatchObject({ isError: true, text: expect.stringMatching(/before it changed anything/) });
    expect(stopped).toBe(true);
    expect(ran.at(-1)).toBe(slow);
    const before = ran.length;
    looking.open();
    await pause(200);
    expect(ran).toHaveLength(before);
    expect(asked).toEqual([]);
  });

  it("are refused in time when the git host is slow, and rerun no CI after that", async () => {
    const { runner, call, outward } = await working({ answerMs: 1_500, leastAskMs: 500 });
    const project = runner.services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const rerun = () =>
      runner.integrations.runTools.tokens.mint("run-1", { host: { projectId: project.id, onServer: true } }, 60_000)
        .token;
    const ask = outward.ask.bind(outward);
    const ref = { host: "github.com", repo: "acme/app", number: 7 };
    vi.spyOn(outward, "ask").mockImplementation((...args: Parameters<typeof ask>) =>
      args[1] === "findRunPr"
        ? Promise.resolve({ ref, url: "https://github.com/acme/app/pull/7", task: "#1" })
        : ask(...args),
    );
    const reading = gate();
    const rerunning = gate();
    const headSha = "a".repeat(40);
    let read = 0;
    let reruns = 0;
    const host = {
      capabilities: { ci: true },
      readSnapshot: () => Promise.resolve({ state: "open", headOid: headSha, headRef: "feature" }),
      listChecks: () => Promise.resolve([]),
      getJobLog: () => Promise.resolve(""),
      getCiRun: async (_host: string, _repo: string, id: number) => {
        await reading.opened;
        read += 1;
        return { id, name: "CI", status: "completed", conclusion: "failure", attempt: 1, headSha, jobs: [] };
      },
      rerunFailedJobs: () => {
        reruns += 1;
        return rerunning.opened;
      },
    };
    vi.spyOn(runner.integrations.runTools, "gitHost").mockReturnValue(host as never);
    const ciRerun = () => call("ci_rerun", { pr: "acme/app#7", runId: 11 }, undefined, rerun());

    expect(await ciRerun()).toMatchObject({
      isError: true,
      text: expect.stringMatching(/^UNAVAILABLE: .*before it changed anything/),
    });
    expect(read).toBe(0);
    reading.open();
    await until(() => expect(read).toBe(1));
    await pause(100);
    expect(reruns).toBe(0);

    // Asked for already, and it is the host that takes long: the agent is told to look.
    expect(await ciRerun()).toMatchObject({
      isError: true,
      text: expect.stringMatching(/^UNAVAILABLE: .*may have been made/),
    });
    expect(reruns).toBe(1);
    rerunning.open();
  });
});
