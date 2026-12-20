import type { TaskDetail, TicketSystem } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { TEST_JIRA } from "../test/fixtures.ts";
import { signInBrowser } from "../test/signIn.ts";
import type { AgentJob } from "./agents/headlessAgent.ts";

// A ticket pasted in the web goes to Cortex, which sends its import to one of the user's machines: the machine's agent
// reads it through the machine's own MCP servers and Cortex fills in the task from the answer
// (docs/features/issue-import.md#on-a-machine). With no machine to send it to, it waits and says why.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const JIRA: TicketSystem = { ...TEST_JIRA, importTools: ["mcp__jira__get_jira_issue"] };

const SIGNED_IN = {
  runnerHost: {
    logins: {
      find: (command: string) => `/usr/bin/${command}`,
      run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
    },
  },
};

/** What Claude Code prints for a run that answered `structured`. */
const cliResult = (structured: unknown) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    total_cost_usd: 0.02,
    structured_output: structured,
    modelUsage: { "claude-haiku-5-5": { inputTokens: 1_500, outputTokens: 300 } },
  });

async function setup() {
  const jobs: AgentJob[] = [];
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    autoSetUp: false,
    runner: {
      ...SIGNED_IN,
      runAgent: (job) => {
        jobs.push(job);
        return Promise.resolve(
          cliResult({
            found: true,
            title: "Fix the login redirect",
            description: "Signing in sends you to a blank page.",
            labels: ["Bug"],
            isEpic: false,
          }),
        );
      },
    },
  });
  stops.push(pair.stop);
  const { board } = pair;
  board.services.settings.update({
    ticketSystems: [JIRA],
    providers: [{ id: "claude-code", enabled: true, cliPath: null }],
  });
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  const owner = await signInBrowser(board);
  const paste = async (sourceUrl: string): Promise<TaskDetail> => {
    const res = await owner.request("/api/tasks", { method: "POST", json: { projectId: project.id, sourceUrl } });
    expect(res.status).toBe(201);
    return (await res.json()) as TaskDetail;
  };
  return { ...pair, jobs, project, paste };
}

describe("a ticket import on a machine", () => {
  it("creates the task from the machine's answer, read through its own MCP servers", async () => {
    const { board, jobs, paste } = await setup();
    const pasted = await paste("https://jira.example.com/browse/PROJ-7");
    expect(pasted).toMatchObject({ title: "PROJ-7", import: { status: "pending" } });

    await vi.waitFor(() => expect(board.services.tasks.detail(pasted.id).import?.status).toBe("done"));
    expect(board.services.tasks.detail(pasted.id)).toMatchObject({
      title: "Fix the login redirect",
      description: "Signing in sends you to a blank page.",
      labels: ["bug"],
    });
    // The machine's own CLI, held to the system's tool and denied its server's writes, in a settings file of its own.
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.prompt).toContain("Turn the Jira ticket PROJ-7 into a task.");
    const args = jobs[0]!.args;
    expect(args).toEqual(expect.arrayContaining(["--permission-mode", "dontAsk", "--settings"]));
    expect(args).not.toContain("--strict-mcp-config");
    // What it used is the task's.
    const rows = board.services.usage.taskUsage(pasted.id)?.rows ?? [];
    expect(rows).toEqual([expect.objectContaining({ kind: "run", purpose: "import", costUsd: 0.02 })]);
  });

  it("waits with the reason while no machine can read it, and runs once one connects", async () => {
    const { board, jobs, paste, link } = await setup();
    await link(false);
    const pasted = await paste("PROJ-8");
    await vi.waitFor(() =>
      expect(board.services.tasks.detail(pasted.id).import).toMatchObject({
        status: "pending",
        waiting: expect.stringContaining("engine is offline"),
      }),
    );
    expect(jobs).toEqual([]);

    await link(true);
    await vi.waitFor(() => expect(board.services.tasks.detail(pasted.id).import?.status).toBe("done"));
    expect(board.services.tasks.detail(pasted.id).title).toBe("Fix the login redirect");
    expect(jobs).toHaveLength(1);
  });
});
