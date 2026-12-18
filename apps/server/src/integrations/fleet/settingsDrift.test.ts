import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_JIRA } from "../../test/fixtures.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { signInBrowser } from "../../test/signIn.ts";

const quiet = { info() {}, warn() {} };
const enabled = [{ id: "claude-code" as const, enabled: true, cliPath: null }];
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

async function until(check: () => boolean) {
  for (let i = 0; i < 1000; i++) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error("timed out");
}

describe("a machine's settings after its CLI path changes", () => {
  it("are sent again when an answer was lost and the path set back, so the machine runs the path the board shows", async () => {
    const pair = await createBoardAndRunner({
      runner: {
        log: quiet,
        providerProbes: {
          resolve: (cmd: string) => (cmd.endsWith("claude") ? "/opt/claude" : null),
          version: async () => "1.0.0",
          readFile: () => null,
          claudeMcp: async () => "",
        },
      },
    });
    stops.push(pair.stop);
    const { board, runner, net, machine } = pair;
    const s = board.services;
    s.settings.update({ providers: enabled });
    const set = (path: string) => s.fleet.setCliPath(machine.id, "claude-code", path);
    set("/old/claude");
    await pair.sync();
    set("/new/claude");
    net.loseAnswers = 1;
    await board.integrations.remoteWork.syncSettings(machine.id).catch(() => {});
    set("/old/claude");
    await pair.link(true);
    await pair.sync();
    await pair.sync();
    expect(runner.services.settings.get().providers.find((p) => p.id === "claude-code")?.cliPath).toBe("/old/claude");
  });

  it("are refused out loud when the machine doesn't take them", async () => {
    const pair = await createBoardAndRunner({ runner: { log: quiet } });
    stops.push(pair.stop);
    const { board, machine } = pair;
    board.services.settings.update({ providers: enabled });
    const request = board.integrations.fleet.request.bind(board.integrations.fleet);
    board.integrations.fleet.request = async (id, path, ...rest) =>
      path.endsWith("/settings") ? new Response("error", { status: 500 }) : request(id, path, ...rest);
    const rejected = await board.integrations.machineProviders.setCliPath(machine.id, "claude-code", "/third/claude");
    expect(rejected.state).toBe("unanswered");
  });

  it("never shows what the old CLI said as the new one's while the machine refuses the new path", async () => {
    const pair = await createBoardAndRunner({
      runner: {
        log: quiet,
        providerProbes: {
          resolve: (cmd: string) => (cmd.endsWith("claude") ? cmd : null),
          version: async () => "1.0.0",
          readFile: () => null,
          claudeMcp: async () => "",
        },
      },
    });
    stops.push(pair.stop);
    const { board, machine } = pair;
    const providers = board.integrations.machineProviders;
    board.services.settings.update({ providers: enabled });
    await providers.setCliPath(machine.id, "claude-code", "/new/claude");
    const request = board.integrations.fleet.request.bind(board.integrations.fleet);
    let refusing = true;
    board.integrations.fleet.request = async (id, path, ...rest) =>
      refusing && path.endsWith("/settings") ? new Response("error", { status: 500 }) : request(id, path, ...rest);
    expect((await providers.setCliPath(machine.id, "claude-code", "/third/claude")).state).toBe("unanswered");
    const scanned = (entry: Awaited<ReturnType<typeof providers.read>>["machines"][number]) =>
      entry.report.providers?.ok
        ? entry.report.providers.value.providers.find((p) => p.id === "claude-code")?.cli?.path
        : undefined;
    // Asked again: the machine still runs the old path, which isn't shown as the new one's.
    const [refused] = (await providers.read({ machineId: machine.id, parts: ["providers"], refresh: true })).machines;
    expect(refused!.state === "live" && scanned(refused!) === "/new/claude").toBe(false);
    // Once it takes the settings, what is shown is the new CLI's.
    refusing = false;
    const [repaired] = (await providers.read({ machineId: machine.id, parts: ["providers"] })).machines;
    expect(repaired!.state).toBe("live");
    expect(scanned(repaired!)).toBe("/third/claude");
  });

  it("never shows another path's report after a change it can't be sure took and a refused change back", async () => {
    const pair = await createBoardAndRunner({
      runner: {
        log: quiet,
        providerProbes: {
          resolve: (cmd: string) => (cmd.endsWith("claude") ? cmd : null),
          version: async () => "1.0.0",
          readFile: () => null,
          claudeMcp: async () => "",
        },
      },
    });
    stops.push(pair.stop);
    const { board, machine, net } = pair;
    const providers = board.integrations.machineProviders;
    board.services.settings.update({ providers: enabled });
    await providers.setCliPath(machine.id, "claude-code", "/new/claude");
    // The next path reaches the machine, but its answer is lost: the board can't know it took it.
    net.loseAnswers = 1;
    await providers.setCliPath(machine.id, "claude-code", "/third/claude");
    // The connection dropped with the answer, and comes back by itself.
    await vi.waitFor(() => pair.sync());
    // Set back, which the machine refuses: it still runs the third.
    const request = board.integrations.fleet.request.bind(board.integrations.fleet);
    let refusing = true;
    board.integrations.fleet.request = async (id, path, ...rest) =>
      refusing && path.endsWith("/settings") ? new Response("error", { status: 500 }) : request(id, path, ...rest);
    expect((await providers.setCliPath(machine.id, "claude-code", "/new/claude")).state).toBe("unanswered");
    const scanned = (entry: Awaited<ReturnType<typeof providers.read>>["machines"][number]) =>
      entry.report.providers?.ok
        ? entry.report.providers.value.providers.find((p) => p.id === "claude-code")?.cli?.path
        : undefined;
    const [refused] = (await providers.read({ machineId: machine.id, parts: ["providers"], refresh: true })).machines;
    expect(refused!.state === "live" && scanned(refused!) === "/third/claude").toBe(false);
    const asked = await providers.askSettings({ machineId: machine.id, question: "Which model?" } as never);
    expect(asked.ok).toBe(false);
    // Once it takes them, the path set is what is shown.
    refusing = false;
    const [repaired] = (await providers.read({ machineId: machine.id, parts: ["providers"] })).machines;
    expect(repaired!.state).toBe("live");
    expect(scanned(repaired!)).toBe("/new/claude");
  });

  it("read models, limits, MCP servers and a ticket's tools from the new CLI at once", async () => {
    const lists: string[] = [];
    let userCalls = 0;
    const resolve = (cmd: string) => (cmd.endsWith("claude") && cmd.startsWith("/") ? cmd : null);
    const version = async () => "1.0";
    const pair = await createBoardAndRunner({
      runner: {
        log: quiet,
        listUserMcpServers: async () => [++userCalls === 1 ? "old" : "new"],
        runnerHost: {
          logins: {
            find: (name: string) => `/usr/bin/${name}`,
            run: async () => ({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
          },
        },
        agentModelProbes: {
          resolve,
          version,
          claudeInit: async (exe: string) =>
            JSON.stringify({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: "models",
                response: { models: [{ value: exe.includes("new") ? "new" : "old" }] },
              },
            }),
        },
        providerProbes: { resolve, version, claudeMcp: async () => "", readFile: () => null },
        detachedSessions: {
          platform: "linux",
          run: async () => ({ code: 0, stdout: "tmux\t/usr/bin/tmux\n", stderr: "" }),
        },
        providerLimitProbes: {
          resolve,
          claudeUsage: async (exe: string) => {
            throw new Error(`usage: ${exe}`);
          },
        },
        listMcpServers: async (cli: string | null) => {
          lists.push(cli ?? "");
          return cli?.includes("new") ? ["jira"] : ["github"];
        },
        runAgent: async () =>
          JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            total_cost_usd: 0.02,
            structured_output: { found: true, title: "Ticket", description: "Ticket", labels: [], isEpic: false },
            modelUsage: {},
          }),
      },
    });
    stops.push(pair.stop);
    const { board, machine } = pair;
    const s = board.services;
    const providers = board.integrations.machineProviders;
    s.settings.update({
      providers: enabled,
      ticketSystems: [{ ...TEST_JIRA, importMachine: machine.id, importTools: ["mcp__jira__get_jira_issue"] }],
    });
    const remote = "github.com/acme/app";
    const project = s.projects.create({ title: "App", repository: remote });
    await pair.setUpFor({ id: project.id, title: "App", remote, remoteUrl: `https://${remote}` });
    await board.integrations.fleet.check(machine.id);
    const owner = await signInBrowser(board);
    const paste = async (n: number) => {
      const res = await owner.request("/api/tasks", {
        method: "POST",
        json: { projectId: project.id, sourceUrl: `https://jira.example.com/browse/PROJ-${n}` },
      });
      const task = (await res.json()) as { id: string };
      expect(res.status).toBe(201);
      await until(() => !["pending", "running"].includes(s.tasks.detail(task.id).import?.status ?? ""));
      return s.tasks.detail(task.id).import;
    };
    const set = (path: string) => providers.setCliPath(machine.id, "claude-code", path);
    const read = async () => {
      const report = (await providers.read({ parts: ["models", "limits"] })).machines[0]!.report;
      const models = report.models?.ok ? report.models.value.harnesses[0]?.models[0]?.value : undefined;
      const limits = report.limits?.ok ? report.limits.value.providers[0]?.message : undefined;
      return [models, limits];
    };
    await set("/old/claude");
    await read();
    await paste(1);
    await set("/new/claude");
    expect(await read()).toEqual(["new", "usage: /new/claude"]);
    expect((await paste(2))?.status).toBe("done");
    expect(lists).toEqual(["/old/claude", "/new/claude"]);
    const mcp = async () => {
      const answer = await board.integrations.remoteWork.providerReport(machine.id, {
        parts: ["userMcp"],
        refresh: true,
      });
      const part = answer.kind === "answered" ? answer.report.userMcp : undefined;
      return part?.ok ? part.value["claude-code"] : undefined;
    };
    await mcp();
    expect(await mcp()).toEqual(["new"]);
  });

  it("keep a Rescan's answer over a read that started before it and answered after", async () => {
    let version = "1.0.0";
    const pair = await createBoardAndRunner({
      runner: {
        log: quiet,
        providerProbes: {
          resolve: (cmd: string) => (cmd.endsWith("claude") ? "/opt/claude" : null),
          version: async () => version,
          readFile: () => null,
          claudeMcp: async () => "",
        },
      },
    });
    stops.push(pair.stop);
    const { board, net, machine } = pair;
    board.services.settings.update({ providers: enabled });
    let release = () => {};
    const old = { promise: new Promise<void>((resolve) => (release = resolve)) };
    let blocked = false;
    net.answering = async (path) => {
      if (path.endsWith("/providers") && !blocked) {
        blocked = true;
        await old.promise;
      }
    };
    const read = async (refresh: boolean) => {
      const report = (
        await board.integrations.machineProviders.read({ machineId: machine.id, parts: ["providers"], refresh })
      ).machines[0]!.report;
      return report.providers?.ok
        ? report.providers.value.providers.find((p) => p.id === "claude-code")?.cli?.version
        : undefined;
    };
    const late = read(false);
    await until(() => blocked);
    version = "2.0.0";
    const latest = await read(true);
    release();
    await late;
    expect(latest).toBe("2.0.0");
    expect(await read(false)).toBe("2.0.0");
  });
});
