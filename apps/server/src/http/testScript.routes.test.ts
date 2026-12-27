import { customEnvName, type TestScriptResult } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { InterpreterMissingError, type ScriptRequest, type ScriptResult } from "../integrations/scriptRunner.ts";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { asOwner, signInBrowser } from "../test/signIn.ts";

const URL = "/api/sail/custom/test-script";

const ran = (patch: Partial<ScriptResult> = {}): ScriptResult => ({
  exitCode: 0,
  output: "",
  timedOut: false,
  stdout: "",
  stdoutTruncated: false,
  stderr: "",
  ...patch,
});

const COPIED = {
  title: "Alpha",
  remote: "github.com/acme/alpha",
  remoteUrl: "https://github.com/acme/alpha",
};

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/**
 * A Cortex and the machine the project runs on: Cortex decides the test and sends the script there (ADR 0044), where
 * `script` stands in for running it. The owner asks from the board's page, signed in.
 */
async function setup(script: (request: ScriptRequest) => Promise<ScriptResult> = async () => ran()) {
  const runs: ScriptRequest[] = [];
  const pair = await createBoardAndRunner({
    runner: {
      runScript: async (request) => {
        runs.push(request);
        return script(request);
      },
    },
  });
  stops.push(pair.stop);
  const { board, runner, machine } = pair;
  const project = board.services.projects.create({
    title: "Alpha",
    repository: "github.com/acme/alpha",
  });
  await pair.setUpFor({ id: project.id, ...COPIED });
  await board.integrations.fleet.check(machine.id);
  asOwner(() => board.services.projects.update(project.id, { runOn: machine.id }));
  /** The project's folder on the machine, where the script runs. */
  const folder = runner.services.workingCopies.checkoutOf({
    id: project.id,
    ...COPIED,
  })!;
  const browser = await signInBrowser(board);
  /** From the board's page unless `origin: null`, as a program would send it. */
  const post = (json: unknown, { origin }: { origin?: null } = {}) =>
    browser.request(URL, {
      method: "POST",
      json,
      ...(origin === null ? { origin: null } : {}),
    });
  const body = (extra: Record<string, unknown> = {}) => ({
    projectId: project.id,
    role: "action",
    script: { language: "node", body: "console.log(1)", timeoutSeconds: 30 },
    ...extra,
  });
  return { h: board, runs, project, folder, machine, post, body };
}

