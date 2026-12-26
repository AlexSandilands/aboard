import { randomUUID } from "node:crypto";
import { prReviewDedupeKey, type PrSnapshot, type SailRunStatus, type TaskStatus } from "@repo/contracts";
import type { Db } from "../db/database.ts";
import type { Services } from "../services/types.ts";

// A board as large as one that has been in use for months, for measuring what the server does by itself and for the
// test that it doesn't grow with the board (sail/idlePass.test.ts). Tasks, plans, links, reviews and Sail's
// switches go through the services; the Logbook and the runs, tens of thousands of rows, are inserted directly.

const ACTOR = "claude-code";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export interface LargeSeedOptions {
  tasks?: number;
  logbookEntries?: number;
  runs?: number;
  /** Machines to list, by the id their runner has: a runner that joins with it takes its place. */
  machines?: readonly { instanceId: string; name: string }[];
}

/** What the board that froze had (#530). */
export const LARGE_BOARD = { tasks: 420, logbookEntries: 27_000, runs: 4_100 } as const;

const PROJECTS = ["storefront", "billing-api", "mobile-app", "docs-site", "design-system", "data-pipeline"];
/** Machines that never connect. */
const MACHINES = ["Workstation", "Laptop", "Engine"].map((name, i) => ({
  instanceId: `00000000-0000-4000-8000-00000000f00${i}`,
  name,
}));
/** Where most of a used board's tasks are: finished. The rest wait, or are in Review with a green pull request. */
const statusOf = (i: number): TaskStatus =>
  i % 40 === 7 ? "review" : i % 12 === 3 ? "backlog" : i % 24 === 5 ? "planned" : "done";

const PARAGRAPH =
  "The page asks for the whole list again after each change, which takes several seconds on a slow connection. " +
  "It should show the change at once and put it back when the server refuses it. ";

