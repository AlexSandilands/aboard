import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, type StartSessionResult } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { boardMcpUrl, boardUrlOf } from "../config.ts";
import type { LaunchSpec } from "../integrations/terminal.ts";
import { boardsServer, stopServers } from "../test/boards.ts";

// What a board starts stays on that board (docs/features/boards.md): its own runs get its address, and an agent that
// uses the server's one connection is told which board it is about.

const dirs: string[] = [];
afterEach(async () => {
  await stopServers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A server whose terminals are kept in `spawned`, and a way to start a session on a board's only task. */
async function withTerminals(platform: NodeJS.Platform) {
  const root = mkdtempSync(join(tmpdir(), "starts-"));
  dirs.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "", { mode: 0o755 });
  const spawned: LaunchSpec[] = [];
  const s = await boardsServer(
    {},
    {
      terminalHost: () => ({
        platform,
        env: { PATH: bin, PATHEXT: ".EXE", LOCALAPPDATA: "C:\\Local" },
        readFile: () => null,
        which: (name) => (["wt.exe", "gnome-terminal"].includes(name) ? `/bin/${name}` : null),
      }),
      spawnTerminal: (spec) => {
        spawned.push(spec);
        return Promise.resolve();
      },
    },
  );
  const start = async (boardId: string, prompt: string) => {
    const { services } = s.host.readable().find((b) => b.id === boardId)!.ctx;
    const project = services.projects.create({ title: "Alpha", workspaceRoot: root });
    const task = services.tasks.create({ projectId: project.id, title: "Work" });
    return s.json<StartSessionResult>(`/b/${boardId}/api/tasks/${task.id}/sessions`, {
      method: "POST",
      json: { harness: "claude-code", mode: "work", prompt, model: null, workspace: { mode: "current" } },
    });
  };
  return { s, start, spawned };
}

describe("what a board starts", { timeout: 60_000 }, () => {
  it("gives each board's runs that board's own address", async () => {
    const s = await boardsServer();
    const personal = await s.add("Personal");
    for (const { id, ctx } of s.host.readable()) {
      expect(new URL(boardMcpUrl(ctx.config)).pathname).toBe(`/b/${id}/mcp`);
    }
    const second = s.host.readable().find((b) => b.id === personal.id)!;
    expect(new URL(boardUrlOf(second.ctx.config)).pathname).toBe(`/b/${personal.id}`);
  });

  it("tells a terminal session its board only once there are several", async () => {
    const { s, start } = await withTerminals("linux");
    const [main] = await s.list();
    expect((await start(main!.id, "Work on it")).command).not.toContain("pass board:");
    const personal = await s.add("Personal");
    const { command } = await start(personal.id, "Work on it");
    expect(command).toContain(`This is about the board "Personal"`);
    expect(command).toContain(`pass board: "${personal.id}" on every ${BRAND.id} MCP call`);
  });

  it("says it in the short prompt too, with a name any command line takes", async () => {
    const { s, start } = await withTerminals("win32");
    const odd = await s.add('Work "100%"');
    const { shortPrompt } = await start(odd.id, "Get to 100%");
    expect(shortPrompt).toContain("This is about the board 'Work '100''");
    expect(shortPrompt).toContain(`pass board: '${odd.id}'`);
    expect(shortPrompt).not.toMatch(/["%]/);
  });
});