describe("POST /api/sail/custom/test-script", () => {
  it("runs the script once in the project's folder and reports what it did", async () => {
    const s = await setup(async () => ran({ exitCode: 3, stdout: "out\n", stderr: "err\n" }));
    const res = await s.post(s.body({ name: "Ping", inputs: { depth: "2" } }));
    expect(res.status).toBe(200);
    const result = (await res.json()) as TestScriptResult;
    expect(result).toMatchObject({
      error: null,
      exitCode: 3,
      timedOut: false,
      stdout: "out\n",
      stderr: "err\n",
    });
    expect(result.items).toBeNull();
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]).toMatchObject({
      language: "node",
      cwd: s.folder,
      timeoutMs: 30_000,
      context: {
        automation: "Ping",
        project: { name: "Alpha", path: s.folder },
        inputs: { depth: "2" },
      },
    });
    expect(s.runs[0]!.env[customEnvName("PROJECT_NAME")]).toBe("Alpha");
  });

  it("gives the script its inputs as environment variables, and the repository URL", async () => {
    const s = await setup();
    await s.post(s.body({ inputs: { depth: "2" } }));
    expect(s.runs[0]!.context).toMatchObject({ project: { repoUrl: "https://github.com/acme/alpha" } });
    expect(s.runs[0]!.env).toMatchObject({ [customEnvName("INPUT_DEPTH")]: "2" });
  });

  it("gives an action a task's values when asked, and a check none", async () => {
    const s = await setup();
    const task = s.h.services.tasks.create({
      projectId: s.project.id,
      title: "Do it",
      plan: { phases: [{ title: "P", steps: [{ title: "S" }] }] },
    });
    await s.post(s.body({ taskId: task.id }));
    await s.post(s.body({ taskId: task.id, role: "check" }));
    expect(s.runs[0]!.context).toMatchObject({
      task: { id: task.id, title: "Do it" },
    });
    expect(s.runs[1]!.context).toMatchObject({ task: null });
  });

  it("reads a check's output as items and fills the prompt the first one would start", async () => {
    const stdout = [
      JSON.stringify({ key: "pr-1", title: "Fix <it>" }),
      "",
      JSON.stringify({ key: "pr-2", title: "Other" }),
    ].join("\n");
    const s = await setup(async () => ran({ stdout }));
    const res = await s.post(
      s.body({
        role: "check",
        name: "Triage",
        prompt: "Look at {{item.title}} ({{item.key}})",
      }),
    );
    const result = (await res.json()) as TestScriptResult;
    expect(result.items).toMatchObject({
      items: [{ key: "pr-1" }, { key: "pr-2" }],
      dropped: 0,
    });
    const { prompt } = result.items as { prompt: string | null };
    expect(prompt).toContain("Look at Fix <it> (pr-1)");
    expect(prompt).toContain("<item>");
    expect(prompt).not.toContain("Other");
  });

  it("shows the skill as the first item's agent would get it: its text when locked down, its name otherwise", async () => {
    const s = await setup(async () => ran({ stdout: JSON.stringify({ key: "pr-1" }) }));
    s.h.services.skills.add({ name: "triage", body: "---\nname: triage\n---\nSort by severity." });
    const promptOf = async (untrustedItems: boolean) => {
      const res = await s.post(s.body({ role: "check", prompt: "Look", skill: "triage", untrustedItems }));
      return ((await res.json()) as { items: { prompt: string } }).items.prompt;
    };
    expect(await promptOf(true)).toContain("<skill>\nSort by severity.\n</skill>");
    expect(await promptOf(false)).toContain("Use the triage skill.");
  });

  it("says why a check's output isn't items, and shows no prompt", async () => {
    const s = await setup(async () => ran({ stdout: "hello\n" }));
    const result = (await (await s.post(s.body({ role: "check", prompt: "x" }))).json()) as TestScriptResult;
    expect(result.items).toEqual({
      problem: expect.stringContaining("Line 1 isn't JSON"),
    });
  });

  it("reads no items from a check that failed or timed out", async () => {
    const failing = await setup(async () => ran({ exitCode: 1, stdout: '{"key":"a"}' }));
    const failed = (await (await failing.post(failing.body({ role: "check" }))).json()) as TestScriptResult;
    expect(failed).toMatchObject({ exitCode: 1, items: null });
    const s = await setup(async () => ran({ exitCode: null, timedOut: true }));
    const timedOut = (await (await s.post(s.body({ role: "check" }))).json()) as TestScriptResult;
    expect(timedOut).toMatchObject({
      exitCode: null,
      timedOut: true,
      items: null,
    });
  });

  it("answers, rather than fails, when the interpreter is missing", async () => {
    const s = await setup(async () => {
      throw new InterpreterMissingError("pwsh");
    });
    const res = await s.post(
      s.body({
        script: { language: "powershell", body: "1", timeoutSeconds: 5 },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      error: "The script couldn't run: pwsh not found on PATH",
      exitCode: null,
    });
  });

  it("cuts long stdout and keeps the end of a long stderr, saying so", async () => {
    const stderr = `start${"e".repeat(60_000)}end`;
    const s = await setup(async () => ran({ stdout: "x".repeat(60_000), stderr }));
    const result = (await (await s.post(s.body())).json()) as TestScriptResult;
    expect(result.stdout).toHaveLength(50_000);
    expect(result.stderr).toHaveLength(50_000);
    expect(result.stderr.endsWith("end")).toBe(true);
    expect(result.truncated).toBe(true);
    // An action has no items to show.
    expect(result.items).toBeNull();
  });

  it("runs from the board's page only, and runs nothing otherwise", async () => {
    const s = await setup();
    // The owner's browser always sends one: without it Cortex's guard refuses the write.
    expect((await s.post(s.body(), { origin: null })).status).toBe(403);
    // Nor may an agent's credential, whatever it sends: it changes what Sail runs, which is the owner's alone.
    expect((await s.h.request(URL, { method: "POST", json: s.body() })).status).toBe(403);
    const fromPage = { origin: "http://127.0.0.1:4317" };
    expect(
      (
        await s.h.request(URL, {
          method: "POST",
          json: s.body(),
          headers: fromPage,
        })
      ).status,
    ).toBe(403);
    expect(s.runs).toHaveLength(0);
  });

  it("refuses an empty script, an unknown project or task and a project with no repository, running nothing", async () => {
    const s = await setup();
    expect((await s.post(s.body({ script: { language: "sh", body: "  ", timeoutSeconds: 5 } }))).status).toBe(400);
    expect((await s.post(s.body({ projectId: "nope" }))).status).toBe(404);
    expect((await s.post(s.body({ taskId: "nope" }))).status).toBe(404);
    const bare = s.h.services.projects.create({ title: "Bare" });
    const homeless = await s.post(s.body({ projectId: bare.id }));
    expect(homeless.status).toBe(409);
    expect(await homeless.json()).toMatchObject({
      error: {
        message: "Bare has no repository, so no machine can run the test",
      },
    });
    expect(s.runs).toHaveLength(0);
  });

  it("runs one test at a time", async () => {
    // Each run waits for the test to let it end; `started` settles once the machine has it.
    let release = () => {};
    let onStart = () => {};
    let started = new Promise<void>((resolve) => (onStart = resolve));
    const s = await setup(
      () =>
        new Promise<ScriptResult>((resolve) => {
          release = () => resolve(ran());
          onStart();
        }),
    );
    const first = s.post(s.body());
    await started;
    expect((await s.post(s.body())).status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    expect(s.runs).toHaveLength(1);
    // Free again afterwards.
    started = new Promise<void>((resolve) => (onStart = resolve));
    const again = s.post(s.body());
    await started;
    release();
    expect((await again).status).toBe(200);
  });

  it("lists a check's items without a prompt when none was written, and says when it printed none", async () => {
    const printed = await setup(async () => ran({ stdout: JSON.stringify({ key: "a" }) }));
    const withItems = (await (await printed.post(printed.body({ role: "check" }))).json()) as TestScriptResult;
    expect(withItems.items).toEqual({
      items: [{ key: "a" }],
      dropped: 0,
      prompt: null,
    });
    const quiet = await setup();
    const none = (await (await quiet.post(quiet.body({ role: "check", prompt: "x" }))).json()) as TestScriptResult;
    expect(none.items).toEqual({ items: [], dropped: 0, prompt: null });
  });

  it("refuses to read the items of a check that printed more than the board keeps", async () => {
    const s = await setup(async () => ran({ stdout: JSON.stringify({ key: "a" }), stdoutTruncated: true }));
    const result = (await (await s.post(s.body({ role: "check", prompt: "x" }))).json()) as TestScriptResult;
    expect(result.items).toEqual({
      problem: "It printed more than the board reads",
    });
    expect(result.truncated).toBe(true);
  });

  it("answers with the error when the runner throws, and is free for the next test", async () => {
    let calls = 0;
    const s = await setup(async () => {
      calls += 1;
      if (calls === 1) throw new Error("spawn exploded");
      return ran();
    });
    const failed = (await (await s.post(s.body())).json()) as TestScriptResult;
    expect(failed).toMatchObject({ error: "spawn exploded", exitCode: null });
    expect((await s.post(s.body())).status).toBe(200);
  });
});
