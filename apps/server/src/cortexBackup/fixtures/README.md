# Backups made by released versions

`released.bundle` is a git repository that three released versions backed up into, one after the other, running their own
code. `released.json` is what each of them said of its board just after. `restore.test.ts` brings them back and compares.

| Tag          | Made by | The repository then                                                               |
| ------------ | ------- | --------------------------------------------------------------------------------- |
| `flat`       | v0.4.0  | One board at the root, from before folders                                        |
| `one-folder` | v0.9.2  | The same board, moved into `laptop/`                                              |
| `folders`    | v0.9.2  | Its folder renamed to `work-laptop/`, and a second computer's in `desktop/`       |
| `last`       | v0.16.0 | `work-laptop/` with `sail.json` instead of `autopilot.json`; `desktop/` as it was |

Don't edit them by hand. To make them again, check each version out in a temp folder, install it, copy the script below to
`apps/server/src/make.ts` and run it there with that version's stage, `node --import tsx src/make.ts <stage> <folder>`:
`flat`, then `folders`, then `last`, all with the same folder. Run it in a container or `bwrap`, so no real path, name or
git identity gets in, then `git bundle create released.bundle --all` in `<folder>/remote.git`.

```ts
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createTestHarness } from "./test/harness.ts";
import { createBackupIntegration } from "./integrations/backup.ts";

const [stage, root] = process.argv.slice(2) as [string, string];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const remote = join(root, "remote.git");
if (!existsSync(remote)) {
  mkdirSync(remote, { recursive: true });
  git(remote, "init", "-q", "--bare", "--initial-branch=main");
}
const checkout = (name: string, url: string | null) => {
  const dir = join(root, "work", name);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    if (url) git(dir, "remote", "add", "origin", url);
  }
  return dir;
};
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const plan: any = {
  context: "Two phases",
  phases: [
    { title: "Build", steps: [{ title: "Add the table" }, { title: "Read it" }] },
    { title: "Ship", steps: [{ title: "Open the PR" }] },
  ],
};

function open(board: string, instanceId: string) {
  mkdirSync(join(root, board), { recursive: true });
  const attachmentsDir = join(root, board, "attachments");
  const h: any = createTestHarness({ dbPath: join(root, board, "board.sqlite"), attachmentsDir, instanceId } as any);
  const s = h.services;
  s.settings.update({ backupDir: join(root, board, "clone"), backupRemote: remote });
  const backup: any = createBackupIntegration({
    services: () => s,
    attachmentsDir,
    instanceId,
    log: { warn: (m: string) => console.log("WARN", m), info: () => {} },
  } as any);
  return {
    h,
    s,
    backup,
    async run() {
      const status = await backup.run();
      if (status.lastError) throw new Error(status.lastError);
    },
  };
}
const found = (s: any, title: string) => s.tasks.summaries({}).find((t: any) => t.title === title);
/** What the version itself says of its board. */
function record(name: string, { h, s }: any) {
  const tasks = s.tasks.summaries({}).map((t: any) => s.tasks.detail(t.id));
  const at = join(root, "expected.json");
  const all = existsSync(at) ? JSON.parse(readFileSync(at, "utf8")) : {};
  all[name] = {
    projects: s.projects
      .list()
      .map((p: any) => p.title)
      .sort(),
    tasks: tasks
      .map((t: any) => ({
        number: t.number,
        title: t.title,
        status: t.status,
        description: t.description,
        labels: t.labels,
        steps: (t.phases ?? []).flatMap((p: any) => p.steps.map((x: any) => `${x.title}: ${x.status}`)),
        links: t.links.map((l: any) => l.url ?? l.externalId ?? l.ref).sort(),
        images: h.db
          .prepare("SELECT filename FROM task_attachments WHERE task_id = ?")
          .all(t.id)
          .map((a: any) => a.filename),
      }))
      .sort((a: any, b: any) => a.number - b.number),
  };
  writeFileSync(at, JSON.stringify(all, null, 2) + "\n");
}
const tag = (name: string) => git(remote, "tag", name, "main");

function fill(s: any, word: string) {
  const alpha = s.projects.create({
    title: "Alpha",
    workspaceRoot: checkout("alpha", "https://github.com/acme/alpha.git"),
  });
  const again = s.projects.create({
    title: "Alpha again",
    workspaceRoot: checkout("alpha-again", "git@github.com:acme/alpha.git"),
  });
  const notes = s.projects.create({ title: "Notes", workspaceRoot: checkout("notes", null) });
  const a = s.tasks.create({
    projectId: alpha.id,
    title: `${word}: feature`,
    description: "Line one\nline two",
    plan,
    labels: ["ui", "backend"],
    links: [{ value: "https://github.com/acme/alpha/pull/7" }],
  });
  const image = s.attachments.upload({ taskId: a.id, filename: "bug.png", mime: "image/png", bytes: PNG });
  s.tasks.update(a.id, { description: `Line one\n\n![bug](attachment:${image.id})` }, "agent");
  const steps = s.tasks.detail(a.id).phases[0].steps;
  s.plans.updateStep(steps[0].id, { status: "done", notes: "Migration 12" }, "agent");
  s.tasks.addNote(a.id, "Handed over", "agent");
  s.reviews.submit(
    a.id,
    { summary: "One issue", findings: [{ severity: "major", title: "Bug", file: "x.ts" }] },
    "rev",
  );
  const b = s.tasks.create({ projectId: again.id, title: `${word}: duplicate`, plan });
  s.tasks.close(b.id, { resolution: "duplicate", byTaskId: a.id }, "agent");
  const idea = s.tasks.create({ projectId: alpha.id, title: `${word}: idea`, blockedBy: [a.id] });
  s.tasks.createEpic({ projectId: alpha.id, title: `${word}: checkout` }, [idea.id], "agent");
  s.tasks.create({ projectId: notes.id, title: `${word}: note to self` });
}

if (stage === "flat") {
  const b = open("a", "11111111-1111-4111-8111-111111111111");
  fill(b.s, "Old");
  await b.run();
  tag("flat");
  record("flat", b);
  b.s.tasks.update(found(b.s, "Old: idea").id, { title: "Old: idea, renamed" }, "agent");
  await b.run();
} else if (stage === "folders") {
  const b = open("a", "11111111-1111-4111-8111-111111111111");
  b.s.settings.update({ machineName: "laptop" });
  b.s.tasks.create({ projectId: found(b.s, "Old: feature").projectId, title: "Old: from the folder" });
  await b.run();
  tag("one-folder");
  record("one-folder", b);
  b.s.settings.update({ machineName: "work-laptop" });
  await b.run();
  const c = open("c", "22222222-2222-4222-8222-222222222222");
  c.s.settings.update({ machineName: "desktop" });
  fill(c.s, "Desk");
  await c.run();
  tag("folders");
  record("folders", b);
  record("folders-desktop", c);
} else {
  const b = open("a", "11111111-1111-4111-8111-111111111111");
  b.s.tasks.move(found(b.s, "Old: feature").id, { status: "done" }, "agent");
  await b.run();
  tag("last");
  record("last", b);
}
console.log(stage, git(remote, "ls-tree", "-r", "--name-only", "main").split("\n").length, "files");
process.exit(0);
```
