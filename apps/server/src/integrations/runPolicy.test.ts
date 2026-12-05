import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hookVerdict, judge, refusalsLine, resolvePath, runPolicy, type ToolRequest } from "./runPolicy.ts";

describe("the run permission policy", () => {
  let base = "";
  let repo = "";
  let shots = "";
  let outside = "";

  beforeAll(() => {
    base = resolvePath(mkdtempSync(join(tmpdir(), "run-policy-")));
    repo = join(base, "repo");
    shots = join(base, "shots");
    outside = join(base, "outside");
    for (const dir of [repo, shots, outside, join(repo, "src")]) mkdirSync(dir);
    writeFileSync(join(outside, "secret.txt"), "x");
    symlinkSync(outside, join(repo, "link-out"));
    // A sibling whose name starts like the checkout's isn't inside it.
    mkdirSync(join(base, "repo-evil"));
  });

  afterAll(() => rmSync(base, { recursive: true, force: true }));

  const RUN = "mcp_aboard-run_";
  const req = (tool: string, kind: string | null, ...paths: string[]): ToolRequest => ({
    tool,
    kind,
    paths: paths.map(resolvePath),
  });

  it("judges each kind of request for each kind of run", () => {
    const readOnly = runPolicy({ access: "read-only", cwd: repo, readDirs: [shots], tools: [`${RUN}*`] });
    const none = runPolicy({ access: "none", cwd: repo, readDirs: [shots], tools: [`${RUN}submit_result`] });
    const table: Array<[string, ToolRequest, boolean, boolean]> = [
      // [what, request, read-only allows, no-tools allows]
      ["a read in the checkout", req("read_file", "read", join(repo, "src", "a.ts")), true, false],
      ["a read of the checkout itself", req("read_file", "read", repo), true, false],
      ["a read in a readDir", req("read_file", "read", join(shots, "a.png")), true, false],
      ["a read outside", req("read_file", "read", join(outside, "secret.txt")), false, false],
      ["a read through ..", req("read_file", "read", join(repo, "..", "outside", "secret.txt")), false, false],
      ["a read through a link out", req("read_file", "read", join(repo, "link-out", "secret.txt")), false, false],
      [
        "a read of a sibling with the same prefix",
        req("read_file", "read", join(base, "repo-evil", "x")),
        false,
        false,
      ],
      [
        "a read naming two files, one outside",
        req("read_file", "read", join(repo, "a"), join(outside, "b")),
        false,
        false,
      ],
      ["a read naming no file", req("read_file", "read"), false, false],
      ["a write in the checkout", req("write_file", "edit", join(repo, "a.txt")), false, false],
      ["a delete", req("rm", "delete", join(repo, "a.txt")), false, false],
      ["a move", req("mv", "move", join(repo, "a.txt")), false, false],
      ["a command", req("run_command", "execute"), false, false],
      ["a web search", req("search_web", "search"), false, false],
      ["a fetch", req("read_url", "fetch"), false, false],
      ["an unknown kind", req("mystery", "switch_mode"), false, false],
      ["no kind at all", req("mystery", null), false, false],
      ["a run tool", req(`${RUN}pr_diff`, "other"), true, false],
      ["the result tool", req(`${RUN}submit_result`, "other"), true, true],
      ["another server's tool", req("mcp_github_create_issue", "other"), false, false],
      ["a run tool's name on a command", req(`${RUN}git_diff`, "execute"), false, false],
      ["a run tool's name on a write", req(`${RUN}submit_result`, "edit", join(repo, "a")), false, false],
      ["a run tool's name on a read outside", req(`${RUN}x`, "read", join(outside, "secret.txt")), false, false],
      ["a call with no name", req("an unnamed tool", "other"), false, false],
    ];
    for (const [what, request, readOnlyAllows, noneAllows] of table) {
      expect(judge(readOnly, request).allow, `read-only: ${what}`).toBe(readOnlyAllows);
      expect(judge(none, request).allow, `no tools: ${what}`).toBe(noneAllows);
    }
  });

  it("says why it refused", () => {
    const policy = runPolicy({ access: "read-only", cwd: repo, readDirs: [], tools: [] });
    expect(judge(policy, req("run_command", "execute")).reason).toBe("this run runs no commands");
    expect(judge(policy, req("read_file", "read", join(outside, "s"))).reason).toContain("outside the folders");
  });

  it("answers the hook ahead of the call: own tools and reads inside go on, the rest is refused", () => {
    const policy = runPolicy({ access: "read-only", cwd: repo, readDirs: [shots], tools: [`${RUN}*`] });
    const verdict = (name: string, args: Record<string, unknown> = {}) =>
      hookVerdict(policy, { read_file: "Path" }, { name, args });
    expect(verdict(`${RUN}git_diff`)).toBeNull();
    expect(verdict("read_file", { Path: join(repo, "src", "a.ts") })).toBeNull();
    expect(verdict("read_file", { Path: join(shots, "s.png") })).toBeNull();
    expect(verdict("read_file", { Path: join(repo, "link-out", "secret.txt") })).toBe(
      `${join(repo, "link-out", "secret.txt")} is outside the folders this run may read`,
    );
    expect(verdict("read_file", { Path: join(base, "repo-evil", "x") })).toMatch(/is outside the folders/);
    expect(verdict("read_file", { Path: "src/a.ts" })).toBe("give the file's absolute path");
    expect(verdict("read_file")).toBe("give the file's absolute path");
    expect(verdict("search_web")).toBe("search_web is turned off in this run");
    expect(verdict("")).toBe("this tool is turned off in this run");
    const none = runPolicy({ access: "none", cwd: repo, readDirs: [], tools: [`${RUN}submit_result`] });
    expect(hookVerdict(none, { read_file: "Path" }, { name: "read_file", args: { Path: join(repo, "a") } })).toBe(
      "this run reads no files",
    );
    expect(hookVerdict(none, {}, { name: `${RUN}git_diff`, args: {} })).toBe(
      `${RUN}git_diff is turned off in this run`,
    );
  });

  it("names the refusals of a run by tool", () => {
    expect(refusalsLine("Antigravity", new Map())).toBeNull();
    expect(
      refusalsLine(
        "Antigravity",
        new Map([
          ["run_command", 2],
          ["read_file", 1],
        ]),
      ),
    ).toBe("Antigravity was refused 3 tool calls its run doesn't allow: run_command ×2, read_file.");
  });
});
