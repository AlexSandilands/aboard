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
  const retryDelay = () => 60_000;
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
  /** Links a session of a terminal the board opened: Cortex is asked first which task it is. */
  const session = () =>
    call("link", {
      task: task.id,
      agentSession: {
        harness: "codex",
        sessionId: "11111111-1111-4111-8111-111111111111",
        cwd: "/work",
        launch: "a-launch-token",
      },
    });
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
    joined,
    revoke: () => cloud.server.ctx.services.devices.revoke(joined.token.split(".")[0]!),
    wire,
    outward,
    project,
    task,
    ctx,
    call,
    session,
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
  it("wait out its restart, and each is made once in the order they came, also when its answer is lost", async () => {
    const { wire, outward, call, note, notes, task, project, ctx, restart, slowed, session } = await working();
    expect((await note("before")).isError).toBe(false);
    // Getting the first one ready takes longest: which task it is, for the terminal the board opened.
    const asked = slowed((method) => (method === "findTask" ? pause(500) : undefined));
    const made: Array<Promise<Answer>> = [];
    await restart(async () => {
      await until(() => expect(outward.epoch()).toBeNull());
      made.push(session());
      await pause(50);
      for (const text of ["one", "two"]) {
        made.push(note(text));
        await pause(50);
      }
      made.push(call("create_task", { projectId: project.id, title: "Made meanwhile", markdown: "## Do\n- [ ] It" }));
      made.push(call("get_task", { task: task.id }));
    });
    // The link itself is refused for its made-up terminal, once it had its turn.
    for (const answer of (await Promise.all(made)).slice(1)) expect(answer).toMatchObject({ isError: false });
    expect(asked.filter((name) => ["link", "add_note"].includes(name))).toEqual(["link", "add_note", "add_note"]);
    expect(notes()).toEqual(["before", "one", "two"]);
    const titles = ctx()
      .services.tasks.summaries({})
      .map((t) => t.title);
    expect(titles.filter((title) => title === "Made meanwhile")).toHaveLength(1);

    vi.restoreAllMocks();
    // The ask before it, for which board it is, is answered.
    const ask = outward.ask.bind(outward);
    let sent = 0;
    vi.spyOn(outward, "ask").mockImplementation((...args: Parameters<typeof ask>) => {
      if (args[1] === "callTool" && ++sent === 1) wire.state.deaf = true;
      return ask(...args);
    });
    const lost = note("once");
    await until(() => expect(notes().at(-1)).toBe("once"));
    wire.cut();
    wire.mend();
    expect(await lost).toMatchObject({ isError: true, text: expect.stringMatching(/^UNAVAILABLE: .* may have been/) });
    vi.restoreAllMocks();
    expect((await note("after")).isError).toBe(false);
    expect(notes()).toEqual(["before", "one", "two", "once", "after"]);
  });

  it("aren't made once the agent cancels them, hangs up or was told they waited too long", async () => {
    const { wire, call, task, note, notes, cut, slowed, session } = await working({ callMs: 4_000 });
    const stuck = gate();
    const asked = slowed((method) => (method === "findTask" ? stuck.opened : undefined));
    await cut();
    const hangUp = new AbortController();
    const left = note("hung up", hangUp.signal);
    left.catch(() => {});
    const cancelled = note("cancelled");
    const readied = session();
    // Two agents may use one id: cancelling the one's isn't taken for the other's.
    const [one, two] = ["one", "two"].map((text) =>
      call("add_note", { task: task.id, text }, undefined, undefined, 1_000),
    ) as [ReturnType<typeof call>, ReturnType<typeof call>];
    await pause(200);
    hangUp.abort();
    await cancelled.cancel();
    await one.cancel();
    // Answered at once, for whoever still reads it.
    expect(await cancelled).toMatchObject({ isError: true });
    wire.mend();
    // One that is cancelled while it is got ready holds up nobody.
    await until(() => expect(asked).toContain("findTask"));
    expect(asked).not.toContain("add_note");
    await readied.cancel();
    expect((await one).isError).toBe(false);
    expect((await two).isError).toBe(false);
    stuck.open();
    expect((await readied).isError).toBe(true);
    expect(asked).not.toContain("link");
    expect(new Set(notes())).toEqual(new Set(["one", "two"]));
    expect(notes()).toHaveLength(2);

    await cut();
    const refused = await note("too late");
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^UNAVAILABLE: .* can't be reached from .* since .*This call wasn't sent/);
    wire.mend();
    expect((await note("last")).isError).toBe(false);
    expect(notes().slice(2)).toEqual(["last"]);
  });

  it("are never sent to another Cortex, nor held for one this machine no longer goes to", async () => {
    const [here, there] = [await working(), await working()];
    // The task has the same number on both.
    const add = () => here.call("add_note", { task: "#1", text: "for the first" });
    const turnedAway = { isError: true, text: expect.stringMatching(/another board.*wasn't sent/) };
    const asked = here.slowed(() => undefined);
    await here.cut();
    const held = add();
    await pause(200);
    here.connection.write(await there.join());
    expect(await held).toMatchObject(turnedAway);
    await until(() => expect(here.outward.cortex()?.url).toBe(there.wire.url));
    await until(() => expect(here.outward.status().state).toBe("connected"));
    expect(asked).not.toContain("chooseBoard");
    expect(asked).not.toContain("add_note");

    // Moved back while one for the other is got ready.
    vi.restoreAllMocks();
    here.wire.mend();
    const readied = here.slowed(async (method) => {
      if (method !== "chooseBoard") return;
      here.connection.write(here.joined);
      await until(() => expect(here.outward.cortex()?.url).toBe(here.wire.url));
    });
    expect(await add()).toMatchObject(turnedAway);
    expect(readied).toContain("chooseBoard");
    expect(readied).not.toContain("add_note");
    expect([here.notes(), there.notes()]).toEqual([[], []]);
    vi.restoreAllMocks();

    // Taken off it, then turned down by it.
    await until(() => expect(here.outward.status().state).toBe("connected"));
    await here.cut();
    const left = here.note("left");
    await pause(200);
    here.connection.remove();
    expect(await left).toMatchObject({ isError: true });

    here.wire.mend();
    here.connection.write(here.joined);
    await until(() => expect(here.outward.status().state).toBe("connected"));
    await here.cut();
    const revoked = here.note("revoked");
    here.revoke();
    here.wire.mend();
    expect(await revoked).toMatchObject({ isError: true });
    // And the next isn't held at all.
    const startedAt = Date.now();
    expect(await here.note("next")).toMatchObject({ isError: true });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect([here.notes(), there.notes()]).toEqual([[], []]);
  });

  it("are refused in time when git or the board is slow, and nothing more is run or sent", async () => {
    let slow = "";
    let stopped = false;
    let looking = gate();
    let ran: string[] = [];
    const { wire, call, project, note, notes, slowed } = await working(
      { answerMs: 2_000, leastAskMs: 700 },
      async (args, _cwd, _env, signal) => {
        ran.push(args[0]!);
        if (args[0] === slow) {
          signal?.addEventListener("abort", () => (stopped = true));
          await looking.opened;
        }
        return { code: 1, stdout: "", stderr: "" };
      },
    );
    const late = { isError: true, text: expect.stringMatching(/^UNAVAILABLE: .*before it changed anything/) };
    // Its remote, then its checkout.
    for (slow of ["remote", "rev-parse"]) {
      [stopped, looking, ran] = [false, gate(), []];
      const asked = slowed(() => undefined);
      expect(
        await call("add_to_backlog", { workspacePath: tmpdir(), title: "Late" }),
        `while ${slow} is slow`,
      ).toMatchObject(late);
      expect(stopped, `${slow} was stopped`).toBe(true);
      expect(ran.at(-1)).toBe(slow);
      const before = ran.length;
      looking.open();
      await pause(200);
      expect(ran).toHaveLength(before);
      expect(asked).toEqual([]);
      vi.restoreAllMocks();
    }

    let wait = 1_600;
    const asked = slowed((method) => (method === "chooseBoard" ? pause(wait) : undefined));
    expect(await note("late")).toMatchObject(late);
    expect(asked).not.toContain("add_note");
    expect(notes()).toEqual([]);
    vi.restoreAllMocks();

    // Sent in time, and its answer lost: a task made from a ticket may take Cortex long, and the agent's own limit is
    // the same.
    wait = 500;
    slowed((method) => (method === "chooseBoard" ? pause(wait).then(() => void (wire.state.deaf = true)) : undefined));
    const startedAt = Date.now();
    const lost = await call("create_task", { projectId: project.id, title: "Slow", markdown: "## Do\n- [ ] It" });
    expect(lost).toMatchObject({ isError: true, text: expect.stringMatching(/may have been made/) });
    // The limit of 2 seconds, and what a busy computer adds.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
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