/** Made-up, deterministic apart from its ids and the current time. */
export function seedLarge(s: Services, db: Db, options: LargeSeedOptions = {}): void {
  const size = { ...LARGE_BOARD, ...options };
  const now = Date.now();
  const at = (ago: number) => new Date(now - ago).toISOString();
  const projects = PROJECTS.map((name) => s.projects.create({ title: name, repository: `github.com/acme/${name}` }));
  const machines = (options.machines ?? MACHINES).map(({ instanceId, name }, i) =>
    s.fleet.add({ instanceId, name, routes: [{ kind: "socket", deviceId: `seed-large-${i}` }] }),
  );

  const tasks: { id: string; projectId: string; prLinkId: string; headOid: string; status: TaskStatus; ago: number }[] =
    [];
  let epicId: string | undefined;
  for (let i = 0; i < size.tasks; i++) {
    // One project has most of the work, as on a real board.
    const project = projects[i % 3 === 0 ? 1 + (i % (projects.length - 1)) : 0]!;
    if (i % 45 === 0) {
      epicId = s.tasks.create({
        projectId: projects[0]!.id,
        title: `Epic ${i / 45 + 1}`,
        kind: "epic",
        actor: ACTOR,
      }).id;
    }
    const status = statusOf(i);
    const done = status === "done" || status === "review";
    const task = s.tasks.create({
      projectId: project.id,
      title: `Task ${i + 1}: show the change at once`,
      description: PARAGRAPH.repeat(4 + (i % 9)),
      labels: [["web", "bug"], ["server"], ["docs"], ["web", "performance"]][i % 4]!,
      ...(project === projects[0] && i % 2 === 0 ? { epicId } : {}),
      plan: {
        context: PARAGRAPH.repeat(6),
        phases: ["Find it", "Fix it", "Finish"].map((title, p) => ({
          title,
          steps: Array.from({ length: 4 + (p % 2) }, (_, n) => ({
            title: `Step ${n + 1} of ${title.toLowerCase()}`,
            notes: PARAGRAPH.repeat(1 + (n % 3)),
            status: done ? ("done" as const) : ("todo" as const),
          })),
        })),
      },
      actor: ACTOR,
    });
    const headOid = `${i.toString(16).padStart(8, "0")}${"a1b2c3d4".repeat(4)}`;
    const links = [
      `https://github.com/acme/${project.title}/pull/${i + 1}`,
      `t3code://threads/seed-env/${randomUUID()}`,
      `https://ci.example.com/builds/${i}`,
      ...(i % 5 === 0 ? [] : [`https://docs.example.com/pages/${i}`]),
      ...(i % 5 === 0 ? [] : [`https://notes.example.com/${i}`]),
    ];
    if (done) for (const value of links) s.links.add(task.id, { value }, ACTOR);
    s.tasks.move(task.id, { status }, ACTOR);
    if (status === "review") s.holds.place(task.id, machines[i % machines.length]!.id, "user");
    const detail = s.tasks.detail(task.id);
    const pr = detail.links.find((l) => l.kind === "pr");
    if (pr) {
      const snapshot: PrSnapshot = {
        state: status === "done" ? "merged" : "open",
        checks: "passing",
        reviewDecision: "approved",
        mergeable: status === "done" ? "unknown" : "mergeable",
        title: task.title,
        headRef: `task-${i + 1}`,
        headOid,
        baseRef: "main",
        defaultBranch: "main",
        updatedAt: at(DAY),
      };
      s.links.setSnapshot(pr.id, snapshot);
    }
    const thread = detail.links.find((l) => l.kind === "t3_thread");
    if (thread) {
      s.links.setSnapshot(thread.id, {
        title: task.title,
        status: "done",
        lastActivityAt: at(DAY),
        model: "claude-opus",
      });
    }
    tasks.push({
      id: task.id,
      projectId: project.id,
      prLinkId: pr?.id ?? "",
      headOid,
      status,
      ago: ((i * 37) % 80) * DAY + DAY,
    });
  }

  const event = db.prepare(
    "INSERT INTO logbook_entries (task_id, at, actor, type, payload_json) VALUES (?, ?, ?, ?, ?)",
  );
  const have = (db.prepare("SELECT COUNT(*) AS n FROM logbook_entries").get() as { n: number }).n;
  for (let i = have; i < size.logbookEntries; i++) {
    const task = tasks[i % tasks.length]!;
    const [type, payload] =
      i % 23 === 0
        ? ["note", { text: `Handover: ${PARAGRAPH.repeat(5)}` }]
        : ["step_updated", { step: `${1 + (i % 3)}.${1 + (i % 4)}`, title: PARAGRAPH.slice(0, 80), status: "done" }];
    event.run(task.id, at(task.ago + (size.logbookEntries - i) * 1000), ACTOR, type, JSON.stringify(payload));
  }

  const run = db.prepare(
    `INSERT INTO sail_runs (id, automation, task_id, project_id, dedupe_key, status, summary, dry_run, runner,
       session_id, cost_usd, output_json, detail, created_at, started_at, finished_at, updated_at, sent_to_id,
       sent_to_name, ran_on_id, starts_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const withPr = tasks.filter((t) => t.prLinkId);
  for (let i = 0; i < size.runs; i++) {
    const task = withPr[i % withPr.length]!;
    const turn = Math.floor(i / withPr.length);
    const kind = turn % 4;
    // The last review of a task is of its head as it is, so nothing is left for Review PRs to do.
    const head = turn === 0 ? task.headOid : `${turn}${task.headOid.slice(1)}`;
    const [automation, key, output] =
      kind === 0
        ? [
            "review_prs",
            prReviewDedupeKey(task.prLinkId, head),
            {
              kind: "pr_review",
              linkId: task.prLinkId,
              prUrl: "https://github.com/acme/storefront/pull/1",
              headOid: head,
              round: 2,
              maxRounds: 3,
              reviewUrl: "https://github.com/acme/storefront/pull/1#review",
              reviewId: i,
              counts: { blocking: 0, major: 0, minor: 1, nit: 1 },
              fyi: 0,
              threshold: "minor",
              actionable: 0,
              handoff: "clean",
            },
          ]
        : kind === 1
          ? ["fix_prs", `fix:${task.prLinkId}:${head}:checks`, { summary: PARAGRAPH.repeat(4) }]
          : kind === 2
            ? [
                "orchestrate",
                `orchestrate:${task.projectId}:${i}`,
                { kind: "orchestrate", summary: PARAGRAPH.repeat(6) },
              ]
            : ["start_planned", `start:${task.id}:${turn}`, { summary: PARAGRAPH }];
    const status: SailRunStatus = i % 17 === 0 ? "failed" : i % 11 === 0 && kind !== 0 ? "skipped" : "succeeded";
    const machine = machines[i % machines.length]!;
    const ago = task.ago - DAY + (turn + 1) * 40 * MINUTE;
    run.run(
      randomUUID(),
      automation,
      automation === "orchestrate" ? null : task.id,
      task.projectId,
      key,
      kind === 0 && turn === 0 ? "succeeded" : status,
      `${automation} on ${task.id}`,
      "headless",
      randomUUID(),
      0.4,
      JSON.stringify(output),
      PARAGRAPH.repeat(10),
      at(ago),
      at(ago),
      at(ago - 5 * MINUTE),
      at(ago - 5 * MINUTE),
      automation === "orchestrate" ? machine.id : null,
      automation === "orchestrate" ? machine.name : null,
      automation === "orchestrate" ? null : machine.id,
      1,
    );
  }

  // Sail as somebody who relies on it has it: everything but the merges into main on.
  for (const key of ["start_planned", "review_prs", "fix_prs", "merge_epic_prs", "orchestrate", "auto_archive"]) {
    s.sail.setScope("board", null, key, { mode: "on" });
  }
}
