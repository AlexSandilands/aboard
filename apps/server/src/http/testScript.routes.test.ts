import { customEnvName, type TestScriptResult } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type ScriptRequest, type ScriptResult } from "../integrations/scriptRunner.ts";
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
  it("runs an action once in the project's folder, with its inputs and the task asked for, and a check without the task", async () => {
    const s = await setup(async () => ran({ exitCode: 3, stdout: "out\n", stderr: "err\n" }));
    const plan = { phases: [{ title: "P", steps: [{ title: "S" }] }] };
    const task = s.h.services.tasks.create({ projectId: s.project.id, title: "Do it", plan });
    const res = await s.post(s.body({ name: "Ping", inputs: { depth: "2" }, taskId: task.id }));
    expect(res.status).toBe(200);
    const result = (await res.json()) as TestScriptResult;
    expect(result).toMatchObject({ error: null, exitCode: 3, stdout: "out\n", stderr: "err\n", items: null });
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]).toMatchObject({
      language: "node",
      cwd: s.folder,
      timeoutMs: 30_000,
      context: {
        automation: "Ping",
        project: { name: "Alpha", path: s.folder, repoUrl: "https://github.com/acme/alpha" },
        inputs: { depth: "2" },
        task: { id: task.id, title: "Do it" },
      },
      env: { [customEnvName("PROJECT_NAME")]: "Alpha", [customEnvName("INPUT_DEPTH")]: "2" },
    });
    await s.post(s.body({ taskId: task.id, role: "check" }));
    expect(s.runs[1]!.context).toMatchObject({ inputs: {}, task: null });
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
});
