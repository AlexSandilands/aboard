import { describe, expect, it } from "vitest";
import { GithubApiError } from "./githubApi.ts";
import { createGithubReads } from "./githubReads.ts";

const ref = { host: "github.com", repo: "acme/widgets", number: 7 };

interface File {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  previous_filename?: string;
}

const file = (filename: string, patch: string | null = "@@ -1,1 +1,2 @@\n+x", over: Partial<File> = {}): File => ({
  filename,
  status: "modified",
  additions: 1,
  deletions: 0,
  ...(patch === null ? {} : { patch }),
  ...over,
});

/**
 * GitHub's compares of a PR reviewed at `old` and now at `new`: `delta` between the two, `before` and `after` against the
 * base branch, which forked at `mergeBase` each time, and `base` what the base branch changed between those two.
 */
function changes(input: {
  delta: File[] | GithubApiError;
  before?: File[];
  after?: File[];
  base?: File[];
  status?: string;
  mergeBase?: [string, string];
}) {
  const [was, is] = input.mergeBase ?? ["fork", "fork"];
  const answers: Record<string, unknown> = {
    "old...new": input.delta instanceof Error ? input.delta : { status: input.status ?? "ahead", files: input.delta },
    "main...old": { status: "ahead", merge_base_commit: { sha: was }, files: input.before ?? [] },
    [`${was}...${is}`]: { status: "ahead", files: input.base ?? [] },
    "main...new": { status: "ahead", merge_base_commit: { sha: is }, files: input.after ?? [] },
  };
  const rest = async (_at: unknown, path: string) => {
    const answer = answers[path.replace("/repos/acme/widgets/compare/", "")];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return createGithubReads({ rest }).changesSince(ref, "old", "new", "main");
}

const paths = (result: Awaited<ReturnType<typeof changes>>) => (result.ok ? result.files.map((f) => f.path) : null);

describe("changesSince", () => {
  it("shows a fix as its diff between the two heads, not the file's whole change", async () => {
    const result = await changes({
      before: [file("a.ts", "@@ -1 +1 @@\n+a"), file("b.ts")],
      after: [file("a.ts", "@@ -1 +1 @@\n+a\n+fix"), file("b.ts")],
      delta: [file("a.ts", "@@ -2 +2 @@\n+fix")],
    });
    expect(result).toEqual({
      ok: true,
      files: [
        {
          path: "a.ts",
          previousPath: null,
          status: "modified",
          additions: 1,
          deletions: 0,
          patch: "@@ -2 +2 @@\n+fix",
        },
      ],
      baseOnly: 0,
      baseMerged: false,
    });
  });

  it("leaves out what only merging the base branch changed, in the PR's files and in others", async () => {
    const result = await changes({
      mergeBase: ["fork", "main-now"],
      before: [file("both.ts", "@@ -10,3 +10,4 @@\n+mine"), file("fixed.ts", "+a")],
      // The base's own lines moved the hunk, and nothing else.
      after: [file("both.ts", "@@ -14,3 +14,4 @@\n+mine"), file("fixed.ts", "+a\n+fix")],
      base: [file("both.ts", "@@ -2 +2,2 @@\n+base"), file("elsewhere.ts", "+base"), file("logo.png", null)],
      delta: [file("both.ts", "+base"), file("elsewhere.ts", "+base"), file("logo.png", null), file("fixed.ts")],
    });
    expect(paths(result)).toEqual(["fixed.ts"]);
    expect(result).toMatchObject({ baseOnly: 3, baseMerged: true });
  });

  it("shows a file both the author and the base branch changed", async () => {
    const result = await changes({
      mergeBase: ["fork", "main-now"],
      before: [file("both.ts", "+mine")],
      after: [file("both.ts", "+mine\n+fix")],
      base: [file("both.ts", "+base")],
      delta: [file("both.ts", "+base\n+fix")],
    });
    expect(paths(result)).toEqual(["both.ts"]);
    expect(result).toMatchObject({ baseOnly: 0, baseMerged: true });
  });

  it("leaves out a base edit right beside the PR's own lines, which changes only what is around them", async () => {
    const edit = "-const a = 1;\n+const a = 2;";
    const result = await changes({
      mergeBase: ["fork", "main-now"],
      before: [file("a.ts", "@@ -1,3 +1,4 @@\n const a = 1;\n+mine();\n const b = 1;"), file("fixed.ts", "+a")],
      after: [file("a.ts", "@@ -1,3 +1,4 @@\n const a = 2;\n+mine();\n const b = 1;"), file("fixed.ts", "+a\n+fix")],
      base: [file("a.ts", `@@ -1,3 +1,3 @@\n${edit}\n const b = 1;`)],
      delta: [file("a.ts", `@@ -1,4 +1,4 @@\n${edit}\n mine();\n const b = 1;`), file("fixed.ts", "+fix")],
    });
    expect(paths(result)).toEqual(["fixed.ts"]);
    expect(result).toMatchObject({ baseOnly: 1, baseMerged: true });
  });

  it("shows a fix that leaves the file's own patch looking the same", async () => {
    // The same line, moved from one repeated block to another.
    const at = (line: number) => file("a.ts", `@@ -${line},2 +${line},3 @@\n {\n+x\n }`);
    const move = "@@ -10,3 +10,2 @@\n {\n-x\n }\n@@ -50,2 +49,3 @@\n {\n+x\n }";
    const heads = { before: [at(10), file("run.sh")], after: [at(50), file("run.sh")] };
    // A change of mode alone comes without a patch.
    const mode = file("run.sh", null, { additions: 0 });
    const still = await changes({ ...heads, delta: [file("a.ts", move), mode] });
    expect(paths(still)).toEqual(["a.ts", "run.sh"]);
    expect(still).toMatchObject({ baseOnly: 0, baseMerged: false });

    const merged = await changes({
      ...heads,
      mergeBase: ["fork", "main-now"],
      base: [file("a.ts", "+base")],
      delta: [file("a.ts", `+base\n${move}`), mode],
    });
    expect(paths(merged)).toEqual(["a.ts", "run.sh"]);
  });

  it("shows new, removed and renamed files, and one GitHub serves no diff for", async () => {
    const result = await changes({
      before: [
        file("dropped.ts", "+a", { status: "added" }),
        file("logo.png", null),
        file("back.ts", "+a", { status: "renamed", previous_filename: "first.ts" }),
      ],
      after: [file("new.ts", "+n", { status: "added" }), file("logo.png", null)],
      delta: [
        file("new.ts", "+n", { status: "added" }),
        file("dropped.ts", "-a", { status: "removed" }),
        file("logo.png", null),
        // Its new name was never in the PR's own files, but the name it had was.
        file("first.ts", "-a", { status: "renamed", previous_filename: "back.ts" }),
      ],
    });
    expect(paths(result)).toEqual(["new.ts", "dropped.ts", "logo.png", "first.ts"]);
    expect(result).toMatchObject({ baseOnly: 0 });
  });

  it("answers nothing for the same head", async () => {
    expect(await changes({ status: "identical", delta: [] })).toMatchObject({ ok: true, files: [], baseOnly: 0 });
  });

  it("can't say after a force-push, whether GitHub still has the commit or not", async () => {
    expect(await changes({ status: "diverged", delta: [file("a.ts")] })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("force-push"),
    });
    expect(await changes({ delta: new GithubApiError("not_found", "github.com", "Not Found") })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("gone from GitHub"),
    });
  });

  it("passes any other failure on, rather than calling the commit gone", async () => {
    const limited = new GithubApiError("rate_limited", "github.com", "API rate limit exceeded");
    await expect(changes({ delta: limited })).rejects.toBe(limited);
  });

  it("can't say when a compare is at GitHub's limit of files", async () => {
    const many = Array.from({ length: 300 }, (_, i) => file(`f${i}.ts`));
    const merged = { delta: [file("a.ts")], mergeBase: ["fork", "main-now"] as [string, string] };
    for (const input of [{ delta: many }, { ...merged, after: many }, { ...merged, base: many }]) {
      expect(await changes(input)).toMatchObject({ ok: false, reason: expect.stringContaining("300 files") });
    }
  });
});
