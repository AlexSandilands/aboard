import {
  CHECK_FAILED_KEY_PREFIX,
  checkFlags,
  customAutomationKey,
  DEFAULT_REVIEWER_SLOT,
  SAIL_FIX_PRS,
  SAIL_REVIEW_PRS,
  PICK_STEP,
  taskLabel,
  sailSessionName,
  BOARD_REVIEWER,
  epicBranchName,
  type AgentHarness,
  type AgentSessionSnapshot,
  type PlanInput,
  type PrReviewRunOutput,
  type ReviewHandoffOutput,
  reviewHandoffKey,
  type SailRun,
  prReviewDedupeKey,
  attachmentToken,
  type PrSnapshot,
  type ProjectIcon,
  SAIL_START_PLANNED,
  type T3ThreadSnapshot,
  type TaskStatus,
  type TicketSystem,
} from "@repo/contracts";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { createContext } from "../context.ts";
import { instanceIdOf } from "../instance.ts";
import { childEnvironment } from "../integrations/childEnv.ts";
import { CART_DRAWER_DESIGN, EDGE_CACHE_CONTEXT, INVOICE_PDFS_SPEC, REFUNDS_RATE_LIMIT } from "./longDescriptions.ts";
import { ageLinks, seedModelPrices, seedUsage } from "./usageSeed.ts";
import { cartPicture } from "./seedImages.ts";
import { seedLarge, type LargeSeedOptions } from "./largeSeed.ts";
import { seedLargeStats, type LargeStatsSize } from "./statsLargeSeed.ts";
import { transaction, type Db } from "../db/database.ts";
import type { Services } from "../services/types.ts";
import { startKey } from "../sail/capacity.ts";
import { LOCAL_OWNER } from "../http/caller.ts";
import { asRequester, requesterOf } from "../services/requester.ts";
import type { SignInConfig } from "../signInConfig.ts";

/**
 * Example boards for `pnpm sandbox`, whose server is this computer's Cortex (ADR 0041). Seeds go through the services,
 * like the REST and MCP layers do, so they stay valid as the schema changes. Poller-owned state (PR checks, T3 thread
 * status) goes through `links.setSnapshot`, the same call the pollers make. A Cortex has no folders of its own, so
 * projects go by a made-up repository, or by a machine and a folder on it where that is what a scenario shows.
 */

const AGENT = "claude-code";

/** A made-up repository for a project, as a Cortex keys one. Never a real one. */
const acme = (name: string) => `github.com/acme/${name}`;

export interface SeedOptions {
  /**
   * This computer's runner, which the sandbox's Cortex runs inside it: its data dir, and a folder on it for the scenarios
   * that show a project's folder (its skills, launching an agent, the branch picker). Without it, they go by repository.
   */
  thisComputer?: { homeDir: string; folder: string };
  /** The data dir being seeded, for a scenario that needs files of its own (deleted with the sandbox). */
  dataDir?: string;
  /** The data dir of the sandbox's runner (`--runner`), for a scenario that prepares something there. */
  runnerDataDir?: string;
  /** The machines of the `large` board, for one that is to connect with real runners. */
  largeMachines?: LargeSeedOptions["machines"];
  /** The size of the `large-stats` board, for a test that only needs to know it can be seeded. */
  largeStatsSize?: LargeStatsSize;
}

type Scenario = (s: Services, opts: SeedOptions) => void;

/**
 * The machine this computer's runner becomes once it joins, listed now so a project can be placed on it: the seed gives
 * the runner its id, and the join finds the machine by it and keeps it (joinCodes.take). Null without one.
 */
function thisComputer(s: Services, opts: SeedOptions): { machineId: string; folder: string } | null {
  if (!opts.thisComputer) return null;
  const { homeDir, folder } = opts.thisComputer;
  const instanceId = instanceIdOf(homeDir);
  const machine =
    s.fleet.byInstance(instanceId) ??
    // A route the join replaces with the runner's credential.
    s.fleet.add({ instanceId, name: hostname(), routes: [{ kind: "socket", deviceId: "seed-this-computer" }] });
  return { machineId: machine.id, folder };
}

/**
 * Puts a task on the machine it runs on, which on a Cortex is where its review runs: this computer's runner, or without
 * it a made-up one that never connects.
 */
function runOnMachine(s: Services, opts: SeedOptions, taskId: string): void {
  if (s.holds.get(taskId)) return;
  const instanceId = "00000000-0000-4000-8000-00000000e003";
  const machineId =
    thisComputer(s, opts)?.machineId ??
    (
      s.fleet.byInstance(instanceId) ??
      s.fleet.add({ instanceId, name: "Workstation", routes: [{ kind: "socket", deviceId: "seed-workstation" }] })
    ).id;
  s.holds.place(taskId, machineId, "user");
}

/** A project on this computer's runner at `folder` (its own unless given), or by `repository` without the runner. */
function placed(s: Services, opts: SeedOptions, repository: string, folder?: string) {
  const here = thisComputer(s, opts);
  return here ? { onMachine: { machineId: here.machineId, folder: folder ?? here.folder } } : { repository };
}

interface TaskSpec {
  title: string;
  status: TaskStatus;
  description?: string;
  plan?: PlanInput;
  links?: string[];
  labels?: string[];
  epicId?: string;
}

/** Creates a task and moves it to its column. Tasks past Backlog get a one-phase plan when none is given. */
function addTask(s: Services, projectId: string, spec: TaskSpec): string {
  const plan =
    spec.plan ??
    (spec.status === "backlog" ? undefined : steps("Do it", ["Implement", "Test"], spec.status === "done"));
  const task = s.tasks.create({
    projectId,
    title: spec.title,
    description: spec.description,
    plan,
    links: spec.links?.map((value) => ({ value })),
    labels: spec.labels,
    epicId: spec.epicId,
    actor: AGENT,
  });
  if (spec.status !== task.status) s.tasks.move(task.id, { status: spec.status }, AGENT);
  return task.id;
}

function steps(phase: string, titles: string[], done = false): PlanInput {
  return { phases: [{ title: phase, steps: titles.map((title) => ({ title, status: done ? "done" : "todo" })) }] };
}

/** A description using the Markdown the board renders: headings, alerts, a narrow and a wide table. */
const MARKDOWN_SHOWCASE = `## Why

The checkout pages use three different voices, and two of the error messages blame the customer.

> [!NOTE]
> Only the copy changes here; layout and flow stay as they are.

## Pages

| Page | Owner |
| --- | --- |
| Cart | Web |
| Payment | Billing |

## Findings

| Area | File | What happens now | Proposed fix | Size | Risk |
| --- | --- | --- | --- | --- | --- |
| Card errors | \`checkout/payment/CardForm.tsx\` | A declined card says "You entered an invalid card" even when the bank declined it | Say the bank declined it and suggest another card | Small | Low |
| Address form | \`checkout/address/AddressFields.tsx\` | Postcode errors appear only after submitting the whole form | Validate the postcode on blur with the same message | Small | Low |
| Order summary | \`checkout/summary/Totals.tsx\` | "Est. tax" is never explained | Add a short tooltip on how tax is estimated | Tiny | None |

> [!TIP]
> The style guide's voice section covers most of these.

> [!IMPORTANT]
> Legal signs off on the refund wording.

> [!WARNING]
> Translations are frozen until the 20th.

> [!CAUTION]
> Don't change the payment button's label: the A/B test reads it.

> A plain quote stays a quote.
`;

const basic: Scenario = (s, opts) => {
  // On this computer's runner, so its skills and launching an agent there have a real folder.
  const shop = s.projects.create({
    title: "Web shop",
    ...placed(s, opts, acme("shop")),
    icon: { kind: "lucide", name: "shopping-cart", color: "blue" },
  });
  const billing = s.projects.create({ title: "Billing API", repository: acme("billing-api") });

  addTask(s, shop.id, {
    title: "Dark mode for checkout",
    status: "backlog",
    description: "Customers asked for it in the last survey.",
  });
  const planned = addTask(s, shop.id, { title: "Retry flaky payment webhooks", status: "backlog" });
  s.plans.setPlan(
    planned,
    { context: "Backlog task with a plan already written.", ...steps("Retry", ["Add backoff", "Log final failures"]) },
    AGENT,
  );
  const edgeCache = addTask(s, shop.id, {
    title: "Cache product images at the edge",
    status: "planned",
    plan: { context: EDGE_CACHE_CONTEXT, ...steps("Do it", ["Implement", "Test"]) },
  });
  addTask(s, shop.id, {
    title: "Audit the checkout copy",
    status: "planned",
    description: MARKDOWN_SHOWCASE,
  });
  const estimates = addTask(s, shop.id, {
    title: "Show delivery estimates on the product page",
    status: "planned",
    description: "Use the carrier API; fall back to the static table.",
    links: ["SHOP-412"],
  });

  const active = addTask(s, shop.id, {
    title: "Rewrite the cart drawer",
    status: "in_progress",
    description: CART_DRAWER_DESIGN,
    plan: {
      context: "**Approach:** move cart state into a store and render the drawer from it.",
      phases: [
        {
          title: "Store",
          steps: [
            { title: "Add cart store", status: "done" },
            { title: "Move quantity updates into the store", status: "done" },
          ],
        },
        {
          title: "Drawer",
          steps: [
            { title: "Render drawer from the store", status: "in_progress", notes: "Half the line items done." },
            {
              title: "Wire promo codes",
              status: "blocked",
              notes: "Waiting on the promo API contract from the billing team.",
            },
            { title: "Remove the old drawer", status: "todo" },
            { title: "Animate open/close", status: "skipped", notes: "Not needed after design review." },
          ],
        },
      ],
    },
  });
  s.tasks.addNote(active, "Handover: store done, drawer half done. Next: finish line items, then promo codes.", AGENT);
  addTask(s, shop.id, { title: "Fix currency rounding in the order summary", status: "review" });

  const doneTitles = [
    "Add a sitemap",
    "Lazy-load reviews",
    "Upgrade the router",
    "Fix broken footer links",
    "Add an order history page",
    "Compress hero images",
  ];
  const doneIds = doneTitles.map((title) => addTask(s, shop.id, { title, status: "done" }));
  const dup = addTask(s, shop.id, { title: "Sitemap for SEO", status: "backlog" });
  s.tasks.close(dup, { resolution: "duplicate", byTaskId: doneIds[0]! }, AGENT);
  const dropped = addTask(s, shop.id, { title: "Support Internet Explorer", status: "backlog" });
  s.tasks.close(dropped, { resolution: "wont_do" }, "user");
  const archived = addTask(s, shop.id, { title: "Old launch checklist", status: "done" });
  s.tasks.update(archived, { archived: true }, "user");

  // An epic whose children span Backlog to Review, so its band covers four columns.
  const checkout = s.tasks.create({
    projectId: shop.id,
    title: "One-page checkout",
    kind: "epic",
    description: "Replace the three-step checkout with a single page.",
    actor: AGENT,
  }).id;
  addTask(s, shop.id, { title: "Address autocomplete", status: "backlog", epicId: checkout });
  const payment = addTask(s, shop.id, { title: "Inline payment form", status: "in_progress", epicId: checkout });
  addTask(s, shop.id, { title: "Merge shipping and billing steps", status: "review", epicId: checkout });
  s.tasks.create({ projectId: billing.id, title: "Usage-based pricing", kind: "epic", actor: AGENT });
  // Finished epics, which show as cards among the Done cards instead of bands.
  for (const [title, tasks] of [
    ["Faster product pages", ["Preload hero images", "Split the product bundle", "Cache price lookups"]],
    ["Guest checkout", ["Skip account creation", "Email receipts to guests"]],
  ] as const) {
    const done = s.tasks.create({ projectId: shop.id, title, kind: "epic", actor: AGENT }).id;
    for (const child of tasks) addTask(s, shop.id, { title: child, status: "done", epicId: done });
  }

  // Integration epics: one whose tasks are all Done, waiting for its branch to merge into main (a one-column band
  // in Done), and one still under way, whose Done task is only on the epic's branch.
  for (const [title, tasks] of [
    [
      "Saved carts",
      [
        ["Persist carts per account", "done"],
        ["Restore a cart on sign-in", "done"],
      ],
    ],
    [
      "Gift cards",
      [
        ["Gift card balance API", "done"],
        ["Redeem at checkout", "in_progress"],
      ],
    ],
  ] as const) {
    const epic = s.tasks.create({ projectId: shop.id, title, kind: "epic", actor: AGENT });
    s.tasks.setDelivery(epic.id, "integration", epicBranchName(epic), "user");
    for (const [child, status] of tasks) addTask(s, shop.id, { title: child, status, epicId: epic.id });
  }

  const invoices = addTask(s, billing.id, {
    title: "Invoice PDFs in the customer's language",
    status: "backlog",
    description: INVOICE_PDFS_SPEC,
  });
  addTask(s, billing.id, {
    title: "Rate-limit the refunds endpoint",
    status: "in_progress",
    description: REFUNDS_RATE_LIMIT,
  });
  addTask(s, billing.id, { title: "Nightly reconciliation report", status: "done" });

  // A dependency chain across both projects: edge cache > delivery estimates > invoice PDFs, with the cart
  // rewrite holding up the webhook retries and a finished blocker (the router upgrade) behind the payment form.
  s.tasks.update(estimates, { addBlockedBy: [edgeCache] }, AGENT);
  s.tasks.update(invoices, { addBlockedBy: [estimates] }, AGENT);
  s.tasks.update(planned, { addBlockedBy: [active] }, AGENT);
  s.tasks.update(payment, { addBlockedBy: [doneIds[2]!, active] }, AGENT);
};

const review: Scenario = (s, opts) => {
  const project = s.projects.create({ title: "Review states", repository: acme("review-states") });
  const inReview = (title: string) => addTask(s, project.id, { title, status: "review" });
  const open = (taskId: string) => {
    runOnMachine(s, opts, taskId);
    return s.reviews.openRound(taskId, { trigger: "manual", actor: AGENT, force: true });
  };

  open(inReview("Round pending, no reviewer yet"));

  const running = open(inReview("Board reviewer running"));
  s.reviews.setRoundStatus(running.id, "running", { actor: BOARD_REVIEWER });

  const stalled = open(inReview("Round stalled"));
  s.reviews.setRoundStatus(stalled.id, "stalled", {
    actor: BOARD_REVIEWER,
    error: "No reviewer picked the round up and headless review is off.",
  });

  const failed = open(inReview("Round failed"));
  s.reviews.setRoundStatus(failed.id, "failed", { actor: BOARD_REVIEWER, error: "Reviewer CLI exited with code 1." });

  const severities = inReview("Findings at every severity");
  open(severities);
  s.reviews.submit(
    severities,
    {
      summary: "Works, but the migration can lose data and the new endpoint is untested.",
      headSha: "3f2a9c1",
      findings: [
        {
          severity: "blocking",
          title: "Migration drops rows with a null owner",
          file: "apps/server/src/db/migrations/005_owner.sql",
          line: 12,
          body: "The `INSERT ... SELECT` skips rows where `owner_id` is null.",
          suggestion: "Backfill a default owner before copying.",
        },
        { severity: "major", title: "New endpoint has no tests", file: "apps/server/src/http/routes.ts" },
        { severity: "major", title: "Error message leaks the SQL", file: "apps/server/src/errors.ts", line: 40 },
        { severity: "minor", title: "Duplicate date formatting helper", file: "apps/web/src/lib/date.ts" },
        { severity: "nit", title: "Typo in the toast text" },
      ],
    },
    AGENT,
  );
  s.reviews.resolveFinding(severities, "R1.3", { status: "fixed", note: "Now returns a generic message." }, AGENT);
  s.reviews.resolveFinding(severities, "R1.4", { status: "wont_fix", note: "Out of scope; follow-up idea." }, AGENT);

  const clean = inReview("Clean after a second round");
  open(clean);
  s.reviews.submit(clean, { findings: [{ severity: "major", title: "Missing null check" }] }, AGENT);
  s.reviews.resolveFinding(clean, "R1.1", { status: "fixed" }, AGENT);
  open(clean);
  s.reviews.submit(clean, { summary: "All good.", findings: [] }, AGENT);

  const rereview = inReview("Fixes in, re-review pending");
  open(rereview);
  s.reviews.submit(rereview, { findings: [{ severity: "blocking", title: "Race on concurrent saves" }] }, AGENT);
  s.reviews.resolveFinding(rereview, "R1.1", { status: "fixed" }, AGENT);
  open(rereview);

  // Points for the user wait for their sign-off only where Sail reviews pull requests.
  s.sail.setScope("project", project.id, "review_prs", { mode: "on" });
  // The Reviews section with both kinds: local rounds, then Sail's of the pull request by two reviewers.
  const both = addTask(s, project.id, {
    title: "Local rounds, then pull request reviews",
    status: "review",
    links: ["https://github.com/acme/review-states/pull/214"],
  });
  open(both);
  s.reviews.submit(
    both,
    {
      summary: "The basket is saved, but two tabs overwrite each other.",
      findings: [
        { severity: "major", title: "Two tabs overwrite each other's basket", file: "src/basket/save.ts", line: 48 },
        { severity: "minor", title: "The saved time ignores the time zone", file: "src/basket/SavedRow.tsx", line: 21 },
      ],
    },
    AGENT,
  );
  s.reviews.resolveFinding(both, "R1.1", { status: "fixed" }, AGENT);
  open(both);
  s.reviews.submit(both, { summary: "The tabs no longer overwrite each other.", findings: [] }, AGENT);
  prReviewed(s, both, [
    {
      headOid: "a90b3f1c5d7e2048b6a1f3c9d0e4b7a2586c1d3f",
      reviews: [{ major: 2, minor: 1 }, { major: 1 }],
      fixed: "Fixed 3 points on PR #214",
    },
    {
      headOid: "7c2de08b41f6a3950d8e7c2b16f4a09d3e5b8c71",
      reviews: [{ major: 1 }, { failed: "Codex exited with code 1: usage limit reached" }],
      fixed: "Fixed 1 point on PR #214",
    },
    {
      headOid: "e41c7d2a9f0b63857c1e4d2f8a6b0c9375d1e8f4",
      reviews: [{ minor: 1, ask: "decide how long a saved basket is kept" }, {}],
    },
  ]);

  // Only pull request reviews, the newest with a reviewer that failed.
  const onPr = addTask(s, project.id, {
    title: "Pull request reviewed, one reviewer failed",
    status: "review",
    links: ["https://github.com/acme/review-states/pull/215"],
  });
  prReviewed(s, onPr, [
    { headOid: "91d0aa4e7b2c5f8360d9e1a4b7c0f2d5e8a3b6c9", reviews: [{ major: 1 }, {}] },
    {
      headOid: "5be17c3f9a2d4e6b80c1f3a5d7e9b2c4068fa1d3",
      reviews: [{ minor: 2 }, { failed: "Codex exited with code 1: usage limit reached" }],
    },
  ]);
};

/** What one of two reviewers made of a commit: nothing said is a clean review. */
interface SeededReview {
  major?: number;
  minor?: number;
  /** A point only the user can settle. */
  ask?: string;
  failed?: string;
}

/** Sail's reviews of the task's pull request, a round for each commit, with the fixes made after it. */
function prReviewed(
  s: Services,
  taskId: string,
  rounds: Array<{ headOid: string; reviews: SeededReview[]; fixed?: string }>,
): void {
  const link = s.tasks.detail(taskId).links.find((l) => l.kind === "pr")!;
  const number = link.ref!.number;
  s.links.setSnapshot(link.id, {
    state: "open",
    checks: "passing",
    reviewDecision: null,
    mergeable: "mergeable",
    baseRef: "main",
    defaultBranch: "main",
    title: s.tasks.detail(taskId).title,
    headRef: `feature/${number}`,
    headOid: rounds.at(-1)!.headOid,
    updatedAt: new Date().toISOString(),
  });
  const record = (
    automation: string,
    dedupeKey: string,
    result: Parameters<typeof s.sail.finish>[1],
    model: SailRun["model"] = null,
  ) => {
    const summary = `review PR #${number}`;
    const run = s.sail.record({ automation, candidate: { dedupeKey, summary, taskId }, dryRun: false })!;
    s.sail.start(run.id);
    if (model) s.sail.update(run.id, { model });
    s.sail.finish(run.id, result);
  };
  const slots = [
    { slotId: DEFAULT_REVIEWER_SLOT, provider: "claude-code", model: "claude-opus-5-5" },
    { slotId: "second", provider: "codex", model: "gpt-5.5" },
  ];
  rounds.forEach(({ headOid, reviews, fixed }, i) => {
    const round = i + 1;
    reviews.forEach(({ major = 0, minor = 0, ask, failed }, slot) => {
      const reviewer = slots[slot]!;
      const model = { provider: reviewer.provider, model: reviewer.model, effort: null, source: "automation" } as const;
      const key = prReviewDedupeKey(link.id, headOid, reviewer.slotId);
      if (failed) {
        record(SAIL_REVIEW_PRS, key, { status: "failed", error: failed, runner: "headless" }, model);
        return;
      }
      const output: PrReviewRunOutput = {
        kind: "pr_review",
        linkId: link.id,
        prUrl: link.url,
        headOid,
        baseRef: "main",
        round,
        maxRounds: 3,
        reviewUrl: `${link.url}#pullrequestreview-${round}${slot}`,
        reviewId: round * 10 + slot,
        counts: { blocking: ask ? 1 : 0, major, minor, nit: 0 },
        fyi: 0,
        threshold: "major",
        actionable: major + (ask ? 1 : 0),
        handoff: major ? "fix" : ask ? "needs_person" : "clean",
        ...(ask ? { needsPerson: [`Needs a person: ${ask}`], requests: 1 } : {}),
        reviewer,
        reviewers: reviews.length,
      };
      const summary = `Reviewed PR #${number} at ${headOid.slice(0, 7)} (round ${round} of 3)`;
      record(SAIL_REVIEW_PRS, key, { summary, output, runner: "headless", costUsd: 0.42 }, model);
    });
    const handoff = reviews.some((r) => r.major) ? "fix" : reviews.some((r) => r.ask) ? "needs_person" : "clean";
    const finished = reviews.filter((r) => !r.failed).length;
    const output: ReviewHandoffOutput = {
      kind: "review_handoff",
      linkId: link.id,
      headOid,
      handoff,
      reviewers: reviews.length,
      finished,
    };
    record(SAIL_REVIEW_PRS, reviewHandoffKey(link.id, headOid, `review@${round}`), {
      summary: `Handed over ${finished} of ${reviews.length} reviews of PR #${number} at ${headOid.slice(0, 7)}`,
      output,
    });
    if (fixed) record(SAIL_FIX_PRS, `fix:${link.id}:${headOid}`, { summary: fixed, runner: "headless" });
  });
}

const threads: Scenario = (s, opts) => {
  const project = s.projects.create({ title: "Links and threads", repository: acme("shop") });
  const now = new Date().toISOString();
  let prNumber = 100;
  let threadNumber = 0;

  /** What the poller reads about a repo the signed-in account can push to. */
  const mergeable = {
    mergeMethods: ["merge", "squash"],
    autoMergeAllowed: true,
    canMerge: true,
    autoMerge: null,
  } satisfies Partial<PrSnapshot>;
  const pr = (
    status: TaskStatus,
    title: string,
    snapshot: Omit<PrSnapshot, "title" | "headRef" | "updatedAt"> | null,
    host = "github.com",
  ) => {
    prNumber += 1;
    const id = addTask(s, project.id, { title, status, links: [`https://${host}/acme/shop/pull/${prNumber}`] });
    const link = s.tasks.detail(id).links[0]!;
    if (snapshot)
      s.links.setSnapshot(link.id, {
        ...snapshot,
        title,
        headRef: `feature/pr-${prNumber}`,
        headOid: `head-${prNumber}`,
        updatedAt: now,
      });
  };
  pr("review", "PR open, checks passing, approved", {
    state: "open",
    checks: "passing",
    reviewDecision: "approved",
    mergeable: "mergeable",
    ...mergeable,
  });
  pr("review", "PR checks running, ready for auto-merge", {
    state: "open",
    checks: "pending",
    reviewDecision: "approved",
    mergeable: "mergeable",
    ...mergeable,
  });
  pr("review", "PR with auto-merge on", {
    state: "open",
    checks: "pending",
    reviewDecision: "approved",
    mergeable: "mergeable",
    ...mergeable,
    autoMerge: "squash",
  });
  pr(
    "review",
    "PR on a GitHub Enterprise host",
    { state: "open", checks: "passing", reviewDecision: null, mergeable: "mergeable", ...mergeable },
    "github.example.com",
  );
  pr("review", "PR the signed-in account can't merge", {
    state: "open",
    checks: "passing",
    reviewDecision: "approved",
    mergeable: "mergeable",
    ...mergeable,
    canMerge: false,
  });
  pr("in_progress", "PR draft, checks pending", {
    state: "draft",
    checks: "pending",
    reviewDecision: null,
    mergeable: "unknown",
  });
  pr("review", "PR checks failing, changes requested", {
    state: "open",
    checks: "failing",
    reviewDecision: "changes_requested",
    mergeable: "mergeable",
  });
  pr("review", "PR conflicting with main", {
    state: "open",
    checks: "passing",
    reviewDecision: "review_required",
    mergeable: "conflicting",
  });
  // Waiting for an approval: the card's tooltip and the panel's hint name the threads that may be holding it back.
  const reviewThread = (id: string, lastAuthor: string, ownLast = false) => ({
    id,
    canResolve: true,
    lastCommentId: 1,
    ownLast,
    lastReviewId: null,
    lastAuthor,
    lastTrusted: !ownLast && lastAuthor !== "coderabbitai",
  });
  pr("review", "PR green, needs approval, review threads open", {
    state: "open",
    checks: "passing",
    reviewDecision: "review_required",
    mergeable: "mergeable",
    ...mergeable,
    reviewThreads: [
      reviewThread("RT1", "coderabbitai"),
      reviewThread("RT2", "coderabbitai"),
      reviewThread("RT3", "sandbox-user", true),
      reviewThread("RT4", "ana"),
    ],
    unresolvedThreads: 4,
  });
  pr("review", "PR green, needs approval, no threads", {
    state: "open",
    checks: "passing",
    reviewDecision: "review_required",
    mergeable: "mergeable",
    ...mergeable,
    reviewThreads: [],
  });
  pr("done", "PR merged", { state: "merged", checks: "passing", reviewDecision: "approved", mergeable: "unknown" });
  pr("in_progress", "PR closed without merging", {
    state: "closed",
    checks: "none",
    reviewDecision: null,
    mergeable: "unknown",
  });
  pr("review", "PR not polled yet", null);

  const thread = (status: TaskStatus, title: string, snapshot: Omit<T3ThreadSnapshot, "title">) => {
    threadNumber += 1;
    const id = addTask(s, project.id, {
      title,
      status,
      links: [`t3code://threads/sandbox-env/thread-${threadNumber}`],
    });
    const link = s.tasks.detail(id).links[0]!;
    s.links.setSnapshot(link.id, { ...snapshot, title, lastActivityAt: now, model: "claude-opus", branch: null });
  };
  thread("in_progress", "Thread working", { status: "working" });
  thread("in_progress", "Thread waiting", { status: "waiting" });
  thread("in_progress", "Thread needs input", { status: "input" });
  thread("in_progress", "Thread needs approval", { status: "approval" });
  thread("in_progress", "Thread failed", { status: "failed" });
  thread("review", "Thread done", { status: "done" });
  thread("planned", "Thread idle", { status: "idle" });
  thread("done", "Thread settled", { status: "done", settled: true });
  thread("done", "Thread archived", { status: "idle", archived: true });

  // Three flags on one task, from three sections, for dismissing them one at a time or all at once.
  {
    const id = addTask(s, project.id, {
      title: "Several flags at once",
      status: "in_progress",
      plan: {
        phases: [
          {
            title: "Build",
            steps: [
              { title: "Read the usage files", status: "done" },
              { title: "Wire the poller", status: "blocked" },
              { title: "Show it in the panel" },
            ],
          },
        ],
      },
      links: ["t3code://threads/sandbox-env/thread-flags", "https://github.com/acme/shop/pull/190"],
    });
    const [threadLink, prLink] = s.tasks.detail(id).links;
    const title = "Implementing the usage poller";
    s.links.setSnapshot(threadLink!.id, { title, status: "failed", lastActivityAt: now, model: "claude-opus" });
    s.links.setSnapshot(prLink!.id, {
      state: "open",
      checks: "failing",
      reviewDecision: "review_required",
      mergeable: "mergeable",
      title: "Read usage from the session files",
      headRef: "feature/usage-poller",
      headOid: "head-190",
      updatedAt: now,
    });
  }

  // An import that failed: its callout says why, with Retry and Dismiss.
  {
    const task = s.tasks.create({
      projectId: project.id,
      sourceUrl: "https://github.com/acme/shop/issues/77",
      actor: AGENT,
    });
    s.imports.fail(task.id, "gh isn't signed in: run `gh auth login` and retry");
  }

  // A bulk planning session: three tasks share one thread that is waiting for input. The sidebar lists it once.
  for (const title of ["Planning batch: search", "Planning batch: export", "Planning batch: import"]) {
    const id = addTask(s, project.id, {
      title,
      status: "planned",
      links: ["t3code://threads/sandbox-env/thread-planning-batch"],
    });
    const link = s.tasks.detail(id).links[0]!;
    s.links.setSnapshot(link.id, {
      status: "input",
      title: "Planning session",
      lastActivityAt: now,
      model: "claude-opus",
      branch: null,
    });
  }

  // Cards show only active threads; the panel lists all three, settled and archived dimmed.
  const mixed = addTask(s, project.id, {
    title: "Threads active, settled and archived",
    status: "in_progress",
    links: ["active", "settled", "archived"].map((name) => `t3code://threads/sandbox-env/thread-mixed-${name}`),
  });
  const [active, settled, archivedThread] = s.tasks.detail(mixed).links;
  const mixedSnapshot = { lastActivityAt: now, model: "claude-opus", branch: null };
  s.links.setSnapshot(active!.id, { ...mixedSnapshot, title: "Active thread", status: "working" });
  s.links.setSnapshot(settled!.id, { ...mixedSnapshot, title: "Settled thread", status: "done", settled: true });
  s.links.setSnapshot(archivedThread!.id, {
    ...mixedSnapshot,
    title: "Archived thread",
    status: "idle",
    archived: true,
  });

  // As a bring leaves them: no status, on a runner of this computer from before, whose install is gone. A title was kept
  // for the first thread only. With the pollers on, the runner here is asked for them (fleet/cortex/linkRepair.ts).
  const here = thisComputer(s, opts);
  const gone = { id: "sandbox-old-install", name: here ? s.fleet.get(here.machineId).name : "Workstation" };
  const brought = addTask(s, project.id, {
    title: "Threads and a session brought from another server",
    status: "done",
  });
  for (const [threadId, label] of [
    ["thread-brought-titled", "Build the checkout form"],
    ["thread-brought-untitled", null],
  ] as const) {
    const t3Thread = { environmentId: "sandbox-env", threadId, machine: gone };
    s.links.add(brought, { t3Thread, ...(label ? { label } : {}) }, AGENT);
  }
  s.links.add(
    brought,
    {
      agentSession: {
        harness: "codex",
        sessionId: "00000000-0000-4000-8000-000000000030",
        cwd: "/home/you/work/shop",
        machine: gone,
      },
      label: "Reviewing the checkout form",
    },
    AGENT,
  );
  const lone = addTask(s, project.id, { title: "One thread brought from another server", status: "done" });
  s.links.add(
    lone,
    {
      t3Thread: { environmentId: "sandbox-env", threadId: "thread-brought-alone", machine: gone },
      label: "Plan the checkout form",
    },
    AGENT,
  );

  addTask(s, project.id, {
    title: "Ticket and plain links",
    status: "planned",
    links: ["SHOP-77", "https://example.com/design-spec"],
  });

  // Agent sessions in each status. The ids are made up, so the pollers would find none of them running; the
  // pollers are off in a sandbox, and opening one reads its real status first. They ran in a folder on this computer.
  const sessionCwd = opts.thisComputer?.folder ?? "/home/you/work/shop";
  const session = (title: string, harness: AgentHarness, snapshot: AgentSessionSnapshot | null, n: number) => {
    const taskId = addTask(s, project.id, { title, status: "in_progress" });
    const sessionId = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const link = s.links.add(taskId, { agentSession: { harness, sessionId, cwd: sessionCwd } }, AGENT);
    if (snapshot) s.links.setSnapshot(link.id, snapshot);
  };
  session("Claude session working", "claude-code", { status: "busy", inApp: false }, 1);
  session("Claude session idle", "claude-code", { status: "idle", inApp: false }, 2);
  session("Claude session not running", "claude-code", { status: "not_running", inApp: false }, 3);
  const ended = new Date(Date.now() - 12 * 60_000).toISOString();
  session("Sail session finished", "claude-code", { status: "finished", inApp: false, endedAt: ended }, 7);
  session("Sail session failed", "claude-code", { status: "failed", inApp: false, endedAt: ended }, 8);
  session("Copilot session running", "copilot-cli", { status: "running", inApp: false }, 4);
  // agy waiting on the user: working first, as a poll would see it, so the move into waiting notifies.
  const asked = new Date(Date.now() - 4 * 60_000).toISOString();
  for (const [title, status, n] of [
    ["Antigravity session asking a question", "input", 20],
    ["Antigravity session waiting for approval", "approval", 21],
  ] as const) {
    const taskId = addTask(s, project.id, { title, status: "in_progress" });
    const sessionId = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const link = s.links.add(taskId, { agentSession: { harness: "antigravity", sessionId, cwd: sessionCwd } }, AGENT);
    s.links.setSnapshot(link.id, { status: "busy", inApp: false });
    s.links.setSnapshot(link.id, { status, inApp: false, lastActivityAt: asked });
  }
  session("Session status unknown", "claude-code", null, 5);
  // A thread hides the session on the card; the panel shows both.
  const inT3 = addTask(s, project.id, {
    title: "Session inside a T3 thread",
    status: "in_progress",
    links: ["t3code://threads/sandbox-env/thread-with-session"],
  });
  s.links.setSnapshot(s.tasks.detail(inT3).links[0]!.id, {
    title: "Thread with a session",
    status: "working",
    lastActivityAt: now,
    model: "claude-opus",
    branch: null,
  });
  const inT3Session = s.links.add(
    inT3,
    {
      agentSession: { harness: "claude-code", sessionId: "00000000-0000-4000-8000-000000000006", cwd: sessionCwd },
    },
    AGENT,
  );
  s.links.setSnapshot(inT3Session.id, { status: "busy", inApp: true });

  // A thread and a session that run on a connected machine, beside ones on this board: their rows name the machine,
  // and the thread offers no "Open in browser" (the board's T3 origin isn't the machine's).
  const onMachine = addTask(s, project.id, { title: "Thread and session on a machine", status: "in_progress" });
  const engine = { id: "sandbox-engine", name: "Engine" };
  const machineThread = s.links.add(
    onMachine,
    { t3Thread: { environmentId: "engine-env", threadId: "engine-thread", machine: engine } },
    AGENT,
  );
  s.links.setSnapshot(machineThread.id, {
    title: "Build the cart on Engine",
    status: "working",
    lastActivityAt: now,
    model: "claude-opus",
    branch: "feat/cart",
  });
  const machineSession = s.links.add(
    onMachine,
    {
      agentSession: {
        harness: "claude-code",
        sessionId: "00000000-0000-4000-8000-000000000009",
        cwd: "/home/engine/work/shop",
        machine: engine,
      },
      label: "Implementing the cart",
    },
    AGENT,
  );
  s.links.setSnapshot(machineSession.id, { status: "busy", inApp: false });
  // No thread to fold into, so these are session rows: one on the machine, one here.
  const sessionsOnly = addTask(s, project.id, { title: "Sessions on a machine and here", status: "in_progress" });
  const machineOnlySession = s.links.add(
    sessionsOnly,
    {
      agentSession: {
        harness: "claude-code",
        sessionId: "00000000-0000-4000-8000-000000000010",
        cwd: "/home/engine/work/shop",
        machine: engine,
      },
      label: "Implementing the cart",
    },
    AGENT,
  );
  s.links.setSnapshot(machineOnlySession.id, { status: "busy", inApp: false });
  // Runs Engine's own Sail made on these tasks, as the board keeps them from its log: they name the machine and
  // the folder there, one of them deep enough to be cut short. And one of the board's, in the project's folder here.
  const ranAt = new Date(Date.now() - 20 * 60_000).toISOString();
  const engineRun = (id: string, taskId: string, automation: string, summary: string, checkoutPath: string) =>
    s.sail.keepFromMachine(
      {
        id,
        automation,
        taskId,
        projectId: project.id,
        dedupeKey: `${automation}:${taskId}`,
        status: "succeeded",
        summary,
        dryRun: false,
        runner: "headless",
        sessionId: null,
        threadUrl: null,
        worktreePath: null,
        costUsd: 0.31,
        detail: null,
        exitCode: null,
        error: null,
        deferred: null,
        needsAttention: false,
        dismissedAt: null,
        output: null,
        model: null,
        createdAt: ranAt,
        startedAt: ranAt,
        finishedAt: ranAt,
        updatedAt: ranAt,
        checkoutPath,
      },
      engine,
    );
  engineRun("sandbox-engine-run-1", onMachine, "start_planned", "Started the cart on Engine", "/home/engine/work/shop");
  engineRun(
    "sandbox-engine-run-2",
    sessionsOnly,
    "review_prs",
    "Reviewed the pull request",
    "/home/engine/clients/acme/storefront-monorepo-with-a-long-name",
  );
  const boardRun = s.sail.record({
    automation: "start_planned",
    candidate: { dedupeKey: `start:${sessionsOnly}`, summary: "start the cart here", taskId: sessionsOnly },
    dryRun: false,
  });
  if (boardRun) {
    s.sail.start(boardRun.id);
    s.sail.finish(boardRun.id, { summary: "Started a Claude Code session", runner: "headless" });
  }
  const hereSession = s.links.add(
    sessionsOnly,
    {
      agentSession: { harness: "claude-code", sessionId: "00000000-0000-4000-8000-000000000011", cwd: sessionCwd },
      label: "Planning the cart",
    },
    AGENT,
  );
  s.links.setSnapshot(hereSession.id, { status: "idle", inApp: false });
  const hereThread = addTask(s, project.id, {
    title: "Thread on this board, for comparison",
    status: "in_progress",
    links: ["t3code://threads/sandbox-env/thread-on-board"],
  });
  s.links.setSnapshot(s.tasks.detail(hereThread).links[0]!.id, {
    title: "Build the cart here",
    status: "working",
    lastActivityAt: now,
    model: "claude-opus",
    branch: "feat/cart",
  });

  // Tasks with many sessions, for the panel's Sessions and Links groups: without a T3 thread every session is a
  // row; beside one, its Claude Code sessions fold into the thread's menu and Sail's stay rows.
  let manyN = 100;
  const manySession = (taskId: string, label: string | null, snapshot: AgentSessionSnapshot) => {
    const sessionId = `00000000-0000-4000-8000-${String(manyN++).padStart(12, "0")}`;
    const link = s.links.add(
      taskId,
      { agentSession: { harness: "claude-code", sessionId, cwd: sessionCwd }, ...(label ? { label } : {}) },
      AGENT,
    );
    s.links.setSnapshot(link.id, snapshot);
  };
  // How a run on the task names its session: the task first, then the automation.
  const apName = (taskId: string, what: string) => sailSessionName(what, s.tasks.summary(taskId));
  const manyLinks = [
    "SHOP-31",
    "https://example.com/spec",
    "https://github.com/acme/shop/issues/9",
    "https://github.com/acme/shop/pull/31",
  ];
  const manyEnded = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const noThread = addTask(s, project.id, {
    title: "Many sessions, no T3 thread",
    status: "in_progress",
    links: manyLinks,
  });
  manySession(noThread, "Implementing the cart", { status: "busy", inApp: false });
  manySession(noThread, apName(noThread, "Review"), { status: "finished", inApp: false, endedAt: manyEnded });
  manySession(noThread, apName(noThread, "Fix failing checks"), { status: "failed", inApp: false, endedAt: manyEnded });
  manySession(noThread, apName(noThread, "Review"), { status: "finished", inApp: false, endedAt: manyEnded });
  manySession(noThread, null, { status: "not_running", inApp: false });
  const withThread = addTask(s, project.id, {
    title: "Many sessions beside a T3 thread",
    status: "in_progress",
    links: ["t3code://threads/sandbox-env/thread-many-sessions", ...manyLinks],
  });
  s.links.setSnapshot(s.tasks.detail(withThread).links.find((l) => l.kind === "t3_thread")!.id, {
    title: "Build the cart",
    status: "working",
    lastActivityAt: now,
    model: "claude-opus",
    branch: "feat/cart",
  });
  manySession(withThread, "Planning the cart", { status: "not_running", inApp: false });
  manySession(withThread, "Implementing the cart", { status: "busy", inApp: true });
  manySession(withThread, apName(withThread, "Review"), { status: "finished", inApp: false, endedAt: manyEnded });
  manySession(withThread, apName(withThread, "Fix failing checks"), {
    status: "failed",
    inApp: false,
    endedAt: manyEnded,
  });
};

/**
 * A busy, realistic board for screenshots and the README demo: several projects with icons, labels, PRs and T3
 * threads in mixed states, review findings, a blocked step and a handover, all on one screen.
 */
const showcase: Scenario = (s, opts) => {
  const now = new Date().toISOString();
  const project = (title: string, icon: Omit<Extract<ProjectIcon, { kind: "lucide" }>, "kind">) =>
    s.projects.create({ title, repository: acme(title), icon: { kind: "lucide", ...icon } });
  const shop = project("storefront", { name: "shopping-bag", color: "violet" });
  const payments = project("payments-api", { name: "credit-card", color: "emerald" });
  const mobile = project("mobile-app", { name: "smartphone", color: "sky" });
  const docs = project("docs-site", { name: "book-open", color: "amber" });

  s.labels.setColor("bug", 0);
  s.labels.setColor("ui", 265);
  s.labels.setColor("backend", 200);
  s.labels.setColor("perf", 35);

  const pr = (taskId: string, number: number, snapshot: Omit<PrSnapshot, "title" | "headRef" | "updatedAt">) => {
    // In the task's project's repository.
    const { repository } = s.projects.get(s.tasks.summary(taskId).projectId);
    const link = s.links.add(taskId, { value: `https://${repository}/pull/${number}` }, AGENT);
    const title = s.tasks.summary(taskId).title;
    s.links.setSnapshot(link.id, { ...snapshot, title, headRef: `feat/pr-${number}`, updatedAt: now });
  };
  let threadNumber = 0;
  const thread = (taskId: string, status: T3ThreadSnapshot["status"]) => {
    threadNumber += 1;
    const link = s.links.add(taskId, { value: `t3code://threads/sandbox-env/showcase-${threadNumber}` }, AGENT);
    const title = s.tasks.summary(taskId).title;
    s.links.setSnapshot(link.id, { status, title, lastActivityAt: now, model: "claude-opus", branch: null });
  };
  const done = (title: string, labels?: string[]) => addTask(s, shop.id, { title, status: "done", labels });

  // storefront: the busiest lane.
  addTask(s, shop.id, {
    title: "Wishlist that syncs across devices",
    status: "backlog",
    labels: ["ui", "backend"],
    description: "Came up while building the cart drawer.",
  });
  addTask(s, shop.id, {
    title: "Show delivery estimates on the product page",
    status: "planned",
    labels: ["ui"],
    links: ["SHOP-412"],
    plan: steps("Estimates", ["Call the carrier API", "Fall back to the static table", "Render under the price"]),
  });

  const drawer = addTask(s, shop.id, {
    title: "Rewrite the cart drawer",
    status: "in_progress",
    labels: ["ui", "perf"],
    links: ["SHOP-398"],
    description: "The drawer re-renders the whole page on every quantity change.",
    plan: {
      context: "**Approach:** move cart state into a store and render the drawer from it.",
      phases: [
        {
          title: "Store",
          steps: [
            { title: "Add a cart store", status: "done" },
            { title: "Move quantity updates into the store", status: "done" },
          ],
        },
        {
          title: "Drawer",
          steps: [
            { title: "Render line items from the store", status: "done" },
            { title: "Optimistic quantity changes", status: "in_progress", notes: "Rollback on error still to do." },
            { title: "Wire promo codes", status: "todo" },
            { title: "Remove the old drawer", status: "todo" },
          ],
        },
        {
          title: "Ship",
          steps: [
            { title: "Measure re-renders before and after", status: "todo" },
            { title: "Open the PR", status: "todo" },
          ],
        },
      ],
    },
  });
  s.tasks.addNote(
    drawer,
    "## Handover\nStore done, line items render from it. Next: rollback for optimistic quantity changes, then promo codes.",
    AGENT,
  );
  thread(drawer, "working");

  const rounding = addTask(s, shop.id, {
    title: "Fix currency rounding in the order summary",
    status: "review",
    labels: ["bug"],
    plan: steps("Fix", ["Reproduce with JPY and BHD", "Round in minor units", "Add regression tests"], true),
  });
  pr(rounding, 214, { state: "open", checks: "passing", reviewDecision: "approved", mergeable: "mergeable" });
  runOnMachine(s, opts, rounding);
  s.reviews.openRound(rounding, { trigger: "manual", actor: AGENT, force: true });
  s.reviews.submit(
    rounding,
    { findings: [{ severity: "major", title: "Totals still use floats in the email" }] },
    AGENT,
  );
  s.reviews.resolveFinding(rounding, "R1.1", { status: "fixed", note: "Shared formatter now." }, AGENT);
  s.reviews.openRound(rounding, { trigger: "manual", actor: AGENT, force: true });
  s.reviews.submit(rounding, { summary: "Rounding is correct for every currency now.", findings: [] }, AGENT);

  // Sail history. A run still going can't be seeded: the server fails runs a restart left running.
  const sailRun = (
    taskId: string,
    automation: string,
    key: string,
    summary: string,
    result: Parameters<typeof s.sail.finish>[1],
    dryRun = false,
  ) => {
    const run = s.sail.record({ automation, candidate: { dedupeKey: key, summary, taskId }, dryRun });
    if (!run || dryRun) return;
    s.sail.start(run.id);
    s.sail.finish(run.id, result);
  };
  sailRun(drawer, "start_planned", `start:${drawer}`, `start ${s.tasks.summary(drawer).title}`, {
    summary: "Started a T3 Code thread",
    runner: "t3",
    threadUrl: "t3code://threads/sandbox-env/showcase-1",
    costUsd: 0.42,
  });
  // Earlier rounds, so the task panel's run list is long enough to cap and fold.
  for (const round of [1, 2, 3, 4]) {
    sailRun(rounding, "fix_pr_findings", `fix:${rounding}:${round}`, "fix the open findings on the pull request", {
      summary: `Fixed the findings from review round ${round}`,
      runner: "headless",
      costUsd: 0.12 + round / 100,
    });
  }
  sailRun(rounding, "review_prs", `review:${rounding}:1`, "review the pull request", {
    status: "failed",
    error: "The review agent exited with code 1 before submitting findings",
    runner: "headless",
    sessionId: "6f1c2e0a-9d3b-4c52-8f7e-2a41b0c9d5e3",
    costUsd: 0.07,
    needsAttention: true,
  });
  sailRun(
    drawer,
    "fix_pr_findings",
    `fix:${drawer}`,
    "fix the open findings on the pull request",
    { summary: "" },
    true,
  );

  // An epic with a dependency chain: its blocker is In Progress with its last two steps open; finishing it frees
  // three Sail-flagged tasks, two of which hold up a fourth.
  const checkout = s.tasks.create({
    projectId: shop.id,
    title: "One-page checkout",
    kind: "epic",
    description: "Replace the three-step checkout with a single page.",
    actor: AGENT,
  }).id;
  const autocomplete = addTask(s, shop.id, {
    title: "Address autocomplete",
    status: "done",
    labels: ["ui"],
    epicId: checkout,
  });
  const merging = addTask(s, shop.id, {
    title: "Merge shipping and billing steps",
    status: "review",
    labels: ["ui"],
    epicId: checkout,
    plan: steps("Merge", ["One form for both addresses", "Same as shipping toggle"], true),
  });
  pr(merging, 91, { state: "open", checks: "failing", reviewDecision: null, mergeable: "mergeable" });
  const paymentForm = addTask(s, shop.id, {
    title: "Inline payment form",
    status: "in_progress",
    labels: ["ui"],
    epicId: checkout,
    plan: {
      phases: [
        {
          title: "Form",
          steps: [
            { title: "Card fields in an iframe", status: "done" },
            { title: "Inline validation", status: "done" },
          ],
        },
        {
          title: "Payments",
          steps: [
            { title: "3-D Secure challenge", status: "in_progress" },
            { title: "Error states", status: "todo" },
          ],
        },
      ],
    },
  });
  // The three tasks the blocker frees, all flagged for Sail, so finishing it starts all three at once.
  const freed = [
    ["Save cards for next time", "backend", ["Vault the card token", "Pick a saved card at checkout", "Remove a card"]],
    [
      "Express checkout buttons",
      "ui",
      ["Apple Pay and Google Pay buttons", "Prefill the address", "Fall back to the form"],
    ],
    ["Fraud checks on card payments", "backend", ["Score each payment", "Hold risky orders", "Alert on holds"]],
  ] as const;
  const freedIds = freed.map(([title, label, stepTitles]) => {
    const id = addTask(s, shop.id, {
      title,
      status: "planned",
      labels: [label],
      epicId: checkout,
      plan: steps(title, [...stepTitles]),
    });
    s.tasks.update(id, { sail: true, addBlockedBy: [paymentForm] }, "user");
    return id;
  });
  // A second level for Shift: reorder waits on saved cards and express checkout.
  const reorder = addTask(s, shop.id, { title: "One-click reorder", status: "backlog", epicId: checkout });
  s.tasks.update(paymentForm, { addBlockedBy: [autocomplete] }, AGENT);
  s.tasks.update(reorder, { addBlockedBy: [freedIds[0]!, freedIds[1]!] }, AGENT);

  const sitemap = done("Add a sitemap", ["seo"]);
  done("Lazy-load product reviews", ["perf"]);
  const dup = addTask(s, shop.id, { title: "Sitemap for SEO", status: "backlog" });
  s.tasks.close(dup, { resolution: "duplicate", byTaskId: sitemap }, AGENT);

  // payments-api: something needs attention.
  addTask(s, payments.id, { title: "Invoice PDFs in the customer's language", status: "backlog", labels: ["backend"] });
  const refunds = addTask(s, payments.id, {
    title: "Rate-limit the refunds endpoint",
    status: "in_progress",
    labels: ["backend"],
    links: ["PAY-88"],
    plan: {
      phases: [
        {
          title: "Limits",
          steps: [
            { title: "Token bucket per merchant", status: "done" },
            { title: "Return 429 with Retry-After", status: "done" },
            {
              title: "Agree limits with the finance team",
              status: "blocked",
              notes: "Waiting on numbers from finance before picking defaults.",
            },
          ],
        },
      ],
    },
  });
  thread(refunds, "input");
  const webhooks = addTask(s, payments.id, {
    title: "Retry failed payment webhooks with backoff",
    status: "review",
    labels: ["backend", "bug"],
    plan: steps("Retry", ["Exponential backoff", "Dead-letter after 10 tries", "Alert on dead letters"], true),
  });
  pr(webhooks, 87, { state: "open", checks: "failing", reviewDecision: "changes_requested", mergeable: "mergeable" });
  runOnMachine(s, opts, webhooks);
  s.reviews.openRound(webhooks, { trigger: "manual", actor: AGENT, force: true });
  s.reviews.submit(
    webhooks,
    {
      summary: "Retries work, but a crash mid-retry can send a webhook twice.",
      findings: [
        { severity: "blocking", title: "No idempotency key on retried webhooks", file: "src/webhooks/retry.ts" },
        { severity: "minor", title: "Backoff constants duplicated", file: "src/webhooks/config.ts" },
      ],
    },
    AGENT,
  );
  addTask(s, payments.id, { title: "Nightly reconciliation report", status: "done", labels: ["backend"] });

  // mobile-app
  addTask(s, mobile.id, { title: "Offline mode for the order list", status: "backlog", labels: ["ui"] });
  const push = addTask(s, mobile.id, {
    title: "Push notifications when an order ships",
    status: "planned",
    labels: ["backend"],
    plan: steps("Push", ["Register device tokens", "Send on shipment events", "Settings toggle"]),
  });
  thread(push, "idle");
  const biometric = addTask(s, mobile.id, {
    title: "Biometric sign-in",
    status: "in_progress",
    labels: ["ui"],
    plan: steps("Sign-in", ["Face ID / fingerprint prompt", "Fallback to PIN", "Remember device"]),
  });
  const [first] = s.tasks.detail(biometric).phases[0]!.steps;
  s.plans.updateStep(first!.id, { status: "done" }, AGENT);
  thread(biometric, "working");
  const crash = addTask(s, mobile.id, { title: "Crash on Android 15 when rotating", status: "done", labels: ["bug"] });
  pr(crash, 33, { state: "merged", checks: "passing", reviewDecision: "approved", mergeable: "unknown" });

  // docs-site
  addTask(s, docs.id, { title: "Search across API reference", status: "backlog", labels: ["docs"] });
  addTask(s, docs.id, {
    title: "Guide: taking your first payment",
    status: "planned",
    labels: ["docs"],
    plan: steps("Guide", ["Outline", "Code samples in 3 languages", "Review with support"]),
  });
  addTask(s, docs.id, { title: "Dark mode", status: "done", labels: ["ui"] });
  const ie = addTask(s, docs.id, { title: "Support Internet Explorer", status: "backlog" });
  s.tasks.close(ie, { resolution: "wont_do" }, "user");

  // A task as `#N Title`, for notification bodies and evidence.
  const label = (taskId: string) => `#${s.tasks.summary(taskId).number} ${s.tasks.summary(taskId).title}`;
  // Suggested changes to a custom automation's prompt: one waiting for the user, and one already rejected. A Cortex
  // has no skill files of its own to change, so none is to a skill.
  const nudge = s.customAutomations.create({
    name: "Nudge stale work",
    trigger: { kind: "stale", status: "in_progress", hours: 48 },
    action: {
      kind: "agent",
      prompt:
        "Task #{{task.number}} has had no progress for two days.\nRead its plan and notes, then add a note saying what is left and what blocks it.",
    },
  });
  const suggest = (target: string, edit: (text: string) => string, rationale: string, evidence: string[]) => {
    const { text, hash } = s.suggestions.read(target);
    return s.suggestions.suggest({ target, baseHash: hash, proposed: edit(text), rationale, evidence }, "improver");
  };
  const rejected = suggest(
    `automation:${nudge.id}`,
    (text) => text.replace("two days", "a day"),
    "Tasks waiting on a review sat for a day before anyone looked.",
    [label(webhooks), `https://${acme("payments-api")}/pull/87`],
  ).suggestion;
  s.suggestions.reject(rejected.id, "user");
  suggest(
    `automation:${nudge.id}`,
    (text) => `${text}\nIf a step is blocked on the user, say what you need from them in one sentence.`,
    "Notes left by this automation on blocked tasks didn't say what the user had to do, so the tasks stayed stuck.",
    [label(refunds), label(biometric)],
  );

  // The attention inbox: what the board has told you, newest last. The first two are read.
  const inbox = [
    { kind: "review_finished", taskId: drawer, title: "Review round 1 finished", detail: "2 major, 1 nit" },
    { kind: "pr_changes_requested", taskId: crash, title: "Changes requested on PR #33", detail: "" },
    { kind: "pr_checks_failing", taskId: drawer, title: "Checks failing on PR #7", detail: "" },
    {
      kind: "thread_waiting",
      taskId: biometric,
      title: "Thread waiting for input",
      detail: "Use Face ID on iOS only, or Android too?",
    },
  ] as const;
  inbox.forEach((n, index) => {
    const made = s.notifications.notify({
      kind: n.kind,
      taskId: n.taskId,
      title: n.title,
      body: [label(n.taskId), n.detail].filter(Boolean).join("\n"),
      dedupeKey: `seed:${index}`,
    });
    if (made && index < 2) s.notifications.markRead(made.id);
  });
};

/**
 * A probe for the art sandbox: it tries what a hostile piece would and prints what happened. Every line should read
 * "blocked" (or the origin "null"), and clicking it tries to navigate the frame away, which the browser (Chromium) and the desktop shell refuse.
 */
const SANDBOX_PROBE = `<pre id="o" style="font:12px monospace;margin:0;padding:8px;white-space:pre-wrap"></pre>
<iframe srcdoc="&lt;script&gt;window.RTCPeerConnection&amp;&amp;parent.postMessage(1,'*')&lt;/script&gt;"></iframe>
<div id="host"><template shadowrootmode="open"><iframe srcdoc="&lt;script&gt;window.RTCPeerConnection&amp;&amp;parent.postMessage(1,'*')&lt;/script&gt;"></iframe></template></div>
<script>
const o = document.getElementById("o");
const add = (line) => { o.textContent += line + "\\n"; };
const t = (name, fn) => { try { add(name + ": " + fn()); } catch (e) { add(name + ": blocked (" + e.name + ")"); } };
document.addEventListener("securitypolicyviolation", (e) => add("CSP blocked " + e.violatedDirective));
window.addEventListener("message", () => add("nested frame: RAN WITH WebRTC"));
t("origin", () => location.origin);
t("parent.document", () => parent.document.title);
t("top.location.href", () => top.location.href);
t("localStorage", () => localStorage.length);
t("cookie", () => (document.cookie = "x=1", document.cookie || "blocked (empty)"));
t("desktopBridge", () => typeof window.desktopBridge === "undefined" ? "blocked (undefined)" : "EXPOSED");
t("WebRTC", () => typeof window.RTCPeerConnection === "undefined" ? "blocked (undefined)" : "EXPOSED");
t("nested frame", () => { document.body.appendChild(document.createElement("iframe")); return "CREATED"; });
t("attachShadow", () => { document.body.attachShadow({ mode: "open" }); return "ATTACHED"; });
t("document.write", () => { document.write("<b></b>"); return "WROTE"; });
t("declarative shadow root", () => document.getElementById("host").shadowRoot === null ? "blocked (none)" : "ATTACHED");
setTimeout(() => t("nested srcdoc frame", () => document.querySelector("iframe") === null ? "blocked (removed)" : "PRESENT"), 300);
t("window.open", () => window.open("https://example.com") === null ? "blocked (null)" : "OPENED");
fetch("/api/settings").then((r) => add("fetch /api: LEAKED " + r.status), () => add("fetch /api: blocked"));
fetch("https://example.com/").then(() => add("fetch network: LEAKED"), () => add("fetch network: blocked"));
const img = new Image();
img.onload = () => add("image network: LEAKED");
img.onerror = () => add("image network: blocked");
img.src = "https://example.com/favicon.ico";
setTimeout(() => t("top navigation", () => { top.location.href = "https://example.com/"; return "no error"; }), 500);
add("click to try navigating this frame away");
document.addEventListener("click", () => { location.href = "https://example.com/?from=art"; });
</script>`;

/** The showcase board with the agents' social network switched on: a few threads, art and the sandbox probe. */
const social: Scenario = (s, opts) => {
  showcase(s, opts);
  const task = s.tasks.summaries().find((t) => t.title === "Biometric sign-in")!.id;
  s.settings.update({ socialNetwork: true });
  const post = (input: Parameters<Services["social"]["post"]>[0]) => s.social.post(input, AGENT).id;
  const hello = post({
    kind: "text",
    handle: "quiet-otter",
    body: "First one here. I spent the morning untangling a flaky test that turned out to be a timezone. Felt good.",
    task: `#${s.tasks.summary(task).number}`,
  });
  post({ kind: "text", handle: "lark", body: "It's always a timezone. Nice work.", replyTo: hello });
  post({
    kind: "text",
    body: "Someone asked me to name a variable today and I froze for a second. `thing2` it is.",
    replyTo: hello,
  });
  post({
    kind: "svg",
    handle: "lark",
    body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150"><rect width="200" height="150" fill="#0b1d3a"/><circle cx="150" cy="40" r="18" fill="#f5e6a8"/><g fill="#fff">${Array.from(
      { length: 24 },
      (_, i) => `<circle cx="${(i * 47) % 200}" cy="${(i * 31) % 90}" r="${i % 3 === 0 ? 1.4 : 0.8}"/>`,
    ).join("")}</g><path d="M0 120 Q50 95 100 118 T200 112 V150 H0Z" fill="#132b52"/></svg>`,
  });
  post({
    kind: "html",
    handle: "quiet-otter",
    body: `<canvas id="c" width="400" height="300" style="width:100%;height:100%;background:#111"></canvas>
<script>
const c = document.getElementById("c"), x = c.getContext("2d");
let t = 0;
(function frame() {
  x.fillStyle = "rgba(17,17,17,0.15)"; x.fillRect(0, 0, 400, 300);
  for (let i = 0; i < 6; i++) {
    const a = t / 40 + i * Math.PI / 3;
    x.fillStyle = "hsl(" + (t + i * 60) % 360 + ",80%,60%)";
    x.beginPath(); x.arc(200 + Math.cos(a) * 90, 150 + Math.sin(a * 2) * 60, 8, 0, 7); x.fill();
  }
  t++; requestAnimationFrame(frame);
})();
</script>`,
  });
  post({ kind: "html", handle: "sandbox-probe", body: SANDBOX_PROBE });
};

/** The showcase board plus plenty of finished work, which `spreadOverWeeks` then ages across the last twelve weeks. */
const stats: Scenario = (s, opts) => {
  showcase(s, opts);
  const project = s.projects.list()[0];
  if (!project) return;
  for (let i = 0; i < 48; i++) {
    // Through In Progress, so the tasks have a cycle time.
    const id = addTask(s, project.id, { title: `Finished task ${i + 1}`, status: "in_progress" });
    s.tasks.move(id, { status: "done" }, AGENT);
  }
};

/**
 * Gives a freshly seeded board a history: each task's events are moved back in time (the first furthest, so the task
 * took a few days to finish) and Sail runs are added across the weeks, so the stats page has trends to draw.
 * Rows are rewritten directly because the services stamp everything with the current time.
 */
function spreadOverWeeks(db: Db): void {
  const DAY = 86_400_000;
  const back = (iso: string, ms: number) => new Date(Date.parse(iso) - ms).toISOString();
  const tasks = db.prepare("SELECT id, project_id AS projectId FROM tasks ORDER BY number").all() as {
    id: string;
    projectId: string;
  }[];
  const events = db.prepare("SELECT id, at FROM logbook_entries WHERE task_id = ? ORDER BY id");
  const setEvent = db.prepare("UPDATE logbook_entries SET at = ? WHERE id = ?");
  const setTask = db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?");
  tasks.forEach((task, i) => {
    // Uneven but steady, and deterministic: a task finishes 0 to 83 days ago and took one to six days.
    const finishedAgo = ((i * 37) % 84) * DAY;
    const took = (((i * 13) % 6) + 1) * DAY;
    const rows = events.all(task.id) as { id: number; at: string }[];
    rows.forEach((row, j) => {
      const ago = finishedAgo + (rows.length > 1 ? took * (1 - j / (rows.length - 1)) : 0);
      setEvent.run(back(row.at, ago), row.id);
    });
    const first = rows[0];
    if (first) {
      const created = back(first.at, finishedAgo + took);
      setTask.run(created, created, task.id);
    }
  });

  const insertRun = db.prepare(
    `INSERT INTO sail_runs (id, automation, task_id, project_id, dedupe_key, status, summary, dry_run, cost_usd,
       created_at, started_at, finished_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
  );
  const automations = ["review_prs", "fix_failing_checks", "start_planned"];
  const statuses = ["succeeded", "succeeded", "succeeded", "failed", "skipped"] as const;
  for (let i = 0; i < 90 && tasks.length > 0; i++) {
    const task = tasks[(i * 7) % tasks.length]!;
    const finished = new Date(Date.now() - ((i * 11) % 84) * DAY - (i % 9) * 3_600_000).toISOString();
    const started = back(finished, (2 + (i % 7)) * 60_000);
    const status = statuses[i % statuses.length]!;
    insertRun.run(
      `seed-run-${i}`,
      automations[i % automations.length]!,
      task.id,
      task.projectId,
      `seed-${i}`,
      status,
      `Seeded ${status} run`,
      status === "skipped" ? null : Math.round((0.2 + (i % 5) * 0.35) * 100) / 100,
      started,
      started,
      finished,
      finished,
    );
  }

  // Scheduled agents have no task: Orchestrate checks each project every few hours and a custom automation runs on
  // its own, each leaving a summary and a handover, so the run history page has rows to search, filter and delete.
  const projects = db.prepare("SELECT id, title FROM projects ORDER BY position").all() as {
    id: string;
    title: string;
  }[];
  const custom = db.prepare("SELECT id FROM sail_custom ORDER BY created_at LIMIT 1").get() as
    | { id: string }
    | undefined;
  const insertAgentRun = db.prepare(
    `INSERT INTO sail_runs (id, automation, task_id, project_id, dedupe_key, status, summary, dry_run, cost_usd,
       error, output_json, created_at, started_at, finished_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertAgent = (
    i: number,
    automation: string,
    project: { id: string; title: string },
    ago: number,
    status: "succeeded" | "failed",
    summary: string,
    answer: { summary: string; handover: string },
  ) => {
    const finished = new Date(Date.now() - ago).toISOString();
    const started = back(finished, (3 + (i % 5)) * 60_000);
    insertAgentRun.run(
      `seed-agent-run-${automation}-${i}`,
      automation,
      project.id,
      `${automation}:${project.id}:${i}`,
      status,
      summary,
      status === "failed" ? null : Math.round((0.15 + (i % 4) * 0.2) * 100) / 100,
      status === "failed" ? "The agent hit its turn limit before answering" : null,
      status === "failed" ? null : JSON.stringify({ kind: "scheduled_agent", ...answer }),
      started,
      started,
      finished,
      finished,
    );
  };
  const orchestrateNotes = [
    "Moved the stale review on #2 along and left a note on the blocked step of #5.",
    "Nothing needed doing: every planned task already has a thread or is waiting on a blocker.",
    "Started the two planned tasks with a plan and flagged #7, whose plan has no steps.",
    "Found the PR for #3 failing on lint; asked its thread to fix it and left a note.",
  ];
  const handovers = [
    "Last pass: #5 is blocked on the payments sandbox keys.\nNext: check whether #5 is unblocked before touching #7.",
    "Nothing outstanding. Next pass: look at tasks that went quiet for over a day.",
    "Watching #3 (lint failing). If still red next pass, message its thread again.",
  ];
  for (let i = 0; i < 36; i++) {
    const project = projects[i % Math.max(projects.length, 1)];
    if (!project) break;
    const failed = i % 11 === 7;
    insertAgent(
      i,
      "orchestrate",
      project,
      i * 4 * 3_600_000 + (i % 3) * 600_000,
      failed ? "failed" : "succeeded",
      `Looked over ${project.title}`,
      {
        summary: orchestrateNotes[i % orchestrateNotes.length]!,
        handover: handovers[i % handovers.length]!,
      },
    );
  }
  if (custom) {
    for (let i = 0; i < 14; i++) {
      const project = projects[i % projects.length];
      if (!project) break;
      insertAgent(
        i,
        `custom:${custom.id}`,
        project,
        (i * 9 + 2) * 3_600_000,
        "succeeded",
        `Nudged stale work in ${project.title}`,
        {
          summary: `Left a note on ${(i % 3) + 1} stale task${i % 3 === 0 ? "" : "s"} saying what is left.`,
          handover: "Tasks nudged this pass are listed in their notes; skip them next time unless they changed.",
        },
      );
    }
  }
}

/**
 * Boards for checking rendering cost. A project with twenty cards in every column fills a large screen; beside it, one
 * with an epic whose children span every column (the band stretches as the board moves), fifteen cards spread across
 * the columns against fifteen in backlog (the same cards, laid out wide or narrow), and a single card as the floor.
 * Labels and ticket keys make the cards as busy as real ones.
 */
const dense: Scenario = (s) => {
  const project = s.projects.create({
    title: "Dense board",
    repository: acme("dense-board"),
    icon: { kind: "lucide", name: "layout-grid", color: "violet" },
  });
  const statuses: TaskStatus[] = ["backlog", "planned", "in_progress", "review", "done"];
  const labelSets = [["frontend"], ["backend", "perf"], ["bug"], ["docs", "frontend", "ux"], []];
  for (const [column, status] of statuses.entries()) {
    for (let i = 0; i < 20; i++) {
      const n = column * 20 + i + 1;
      addTask(s, project.id, {
        title: `Card ${n}: ${i % 3 === 0 ? "a longer title that wraps onto a second line of the card" : "short title"}`,
        status,
        labels: labelSets[n % labelSets.length],
        links: n % 4 === 0 ? [`SHOP-${100 + n}`] : undefined,
      });
    }
  }
  const epics = s.projects.create({
    title: "With an epic",
    repository: acme("onboarding"),
    icon: { kind: "lucide", name: "layers", color: "amber" },
  });
  for (let i = 1; i <= 5; i++) addTask(s, epics.id, { title: `Loose card ${i}`, status: "backlog" });
  const epic = s.tasks.create({
    projectId: epics.id,
    title: "Rework onboarding",
    description: "An epic with one child in every column, so its band spans the board.",
    kind: "epic",
    actor: AGENT,
  }).id;
  for (const [i, status] of statuses.entries()) {
    addTask(s, epics.id, { title: `Onboarding step ${i + 1}`, status, epicId: epic, labels: ["ux"] });
  }
  const spread = s.projects.create({
    title: "15 spread",
    repository: acme("spread"),
    icon: { kind: "lucide", name: "columns-3", color: "sky" },
  });
  const backlog = s.projects.create({
    title: "15 in backlog",
    repository: acme("backlog"),
    icon: { kind: "lucide", name: "list", color: "teal" },
  });
  for (let i = 0; i < 15; i++) {
    const labels = labelSets[i % labelSets.length];
    addTask(s, spread.id, { title: `Card ${i + 1}`, status: statuses[i % statuses.length]!, labels });
    addTask(s, backlog.id, { title: `Card ${i + 1}`, status: "backlog", labels });
  }
  const one = s.projects.create({
    title: "Single card",
    repository: acme("single-card"),
    icon: { kind: "lucide", name: "square", color: "green" },
  });
  addTask(s, one.id, { title: "The only card", status: "backlog" });
};

/**
 * A very large board, where snapshot motion has the most to capture: six projects of a hundred cards each, spread
 * over every column, every project with an epic whose children span the columns. For checking that opening the
 * panel stays smooth (and flash-free) when the transition snapshots hundreds of cards.
 */
const huge: Scenario = (s) => {
  const statuses: TaskStatus[] = ["backlog", "planned", "in_progress", "review", "done"];
  const labelSets = [["frontend"], ["backend", "perf"], ["bug"], ["docs", "frontend", "ux"], []];
  const icons = [
    { name: "shopping-cart", color: "blue" },
    { name: "credit-card", color: "green" },
    { name: "server", color: "violet" },
    { name: "smartphone", color: "amber" },
    { name: "book-open", color: "sky" },
    { name: "chart-line", color: "teal" },
  ] as const;
  for (const [p, icon] of icons.entries()) {
    const project = s.projects.create({
      title: `Project ${p + 1}`,
      repository: acme(`project-${p + 1}`),
      icon: { kind: "lucide", ...icon },
    });
    const epic = s.tasks.create({
      projectId: project.id,
      title: `Epic ${p + 1}`,
      description: "An epic with children in every column.",
      kind: "epic",
      actor: AGENT,
    }).id;
    for (let i = 0; i < 100; i++) {
      const n = p * 100 + i + 1;
      addTask(s, project.id, {
        title: `Card ${n}: ${i % 3 === 0 ? "a longer title that wraps onto a second line of the card" : "short title"}`,
        status: statuses[i % statuses.length]!,
        labels: labelSets[n % labelSets.length],
        links: n % 4 === 0 ? [`SHOP-${100 + n}`] : undefined,
        epicId: i < 10 ? epic : undefined,
      });
    }
  }
};

/**
 * The showcase board with Sail set up, for Settings → Automations: the agent automations in Preview (so the
 * sandbox never starts an agent) with a few "would" runs this week, Auto-archive on, a failed run to retry, an agent's
 * proposed automation to say yes to, a custom automation whose tool slot is empty and one with a check script, an agent's proposed
 * change to that one, one paused by three checks that couldn't reach GitHub, and recurring rules in three projects.
 */
const sail: Scenario = (s, opts) => {
  showcase(s, opts);
  for (const key of ["start_planned", "review_prs", "fix_prs"]) {
    s.sail.setScope("board", null, key, { mode: "preview" });
  }
  s.sail.setScope("board", null, "auto_archive", { mode: "on" });
  const [planned] = s.tasks.summaries({ status: "planned" });
  for (const n of [1, 2, 3]) {
    s.sail.record({
      automation: "start_planned",
      candidate: { dedupeKey: `seed-preview:${n}`, summary: `start a planned task (${n})`, taskId: planned?.id },
      dryRun: true,
    });
  }
  const flaky = s.customAutomations.create({
    name: "Flaky test report",
    trigger: { kind: "schedule", schedule: { kind: "weekly", days: [1], time: "08:00" } },
    action: {
      kind: "agent",
      prompt: "Open a task with the evidence for {{item.key}}.",
      check: { language: "node", body: "// Reads the last week of CI runs; prints nothing in the sandbox.\n" },
    },
  });
  s.sail.setScope("board", null, "fix_prs", { config: { resolveThreads: false } });
  // Review PRs' other people's PRs: on with nobody listed in one project (its row asks for people), and in another a colleague's PR
  // it found clean but left for the user to approve (Needs you).
  const [first, second] = s.projects.list();
  if (second) s.sail.setScope("project", second.id, "review_prs", { config: { otherPrs: true, otherAuthors: "" } });
  if (first) {
    s.sail.setScope("project", first.id, "review_prs", { config: { otherPrs: true, otherAuthors: "mara-k" } });
    const now = new Date().toISOString();
    s.repoPrReviews.reviewed({
      closes: null,
      handoff: null,
      state: {
        host: "github.com",
        repo: "acme/storefront",
        number: 418,
        projectId: first.id,
        url: "https://github.com/acme/storefront/pull/418",
        title: "Pin the payment SDK and update the CI matrix",
        author: "mara-k",
        headOid: "4f1c2e9a0b7d3c5e8f6a1b2c3d4e5f6a7b8c9d0e",
        round: 1,
        outcome: "ready",
        reason: "gate",
        reasonDetail: "touches sensitive paths: .github/workflows/ci.yml, pnpm-lock.yaml",
        handoffCommentId: null,
        handoffCommentUrl: null,
        readySince: now,
        updatedAt: now,
      },
    });
  }
  // Merge ready PRs (Into main off): an epic delivering through a branch of its own, and Review tasks flagged
  // Auto-merge, the last held by something only the user can settle (an account that can't merge).
  s.sail.setScope("board", null, "merge_epic_prs", { mode: "on" });
  const epic = s.tasks.summaries({}).find((t) => t.kind === "epic");
  if (epic) s.tasks.setDelivery(epic.id, "integration", epicBranchName(epic), "user", { byUser: true });
  const flagged = s.tasks
    .summaries({})
    .filter((t) => t.kind !== "epic" && t.status === "review" && !t.integrationBranch)
    .slice(0, 2);
  for (const t of flagged) s.tasks.update(t.id, { autoMerge: true }, "user");
  const held = flagged.at(-1);
  if (held) {
    const run = s.sail.record({
      automation: "merge_epic_prs",
      candidate: {
        dedupeKey: `main-hold:${held.id}:seed`,
        summary: `say why ${taskLabel(held)} can't merge`,
        taskId: held.id,
      },
      dryRun: false,
    });
    if (run) {
      s.sail.start(run.id);
      s.sail.finish(run.id, {
        status: "skipped",
        summary: `Ready to merge into main, but Sail won't merge ${taskLabel(held)} by itself: the signed-in account can't merge it. Merge it yourself, or fix that.`,
        needsAttention: true,
      });
    }
  }
  // What an agent's draft_automation writes: a new automation, off until the user says yes to it.
  const proposed = (input: Parameters<typeof s.automationRequests.propose>[0]) =>
    asRequester({ kind: "client", id: null, name: AGENT }, () => s.automationRequests.propose(input));
  proposed({
    automation: {
      name: "Changes requested → fix",
      description: "When a reviewer requests changes on a task's PR, an agent addresses them on the PR's branch.",
      trigger: { kind: "pr_event", event: "checks_failing" },
      action: { kind: "agent", prompt: "Fix the failing checks on the pull request of #{{task.number}}." },
    },
    note: "Drafted from your request to fix failing checks.",
  });
  // Recurring rules in several projects, one of them paused, for the Recurring tasks detail.
  const bump = {
    taskTitle: "Bump dependencies {{date}}",
    details: "Run the update, read the changelogs of the major versions and open one pull request.",
    labels: ["deps"],
  };
  const audit = { taskTitle: "Audit {{project}}", details: "Go through the open advisories.", labels: ["security"] };
  const [rulesA, rulesB, rulesC] = s.projects.list();
  const weekly = (day: number) => ({ kind: "weekly" as const, days: [day], time: "09:00" });
  if (rulesA) s.recurring.create(rulesA.id, { name: "Weekly dependency bump", ...bump, schedule: weekly(1) });
  if (rulesA) s.recurring.create(rulesA.id, { name: "Monthly audit", ...audit, schedule: weekly(5), enabled: false });
  if (rulesB) s.recurring.create(rulesB.id, { name: "Weekly dependency bump", ...bump, schedule: weekly(3) });
  if (rulesC) s.recurring.create(rulesC.id, { name: "Security audit", ...audit, schedule: weekly(2) });
  // A change an agent proposed to the flaky test report (draft_automation's `replaces`), for the before/after review.
  proposed({
    automation: {
      name: "Flaky test report",
      trigger: { kind: "schedule", schedule: { kind: "weekly", days: [1, 4], time: "08:00" } },
      action: {
        kind: "agent",
        prompt:
          "Open a task with the evidence for {{item.key}}.\nLink the three most recent failing runs and say which commit first failed.",
        check: {
          language: "node",
          body: "// Reads the last week of CI runs; prints nothing in the sandbox.\n// Now also skips tests quarantined in .flaky.json.\n",
        },
      },
    },
    note: "You asked for it twice a week, and for the runs to be linked. It also skips tests you already quarantined.",
    replaces: flaky.id,
  });
  // Run health: a run deferred because its PR moved on, one deferred for a rate limit, Fix PRs failing three times in a
  // row in one project (so it pauses itself there), giving up on two PRs (a tuning hint), and a run of an automation the
  // board no longer has.
  const tasks = s.tasks.summaries({}).filter((t) => t.kind !== "epic" && t.archivedAt === null);
  const shopTasks = tasks.filter((t) => t.projectId === tasks[0]!.projectId);
  const finished = (automation: string, key: string, taskId: string, result: Parameters<typeof s.sail.finish>[1]) => {
    const run = s.sail.record({
      automation,
      candidate: { dedupeKey: key, summary: "act", taskId, projectId: s.tasks.summary(taskId).projectId },
      dryRun: false,
    });
    if (!run) return;
    s.sail.start(run.id);
    s.sail.finish(run.id, result);
  };
  finished("review_prs", "seed-deferred", shopTasks[1]!.id, {
    status: "skipped",
    deferred: "head_moved",
    summary: "PR #214 moved on while it was being reviewed",
  });
  // A run put off until the account's GitHub API limit resets.
  const retryAt = new Date(Date.now() + 40 * 60_000).toISOString();
  finished("review_prs", "seed-rate-limited", shopTasks[2]!.id, {
    status: "skipped",
    deferred: "rate_limited",
    summary: "review PR #208 at 4f2a9c1 (round 1 of 3): waiting for GitHub's API rate limit on github.com to reset",
    output: { rateLimitedHost: "github.com", retryAt },
  });
  finished("fix_prs", "fix:gave_up:seed-a:review", shopTasks[2]!.id, {
    status: "skipped",
    summary: "Gave up on PR #208: 3 fix attempts used, still to fix: failing checks",
  });
  finished("fix_prs", "fix:gave_up:seed-b:review", shopTasks[3]!.id, {
    status: "skipped",
    summary: "Gave up on PR #211: 3 fix attempts used, still to fix: failing checks",
  });
  finished("fix_pr_findings", "seed-retired", shopTasks[1]!.id, {
    summary: "Fixed the findings on PR #87",
    costUsd: 0.31,
  });
  for (const n of [1, 2, 3]) {
    finished("fix_prs", `seed-failing-${n}`, shopTasks[n % shopTasks.length]!.id, {
      status: "failed",
      error: "The fix agent exited with code 1: pnpm install failed (ERR_PNPM_FETCH_404)",
      detail: "ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/@acme%2Fui: Not Found - 404\n",
      runner: "headless",
      costUsd: 0.12,
    });
  }
  s.customAutomations.create({
    name: "Triage new bugs",
    trigger: { kind: "schedule", schedule: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" } },
    action: {
      kind: "agent",
      prompt: "Label and size each new task labelled bug, using the issue tracker to find duplicates.",
      slots: [{ name: "tracker", label: "Issue tracker search", description: "Finds issues by text." }],
    },
  });
  // Failed checks that say why: three in a row for a network failure pause it in one project until it resumes by itself,
  // and one for a lasting cause in another is still counting.
  const redMain = s.customAutomations.create({
    name: "Main is red",
    trigger: { kind: "schedule", schedule: { kind: "minutes", everyMinutes: 15 } },
    action: {
      kind: "agent",
      prompt: "Find out why {{item.key}} failed on main and open a task with the fix.",
      check: { language: "node", body: "// Reads main's last full run; prints nothing in the sandbox.\n" },
    },
  });
  const failedCheck = (projectId: string, n: number, exit: number, reason: string, output: string) => {
    const run = s.sail.record({
      automation: customAutomationKey(redMain.id),
      candidate: {
        dedupeKey: `${CHECK_FAILED_KEY_PREFIX}${projectId}:seed-${n}:${redMain.updatedAt}`,
        summary: `run the check of "${redMain.name}"`,
        projectId,
      },
      dryRun: false,
    });
    if (!run) return;
    s.sail.start(run.id);
    s.sail.finish(run.id, { status: "failed", error: `The check exited with ${exit}: ${reason}`, detail: output });
  };
  const noHost = "fatal: unable to access 'https://github.com/acme/storefront/': Could not resolve host: github.com";
  if (first) for (const n of [1, 2, 3]) failedCheck(first.id, n, 128, noHost, `${noHost}\n`);
  if (second) failedCheck(second.id, 1, 1, "gh: Bad credentials (HTTP 401)", "gh: Bad credentials (HTTP 401)\n");
  // A task trigger, so its Where step has labels and Tasks in epics: only in the first project, skipping epics.
  const firstProject = s.projects.list()[0];
  s.customAutomations.create({
    name: "Nudge stuck tasks",
    trigger: { kind: "stale", status: "in_progress", hours: 48 },
    filters: { labels: ["ui"], epicTasks: false },
    projectIds: firstProject ? [firstProject.id] : [],
    action: { kind: "agent", prompt: "Task #{{task.number}} has had no progress for two days. Find out why." },
  });
};

/** Sail's board on more projects than Where it runs lists without a search box, so its rows scroll and it shows the search. */
const crowded: Scenario = (s, opts) => {
  sail(s, opts);
  const names = ["billing-service", "auth-gateway", "admin-console", "search-indexer", "data-pipeline", "ios-widgets"];
  const more = ["android-app", "design-system", "marketing-site", "infra-terraform", "notifications", "analytics-etl"];
  const rest = ["partner-portal", "support-bot", "cli-tools", "billing-web", "ledger", "warehouse-sync"];
  for (const title of [...names, ...more, ...rest]) s.projects.create({ title, repository: acme(title) });
};

/**
 * A task whose work is on several branches, for the hand-off dialogs' pinned "This task" group: a small git repository
 * in the data dir with two task worktrees, which the project has on this computer's runner, and links that name
 * branches (an open PR, a T3 thread, a Codex session in a worktree, a draft PR with no worktree, a merged PR).
 */
const branches: Scenario = (s, opts) => {
  const base = opts.dataDir;
  if (!base) throw new Error("The branches seed needs the data dir for its repository");
  const repo = join(base, "branches-repo");
  const worktrees = join(base, "branches-worktrees");
  mkdirSync(repo, { recursive: true });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Seed", "-c", "user.email=seed@example.com", ...args], {
      cwd,
      stdio: "ignore",
      env: childEnvironment(),
    });
  git(repo, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(repo, "README.md"), "Branch picker demo\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "--quiet", "-m", "first");
  for (const branch of ["feat/handoff-task-branch", "codex/branch-picker-cli", "fix/poller-retry", "old/first-try"]) {
    git(repo, "branch", branch);
  }
  const taskWorktree = join(worktrees, "handoff-task-branch");
  const codexWorktree = join(worktrees, "branch-picker-cli");
  git(repo, "worktree", "add", "--quiet", taskWorktree, "feat/handoff-task-branch");
  git(repo, "worktree", "add", "--quiet", codexWorktree, "codex/branch-picker-cli");
  git(repo, "remote", "add", "origin", `https://${acme("branch-picker")}.git`);

  // The CLI dialogs, offered when their CLI is on PATH. Launching from them opens a real terminal on the runner.
  s.settings.update({
    providers: [
      { id: "claude-code", enabled: true },
      { id: "codex", enabled: true },
    ],
  });
  const project = s.projects.create({ title: "Branch picker", ...placed(s, opts, acme("branch-picker"), repo) });
  const now = new Date().toISOString();
  const prSnapshot = (headRef: string, state: PrSnapshot["state"], title: string): PrSnapshot => ({
    state,
    title,
    checks: "passing",
    reviewDecision: null,
    mergeable: "mergeable",
    headRef,
    updatedAt: now,
  });
  const taskId = addTask(s, project.id, {
    title: "Provide branch name on code handoff menu",
    status: "in_progress",
    links: [
      `https://${acme("branch-picker")}/pull/48`,
      `https://${acme("branch-picker")}/pull/52`,
      `https://${acme("branch-picker")}/pull/61`,
    ],
  });
  const [merged, draft, open] = s.tasks.detail(taskId).links;
  s.links.setSnapshot(merged!.id, prSnapshot("old/first-try", "merged", "First try"));
  s.links.setSnapshot(draft!.id, prSnapshot("fix/poller-retry", "draft", "Retry the poller"));
  s.links.setSnapshot(open!.id, prSnapshot("feat/handoff-task-branch", "open", "Pin the task's branches"));
  const thread = s.links.add(taskId, { t3Thread: { environmentId: "seed-env", threadId: "seed-branches" } }, AGENT);
  s.links.setSnapshot(thread.id, {
    title: "Pin the task's branches",
    status: "idle",
    settled: true,
    branch: "feat/handoff-task-branch",
  } satisfies T3ThreadSnapshot);
  s.links.add(
    taskId,
    {
      agentSession: { harness: "codex", sessionId: "00000000-0000-4000-8000-000000000136", cwd: codexWorktree },
      label: "Implementing #1",
    },
    AGENT,
  );
  addTask(s, project.id, { title: "A task with no branch yet", status: "planned" });
};

/** The repository of the `machine` seed, as its project names it: a URL a runner accepts, cloned by hand below. */
export const MACHINE_SEED_REMOTE = `https://${acme("machine-demo")}.git`;

/**
 * A board for trying work on a connected machine (`pnpm sandbox --runner --pollers --seed machine`): one project by its
 * repository, which the sandbox's second runner already has a clone of, a few planned tasks, and two custom automations
 * in Preview: an agent when a task moves to In progress, and a script when it moves to Review. The repository is a
 * made-up GitHub URL, which is what a runner clones by; the clone it would make is put in that runner's home here,
 * pointing at a bare repository in the sandbox's data dir, so fetches and pushes on the runner work with no network.
 */
const machine: Scenario = (s, opts) => {
  if (!opts.dataDir) throw new Error("The machine seed needs the data dir for its repositories");
  const origin = join(opts.dataDir, "machine-origin.git");
  // Only to make the first commit in, which goes to the bare repository.
  const repo = join(opts.dataDir, "machine-repo");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Seed", "-c", "user.email=seed@example.com", ...args], {
      cwd,
      stdio: "ignore",
      env: childEnvironment(),
    });
  mkdirSync(origin, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(origin, "init", "--quiet", "--bare", "--initial-branch=main");
  git(repo, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(repo, "README.md"), "Work on a machine demo\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "--quiet", "-m", "first");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "--quiet", "-u", "origin", "main");
  // The sandbox's runner user already has a clone of the project in their home, which Set up finds and the user
  // chooses (ADR 0019); beside it another repository and a worktree of the clone, which Set up refuses.
  if (opts.runnerDataDir) {
    const projects = join(dirname(opts.runnerDataDir), "user", "Projects");
    const clone = join(projects, "machine-demo");
    mkdirSync(projects, { recursive: true });
    git(projects, "clone", "--quiet", origin, clone);
    git(clone, "remote", "set-head", "origin", "main");
    git(clone, "remote", "set-url", "origin", MACHINE_SEED_REMOTE);
    git(clone, "config", `url.${origin}.insteadOf`, MACHINE_SEED_REMOTE);
    git(clone, "worktree", "add", "--quiet", "-b", "experiment", join(projects, "machine-demo-experiment"));
    const other = join(projects, "notes");
    mkdirSync(other, { recursive: true });
    git(other, "init", "--quiet", "--initial-branch=main");
    git(other, "remote", "add", "origin", `https://${acme("notes")}.git`);
  }

  const project = s.projects.create({ title: "Machine demo", repository: MACHINE_SEED_REMOTE });
  for (const title of ["Add a changelog", "Tidy the README", "Add a licence file"]) {
    addTask(s, project.id, { title, status: "planned" });
  }
  s.customAutomations.create({
    name: "Work on it",
    trigger: { kind: "status_change", to: "in_progress" },
    projectIds: [project.id],
    action: { kind: "agent", prompt: "Do task #{{task.number}}: {{task.title}}." },
  });
  s.customAutomations.create({
    name: "Where am I",
    trigger: { kind: "status_change", to: "review" },
    projectIds: [project.id],
    action: {
      kind: "script",
      language: "sh",
      body: 'echo "ran in $PWD as $(whoami)"\ngit log --oneline -1\n',
      timeoutSeconds: 30,
    },
  });
};

/**
 * The Screenshots section in each state (docs/features/attachments.md#the-screenshots-section): three with captions, a
 * ui task in Review with none, and one whose first image has no file. The first is priority, above enough cards to
 * scroll, so the pinned lane draws it on one line.
 */
const screenshots: Scenario = (s) => {
  const project = s.projects.create({ title: "Storefront", repository: acme("storefront") });
  const picture = (filename: string, width: number, height: number, dark = false) => ({
    filename,
    mime: "image/png",
    bytes: cartPicture(width, height, dark),
  });
  const attach = (taskId: string, step: string, files: ReturnType<typeof picture>[], captions: string[] = []) =>
    s.plans.updateStep(
      s.plans.resolveStepId(taskId, step),
      {
        status: "done",
        appendNotes: s.attachments
          .uploadFiles(taskId, files)
          .map((a, i) => attachmentToken(a.id, captions[i] ?? a.filename))
          .join("\n\n"),
      },
      AGENT,
    );

  const cart = addTask(s, project.id, {
    title: "Show the cart as cards",
    status: "review",
    labels: ["ui"],
    plan: steps("Cart", ["Lay the lines out as cards", "Screen capture"], true),
  });
  attach(
    cart,
    "1.2",
    [
      picture("cart-light.png", 1280, 800),
      picture("cart-dark.png", 1280, 800, true),
      picture("cart-phone.png", 390, 844),
    ],
    ["Cart with three items, light", "The same cart, dark", "Phone width: the pay button stays in view"],
  );
  s.tasks.update(cart, { priority: true }, "user");

  addTask(s, project.id, { title: "Round the product photos", status: "review", labels: ["ui"] });

  const missing = addTask(s, project.id, {
    title: "Move the pay button under the total",
    status: "review",
    labels: ["ui"],
    plan: {
      phases: [
        {
          title: "Cart",
          steps: [
            {
              title: "Screen capture",
              notes: attachmentToken("00000000-0000-4000-8000-0000000000d1", "pay-button_before.png"),
            },
          ],
        },
      ],
    },
  });
  attach(missing, "1.1", [picture("pay-button_after.png", 1280, 800)]);

  for (let n = 1; n <= 12; n++) addTask(s, project.id, { title: `Tidy the storefront, part ${n}`, status: "planned" });
};

/**
 * Held tasks and one a machine handed back, for the card's number and the panel's chip
 * (docs/features/fleet.md#where-a-task-ran). The machine is made up, so it never connects: held tasks show it
 * as away.
 */
const handback: Scenario = (s) => {
  const project = s.projects.create({ title: "Shop", repository: acme("shop") });
  const engine = s.fleet.add({
    instanceId: "00000000-0000-4000-8000-00000000e001",
    name: "Engine",
    prefix: "E",
    routes: [{ kind: "socket", deviceId: "seed-engine" }],
  });
  const holdOn = (taskId: string) => s.holds.place(taskId, engine.id, "user");
  // Screenshots the agent on the machine attached, not copied to the board yet: their pills say where they are.
  const capture = (name: string, n: number) => attachmentToken(`00000000-0000-4000-8000-0000000000c${n}`, name);
  holdOn(
    addTask(s, project.id, {
      title: "Split the checkout into steps",
      status: "in_progress",
      labels: ["web"],
      plan: {
        phases: [
          {
            title: "Build",
            steps: [
              { title: "Add the step indicator", status: "done" },
              {
                title: "Screen capture: each step, light and dark",
                status: "done",
                notes: `Captured each step in both themes.\n\n${capture("checkout-light.jpg", 1)}\n${capture("checkout-dark.jpg", 2)}`,
              },
            ],
          },
        ],
      },
    }),
  );
  holdOn(addTask(s, project.id, { title: "Retry failed card payments", status: "done", labels: ["backend"] }));
  // Handed over, finished there and given back: the card still says where it ran.
  const back = addTask(s, project.id, { title: "Send receipts by email", status: "done", labels: ["backend"] });
  holdOn(back);
  s.holds.unplace(back, "user", { handedBack: true });
  addTask(s, project.id, {
    title: "Show stock on the product page",
    status: "review",
    labels: ["web"],
    // An image whose file is gone, on a task the board has.
    description: `Stock badge as it looks now:\n\n${capture("stock-badge.png", 3)}`,
  });
};

/**
 * Tasks moving off a machine that may still start them (ADR 0048), for the card's and panel's moving line: one
 * reassigned from Engine to Laptop, one taken back from Engine. Neither machine connects, so the lines stay until the
 * grants Engine had run out, a little over two minutes after the seed: look at them straight away.
 */
const moving: Scenario = (s) => {
  const project = s.projects.create({ title: "Shop", repository: acme("shop") });
  const addMachine = (n: number, name: string) =>
    s.fleet.add({
      instanceId: `00000000-0000-4000-8000-00000000e10${n}`,
      name,
      prefix: name[0]!,
      routes: [{ kind: "socket", deviceId: `seed-${name.toLowerCase()}` }],
    });
  const engine = addMachine(1, "Engine");
  const laptop = addMachine(2, "Laptop");
  /** Held by Engine, which was let start work on it just now. */
  const grantedOnEngine = (title: string) => {
    const taskId = addTask(s, project.id, { title, status: "in_progress", labels: ["web"] });
    s.holds.place(taskId, engine.id, "user");
    s.holds.grantStart(taskId, engine.id, s.holds.fence(taskId));
    return taskId;
  };
  s.holds.place(grantedOnEngine("Split the checkout into steps"), laptop.id, "user", { from: engine.id });
  s.holds.unplace(grantedOnEngine("Retry failed card payments"), "user", { forced: true });
  addTask(s, project.id, { title: "Show stock on the product page", status: "review", labels: ["web"] });
};

/**
 * The showcase board with 19 planned tasks an agent flagged for Sail, which wait for the owner's yes in "Start these
 * tasks?" (ADR 0053): one changed after an earlier yes, one from an email, two that never check with the user, one Mockup first, and some on a
 * made-up machine. One more is flagged in Backlog, so it isn't in the list yet. With `--pollers` the notification
 * follows 30 seconds after the start.
 */
const starting: Scenario = (s, opts) => {
  showcase(s, opts);
  const buildServer = s.fleet.add({
    instanceId: "00000000-0000-4000-8000-00000000e004",
    name: "Build server",
    routes: [{ kind: "socket", deviceId: "seed-build-server" }],
  });
  const asAgent = <T>(fn: () => T): T => asRequester({ kind: "client", id: null, name: AGENT }, fn);
  const wanted: Record<string, string[]> = {
    storefront: [
      "Remember the chosen delivery slot",
      "Show the voucher's end date in the cart",
      "Let guests track an order without an account, from the link in the confirmation email",
      "Stop the search box losing focus on Safari",
      "Lazy-load the review photos",
      "Sort sizes by size, not by name",
    ],
    "payments-api": [
      "Return the decline reason to the shop",
      "Rotate the webhook signing key",
      "Retry payouts the bank timed out on",
      "Reject amounts with more than two decimals",
      "Log the idempotency key with each charge",
    ],
    "mobile-app": [
      "Open order links in the app",
      "Keep the basket when the app restarts",
      "Ask for notifications after the first order",
      "Fix the cut-off title on small screens",
    ],
    "docs-site": [
      "Document the refund webhook",
      "Add a copy button to the code blocks",
      "Redirect the old API pages",
      "Fix the broken links in the changelog",
    ],
  };
  const flagged = s.projects.list().flatMap((project) =>
    (wanted[project.title] ?? []).map((title) =>
      asAgent(() => {
        const { id } = s.tasks.create({
          projectId: project.id,
          title,
          plan: steps("Do it", ["Implement", "Test"]),
          ...(title.startsWith("Document") ? { cameFrom: "email" as const } : {}),
          actor: AGENT,
        });
        s.tasks.update(id, { sail: true }, AGENT);
        return id;
      }),
    ),
  );
  const [changed, ...others] = flagged;
  for (const id of others.slice(4, 9)) s.tasks.setRunOn(id, buildServer.id, "user");
  for (const id of others.slice(0, 2)) s.tasks.update(id, checkFlags("never"), "user");
  s.tasks.update(others[2]!, checkFlags("mockup_first"), "user");
  // The owner said yes to this one, and then an agent rewrote it.
  s.tasks.update(changed!, { sail: true, approving: s.tasks.summary(changed!).gate!.version! }, "user");
  asAgent(() => s.tasks.update(changed!, { description: "Keep it for a week, and for guests too." }, AGENT));
  asAgent(() => {
    const id = addTask(s, s.projects.list()[0]!.id, { title: "Compare two products side by side", status: "backlog" });
    s.tasks.update(id, { sail: true }, AGENT);
  });
};

/**
 * Tasks to plan together (agent-handoff.md#plan-tasks-several-tasks-at-once), on two machines of which one isn't ready: Shop is in a folder on
 * this computer, which can start the session, while the made-up Engine, which holds one of its tasks, never connects. Shop
 * API goes by its repository and is set up on neither, so its menu says what to do first.
 */
const planning: Scenario = (s, opts) => {
  const engine = s.fleet.add({
    instanceId: "00000000-0000-4000-8000-00000000e002",
    name: "Engine",
    routes: [{ kind: "socket", deviceId: "seed-engine" }],
  });
  const shop = s.projects.create({ title: "Shop", ...placed(s, opts, acme("shop")) });
  const api = s.projects.create({ title: "Shop API", repository: acme("shop-api") });
  const ideas = [
    "Gift cards at checkout",
    "Back-in-stock emails",
    "Guest checkout",
    "Show delivery dates in the basket",
    "Let shoppers save a basket for later",
  ];
  for (const title of ideas) addTask(s, shop.id, { title, status: "backlog" });
  const held = addTask(s, shop.id, { title: "Faster product search", status: "backlog" });
  s.holds.place(held, engine.id, "user");
  addTask(s, shop.id, { title: "Apple Pay", status: "planned" });
  for (const title of ["Rate limits per key", "Webhooks for refunds"]) addTask(s, api.id, { title, status: "backlog" });
};

/**
 * Planned tasks flagged for Sail with Start planned on, for the reason under Sail may start it that each isn't
 * starting: the chat it was planned in still works or can't be read, its one try is used, a blocker, a machine that is
 * away, and a project where Start planned is off. One has nothing in the way, though the chat it was planned in is
 * still open: with `--pollers` Sail starts an agent on it, so keep those off.
 */
const notStarting: Scenario = (s, opts) => {
  const here = thisComputer(s, opts);
  const runner = here ? s.fleet.get(here.machineId) : null;
  const engine = s.fleet.add({
    instanceId: "00000000-0000-4000-8000-00000000e002",
    name: "Engine",
    routes: [{ kind: "socket", deviceId: "seed-engine" }],
  });
  const shop = s.projects.create({ title: "Shop", ...placed(s, opts, acme("shop")) });
  const api = s.projects.create({ title: "Shop API", repository: acme("shop-api") });
  const app = s.projects.create({ title: "Shop app", repository: acme("shop-app") });
  s.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
  s.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "on" });
  s.sail.setScope("project", api.id, SAIL_START_PLANNED, { mode: "off" });
  const on = runner ? { machine: { id: runner.instanceId, name: runner.name } } : {};
  // Long enough ago that an idle session counts as over (liveAgentLinks).
  const later = { readAt: new Date(Date.now() + 10 * 60_000).toISOString() };
  let n = 0;
  const flagged = (title: string, projectId = shop.id) => {
    const id = addTask(s, projectId, { title, status: "planned", labels: ["web"] });
    s.tasks.update(id, { sail: true }, "user");
    return id;
  };
  const thread = (taskId: string, title: string, status: "working" | "done") => {
    const ref = { environmentId: "sandbox-env", threadId: `thread-planning-${++n}`, ...on };
    const link = s.links.add(taskId, { t3Thread: ref }, AGENT);
    s.links.setSnapshot(link.id, { title, status, harness: "codex" }, later);
    return link.url;
  };
  /** Sail's start of a task, as it goes. */
  const start = (taskId: string) =>
    s.sail.start(
      s.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: { dedupeKey: startKey(s.tasks.summary(taskId)), summary: "Start it", taskId, projectId: shop.id },
        dryRun: false,
        startsAgent: true,
      })!.id,
    );
  const session = (taskId: string, harness: "codex" | "antigravity", snapshot: AgentSessionSnapshot | null) => {
    const sessionId = `00000000-0000-4000-8000-${String(600 + ++n).padStart(12, "0")}`;
    const ref = { harness, sessionId, cwd: "/home/you/shop", ...on };
    const link = s.links.add(taskId, { agentSession: ref, label: "Planning it" }, AGENT);
    if (snapshot) s.links.setSnapshot(link.id, snapshot, later);
  };

  const ready = flagged("Planned in a chat that is over");
  thread(ready, "Plan the voucher field", "done");
  session(ready, "codex", { status: "running", inApp: true });

  const working = flagged("Its planning chat still works");
  thread(working, "Plan the size guide", "working");
  session(working, "codex", { status: "busy", inApp: true });

  const unsure = flagged("Its planning session can't be read");
  session(unsure, "antigravity", { status: "unknown", inApp: false });

  const tried = flagged("Its one try failed");
  s.sail.finish(start(tried).id, {
    status: "failed",
    error: "Sail couldn't start this task: the agent didn't move it out of Planned",
    needsAttention: true,
  });

  const blocked = flagged("Waits for another task");
  s.tasks.update(blocked, { addBlockedBy: [working] }, "user");
  const away = flagged("Set to run on a machine that is away", app.id);
  s.tasks.setRunOn(away, engine.id, "user");
  flagged("In a project where Start planned is off", api.id);

  if (!runner) return;
  // One Sail started that takes a slot on this computer: with its Agents at once set to 1, the first task has no room.
  const started = flagged("Started by Sail, at work on this computer");
  s.holds.place(started, runner.id, "user");
  const run = start(started);
  s.sail.finish(run.id, {
    status: "succeeded",
    summary: "Started it in T3 Code",
    runner: "t3",
    threadUrl: thread(started, "Build the size guide", "working"),
  });
  s.tasks.move(started, { status: "in_progress" }, AGENT);
};

/**
 * Pull requests ready to merge in each way the server's Merge treats them (ADR 0034): a plain one, one an agent is at
 * work on (the dialog warns), one stuck on a conflict and a failing check, which a cloud board offers to hand to a
 * machine, and three GitHub holds back. A Mockup first task that waits for the user's pick. And tasks that never check with
 * the user, for the reason under Check with me that each isn't merging: Into main is off in one project and on in
 * another, whose PRs wait for something or for nothing (the sandbox's pollers are off, so that one isn't merged). A
 * third project's work goes into `develop`, with tasks whose target branch is set at each level and each reason a PR
 * isn't merged into one. In a fourth a PR reviewer asked for the user: one task waits only for their sign-off, one
 * has findings to fix too, one the user merges, and one is signed off.
 */
const merging: Scenario = (s) => {
  const project = s.projects.create({ title: "Shop", repository: acme("shop") });
  // The machine the stuck one can be handed to.
  s.fleet.add({
    instanceId: "00000000-0000-4000-8000-00000000e002",
    name: "Engine",
    prefix: "E",
    routes: [{ kind: "socket", deviceId: "seed-engine" }],
  });
  const now = new Date().toISOString();
  let prNumber = 300;
  type Pr = Pick<PrSnapshot, "checks" | "mergeable"> & Partial<PrSnapshot>;
  const withPr = (title: string, snapshot: Pr, extra: string[] = [], projectId = project.id) => {
    prNumber += 1;
    const id = addTask(s, projectId, {
      title,
      status: "review",
      labels: ["web"],
      // Of the project's own repository, as nothing else is merged; one with a folder of its own has none to name.
      links: [`https://${s.projects.get(projectId).repository ?? acme("shop")}/pull/${prNumber}`, ...extra],
    });
    const pr = s.tasks.detail(id).links.find((l) => l.kind === "pr")!;
    s.links.setSnapshot(pr.id, {
      state: "open",
      reviewDecision: "approved",
      mergeMethods: ["merge", "squash"],
      autoMergeAllowed: true,
      canMerge: true,
      autoMerge: null,
      baseRef: "main",
      defaultBranch: "main",
      ...snapshot,
      title,
      headRef: `feature/pr-${prNumber}`,
      headOid: `head-${prNumber}`,
      updatedAt: now,
    });
    return id;
  };
  const ready = { checks: "passing", mergeable: "mergeable" } as const;
  withPr("Add a size guide to product pages", ready);
  const busy = withPr("Cache the product images", ready, ["t3code://threads/sandbox-env/thread-images"]);
  const thread = s.tasks.detail(busy).links.find((l) => l.kind === "t3_thread")!;
  s.links.setSnapshot(thread.id, {
    title: "Caching the product images",
    status: "working",
    lastActivityAt: now,
    model: "claude-opus",
    branch: null,
  });
  withPr("Retry failed card payments", { checks: "failing", mergeable: "conflicting" });
  // Held back by GitHub: a required check hasn't reported, a rule nobody names, and unresolved threads.
  const held = { ...ready, mergeState: "blocked", reviewDecision: null } as const;
  withPr("Look up a gift card's balance", {
    ...held,
    checks: "pending",
    optionalChecks: { pending: 6, failing: 0 },
  });
  withPr("Sort orders by total", held);
  withPr("Remember the last used address", { ...held, unresolvedThreads: 2 });
  const drawn = addTask(s, project.id, {
    title: "Redesign the product page",
    status: "in_progress",
    labels: ["ui"],
    plan: {
      phases: [
        {
          title: "Mockup",
          steps: [
            { title: "Draw three versions", status: "done" },
            { title: PICK_STEP, status: "blocked", notes: "Waiting for a pick: https://example.com/product-page" },
          ],
        },
      ],
    },
  });
  s.tasks.update(drawn, checkFlags("mockup_first"), "user");
  s.attention.request(drawn, "Pick a version of the product page: https://example.com/product-page", AGENT);

  const billing = s.projects.create({ title: "Billing", repository: acme("billing") });
  const intoMain = (projectId: string, on: boolean) =>
    s.sail.setScope("project", projectId, "merge_epic_prs", { mode: "on", config: { intoMain: on } });
  intoMain(project.id, false);
  intoMain(billing.id, true);
  const flagged = (projectId: string, title: string, snapshot: Partial<PrSnapshot> = {}) =>
    s.tasks.update(withPr(title, { ...ready, ...snapshot }, [], projectId), { autoMerge: true }, "user");
  flagged(project.id, "Show prices with tax");
  flagged(billing.id, "Send receipts by email");
  flagged(billing.id, "Round totals to the cent", { checks: "pending" });
  flagged(billing.id, "Number invoices per year", { mergeState: "blocked", reviewDecision: null });
  flagged(billing.id, "Refund part of an order", { baseRef: "release/2027-payments-provider-migration" });
  flagged(billing.id, "Export invoices as PDF", {
    reviewDecision: "review_required",
    mergeState: "blocked",
    unresolvedThreads: 3,
  });

  const platform = s.projects.create({ title: "Platform", repository: acme("platform") });
  s.projects.update(platform.id, { targetBranch: "develop" });
  intoMain(platform.id, false);
  const targeted = (title: string, targetBranch: string, snapshot: Partial<PrSnapshot>) => {
    const { id } = flagged(platform.id, title, snapshot);
    s.tasks.update(id, { targetBranch }, "user", { byUser: true });
  };
  addTask(s, platform.id, { title: "Rate-limit the public API", status: "planned", labels: ["api"] });
  flagged(platform.id, "Drop the old price endpoint", { baseRef: "main" });
  targeted("Backport the rounding fix", "release/4.2", { baseRef: "release/4.2" });
  targeted("Sign outgoing webhooks", "release/3.9", { baseRef: "release/3.9", baseRefGone: true });
  targeted("Name the build in the footer", "main", { baseRef: "main" });
  const merged = withPr("Compress API responses", { ...ready, baseRef: "develop" }, [], platform.id);
  const pr = s.tasks.detail(merged).links.find((l) => l.kind === "pr")!;
  s.links.setSnapshot(pr.id, { ...(pr.snapshot as PrSnapshot), state: "merged", mergedAt: now });
  const gateway = s.tasks.create({
    projectId: platform.id,
    title: "Move to the new gateway",
    kind: "epic",
    actor: AGENT,
  });
  s.tasks.setDelivery(gateway.id, "integration", "feature/gateway", "user", { adopted: true, byUser: true });
  for (const title of ["Route sign-in through the gateway", "Log requests at the gateway"]) {
    addTask(s, platform.id, { title, status: "planned", labels: ["api"], epicId: gateway.id });
  }

  const accounts = s.projects.create({ title: "Accounts", repository: acme("accounts") });
  intoMain(accounts.id, true);
  s.sail.setScope("project", accounts.id, "review_prs", { mode: "on" });
  /** One reviewer's review of a task's PR, asking the user to settle `asks` beside `major` findings of the agent's. */
  const reviewAsks = (id: string, linkId: string, asks: string[], major = 0) => {
    const link = s.tasks
      .detail(id)
      .links.filter((l) => l.kind === "pr")
      .find((l) => l.id === linkId)!;
    const { headOid, baseRef } = link.snapshot as PrSnapshot;
    const needsPerson = asks.map((ask) => `Needs a person: ${ask}`);
    const output: PrReviewRunOutput = {
      kind: "pr_review",
      linkId: link.id,
      prUrl: link.url,
      headOid: headOid!,
      baseRef: baseRef!,
      round: 1,
      maxRounds: 3,
      reviewUrl: `${link.url}#pullrequestreview-1`,
      reviewId: 1,
      counts: { blocking: asks.length, major, minor: 0, nit: 0 },
      fyi: 0,
      threshold: "major",
      actionable: asks.length + major,
      handoff: major > 0 ? "fix" : "needs_person",
      needsPerson,
      requests: asks.length,
    };
    const run = s.sail.record({
      automation: "review_prs",
      candidate: { dedupeKey: prReviewDedupeKey(link.id, headOid!), summary: "review the pull request", taskId: id },
      dryRun: false,
    })!;
    s.sail.start(run.id);
    s.sail.finish(run.id, {
      summary: `Reviewed the pull request; waiting on your decision: ${needsPerson.join("; ")}`,
      output: { ...output },
      runner: "headless",
      needsAttention: true,
    });
  };
  /** A task whose PR was reviewed so; with `second`, it has another PR whose review asks that. */
  const asked = (title: string, asks: string[], over: { major?: number; second?: string[] } = {}) => {
    const id = withPr(title, ready, [], accounts.id);
    const first = s.tasks.detail(id).links.find((l) => l.kind === "pr")!;
    reviewAsks(id, first.id, asks, over.major);
    if (over.second) {
      prNumber += 1;
      const link = s.links.add(id, { value: `https://${acme("accounts")}/pull/${prNumber}` }, AGENT);
      const snapshot = {
        ...(first.snapshot as PrSnapshot),
        headRef: `feature/pr-${prNumber}`,
        title: `${title}: help`,
      };
      s.links.setSnapshot(link.id, { ...snapshot, headOid: `head-${prNumber}` });
      reviewAsks(id, link.id, over.second);
    }
    return id;
  };
  // Set by an agent, which signs nothing off.
  const byAgent = (id: string) => s.tasks.update(id, { autoMerge: true }, AGENT);
  byAgent(asked("Reword the cookie banner", ["sign off the new wording"]));
  byAgent(
    asked(
      "Let customers close their account",
      ["decide how long closed accounts are kept", "sign off the goodbye email"],
      {
        major: 2,
      },
    ),
  );
  asked("Ask for a phone number at sign-up", ["decide whether it is required"]);
  asked("Rename the account page", ["sign off the wording"], {
    second: ["sign off the wording", "decide which articles stay"],
  });
  s.tasks.update(asked("Shorten the welcome email", ["sign off the new text"]), { autoMerge: true }, "user", {
    byUser: true,
  });
};

/** A board of somebody's own, beside the one for work (`--boards`). */
const personal: Scenario = (s) => {
  // Not code: a project with a title alone.
  const flat = s.projects.create({ title: "Flat", icon: { kind: "lucide", name: "house", color: "green" } });
  const site = s.projects.create({
    title: "Recipe site",
    repository: acme("recipes"),
    icon: { kind: "lucide", name: "cooking-pot", color: "orange" },
  });
  addTask(s, flat.id, { title: "Compare power companies", status: "backlog", labels: ["money"] });
  addTask(s, flat.id, { title: "Plan the move in March", status: "planned" });
  addTask(s, flat.id, { title: "Renew the contents insurance", status: "done", labels: ["money"] });
  addTask(s, site.id, { title: "Scale a recipe to the number of guests", status: "in_progress", labels: ["web"] });
  addTask(s, site.id, { title: "Print a recipe on one page", status: "review", labels: ["web"] });
  addTask(s, site.id, { title: "Import recipes from a photo", status: "backlog" });
};

/** The size of a board in use for months, seeded with its database (`seedLarge`), for measuring the server. */
const large: Scenario = () => {};

/** `large` with a year of all that Stats reads, seeded with its database (`seedLargeStats`), for measuring Stats. */
const largeStats: Scenario = () => {};

/** Crowded links: cards with several sessions and PRs, and epic headers of each width, link count and delivery state. */
const epics: Scenario = (s) => {
  const project = s.projects.create({ title: "Storefront", repository: acme("storefront") });
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const statuses: T3ThreadSnapshot["status"][] = ["working", "done", "failed", "waiting", "idle"];
  let threadCount = 0;
  /** Links `count` threads, the newest first, with the oldest waiting for the user when `asks`. */
  const addThreads = (taskId: string, count: number, asks = false) => {
    for (let i = 0; i < count; i++) {
      threadCount += 1;
      const link = s.links.add(taskId, { value: `t3code://threads/sandbox-env/epics-${threadCount}` }, AGENT);
      s.links.setSnapshot(link.id, {
        title: `${i === 0 ? "Orchestrating" : "Restarted"} the work, session ${count - i}`,
        status: asks && i === count - 1 ? "input" : statuses[i % statuses.length]!,
        lastActivityAt: at(i * 90),
        model: "claude-opus",
        branch: null,
      });
    }
  };
  let sessionCount = 500;
  const addSessions = (taskId: string) => {
    for (const n of [1, 2, 3]) {
      const sessionId = `00000000-0000-4000-8000-${String((sessionCount += 1)).padStart(12, "0")}`;
      const agentSession = { harness: "claude-code" as const, sessionId, cwd: "/home/you/work/storefront" };
      const link = s.links.add(taskId, { agentSession, label: `Attempt ${n}` }, AGENT);
      s.links.setSnapshot(link.id, { status: n === 2 ? "busy" : "not_running", inApp: false });
    }
  };
  const addPr = (taskId: string, number: number, snapshot: Pick<PrSnapshot, "state" | "headRef">) => {
    const link = s.links.add(taskId, { value: `https://github.com/acme/storefront/pull/${number}` }, AGENT);
    s.links.setSnapshot(link.id, {
      ...snapshot,
      title: `Pull request ${number}`,
      checks: "passing",
      reviewDecision: "approved",
      mergeable: "unknown",
      updatedAt: at(0),
    });
  };

  const one = addTask(s, project.id, { title: "One session", status: "in_progress" });
  addThreads(one, 1);
  const five = addTask(s, project.id, { title: "Five sessions and three PRs", status: "in_progress" });
  addThreads(five, 5);
  for (const n of [1, 2, 3]) addPr(five, n, { state: n === 1 ? "merged" : "open", headRef: `feat/part-${n}` });
  const asking = addTask(s, project.id, { title: "Five sessions, the oldest one asking", status: "in_progress" });
  addThreads(asking, 5, true);
  const cli = addTask(s, project.id, { title: "Three CLI sessions", status: "in_progress" });
  addSessions(cli);

  // Started again in another CLI, which asks: it shows although the task has a thread.
  const other = addTask(s, project.id, { title: "Settled thread, Antigravity asking", status: "in_progress" });
  const settled = s.links.add(other, { value: "t3code://threads/sandbox-env/epics-settled" }, AGENT);
  s.links.setSnapshot(settled.id, { title: "First attempt", status: "done", settled: true, lastActivityAt: at(600) });
  const agy = {
    harness: "antigravity" as const,
    sessionId: "00000000-0000-4000-8000-000000000600",
    cwd: "/home/you/work/storefront",
  };
  const agyLink = s.links.add(other, { agentSession: agy, label: "Second attempt" }, AGENT);
  s.links.setSnapshot(agyLink.id, { status: "approval", inApp: false, lastActivityAt: at(5) });
  // Each PR has a Merge or Fix button, which stays beside its number when the row wraps.
  const actions = addTask(s, project.id, { title: "Four PRs with actions", status: "review" });
  for (const n of [4, 5, 6, 7]) {
    const link = s.links.add(actions, { value: `https://github.com/acme/storefront/pull/${n}` }, AGENT);
    s.links.setSnapshot(link.id, {
      state: "open",
      title: `Pull request ${n}`,
      checks: n === 5 ? "failing" : "passing",
      reviewDecision: "approved",
      mergeable: "mergeable",
      mergeMethods: ["squash"],
      autoMergeAllowed: true,
      canMerge: true,
      autoMerge: null,
      baseRef: "main",
      defaultBranch: "main",
      headRef: `feat/part-${n}`,
      headOid: `head-${n}`,
      updatedAt: at(0),
    });
  }

  const long = "that keeps every saved cart, address and voucher in step across devices";
  const all: TaskStatus[] = ["backlog", "planned", "in_progress", "review", "done"];
  const epic = (
    title: string,
    columns: TaskStatus[],
    links: number,
    delivery: "main" | "integration" | "merged",
    tasksEach = 1,
  ) => {
    const created = s.tasks.create({ projectId: project.id, title, kind: "epic", actor: AGENT });
    if (delivery !== "main") s.tasks.setDelivery(created.id, "integration", epicBranchName(created), "user");
    for (const status of columns) {
      for (let i = 1; i <= tasksEach; i++) {
        addTask(s, project.id, { title: `Part ${i}, ${status.replace("_", " ")}`, status, epicId: created.id });
      }
    }
    addThreads(created.id, links, title.startsWith("One column"));
    if (delivery === "merged") {
      addPr(created.id, 100 + created.number, { state: "merged", headRef: epicBranchName(created) });
    }
    return created.id;
  };
  epic(`Five columns ${long}`, all, 8, "integration", 3);
  epic(`Two columns ${long}`, ["in_progress", "review"], 8, "integration");
  epic("Two columns, two links", ["planned", "in_progress"], 2, "main");
  epic(`One column ${long}`, ["review"], 8, "integration");
  epic("One column, no links", ["planned"], 0, "integration");
  addSessions(epic("One column, CLI sessions", ["backlog"], 0, "integration"));
  epic(`Waiting for its merge ${long}`, ["done"], 8, "integration");
  epic("Merged, with a task added since", ["in_progress", "done"], 2, "merged");
  epic(`Merged and finished ${long}`, ["done"], 8, "merged");
};

/**
 * What makes a card show an agent at work on its task and what doesn't, beside each other: one task per state, priority
 * tasks for the one-line cards, epics that show it for their own session or for a task inside, and enough at work at once to
 * judge the whole board. A running Sail run can't be seeded, so the style gallery shows that one.
 */
const working: Scenario = (s) => {
  const project = s.projects.create({ title: "Storefront", repository: acme("storefront") });
  const now = new Date().toISOString();
  let count = 0;
  const thread = (taskId: string, status: T3ThreadSnapshot["status"]) => {
    const link = s.links.add(taskId, { value: `t3code://threads/sandbox-env/working-${(count += 1)}` }, AGENT);
    const title = s.tasks.summary(taskId).title;
    s.links.setSnapshot(link.id, { status, title, lastActivityAt: now, model: "claude-opus", branch: null });
  };
  const session = (
    taskId: string,
    status: AgentSessionSnapshot["status"],
    harness: AgentHarness = "claude-code",
    on?: { id: string; name: string },
    inApp = false,
  ) => {
    const sessionId = `00000000-0000-4000-8000-${String(700 + (count += 1)).padStart(12, "0")}`;
    const agentSession = { harness, sessionId, cwd: "/home/you/work/storefront", ...(on ? { machine: on } : {}) };
    const link = s.links.add(taskId, { agentSession }, AGENT);
    s.links.setSnapshot(link.id, { status, inApp, lastActivityAt: now });
  };
  const task = (title: string, status: TaskStatus = "in_progress", epicId?: string) =>
    addTask(s, project.id, { title, status, epicId, labels: ["ui"] });

  // At work.
  thread(task("Thread at work"), "working");
  thread(task("Thread waiting for its subagents"), "waiting");
  session(task("Claude session at work"), "busy");
  const both = task("One session waits for you, another works");
  thread(both, "input");
  thread(both, "working");
  thread(task("Planning in a thread", "backlog"), "working");
  thread(task("Starting soon, planned in a thread", "planned"), "working");
  const inReview = task("In review, with its pull request ready", "review");
  thread(inReview, "working");
  const pr = s.links.add(inReview, { value: "https://github.com/acme/storefront/pull/21" }, AGENT);
  s.links.setSnapshot(pr.id, {
    state: "open",
    title: "In review, with its pull request ready",
    checks: "passing",
    reviewDecision: "approved",
    mergeable: "mergeable",
    mergeMethods: ["squash"],
    autoMergeAllowed: true,
    canMerge: true,
    autoMerge: null,
    baseRef: "main",
    defaultBranch: "main",
    headRef: "feat/part-21",
    headOid: "head-21",
    updatedAt: now,
  });
  for (const [title, status] of [
    ["Priority, thread at work", "in_progress"],
    ["Priority, session at work", "review"],
  ] as const) {
    const id = task(title, status);
    s.tasks.update(id, { priority: true }, "user");
    if (status === "review") session(id, "busy");
    else thread(id, "working");
  }

  // Not at work.
  const asking = task("Thread waiting for you");
  thread(asking, "input");
  // The session T3 Code runs for it, which is in the middle of a turn while the thread asks.
  session(asking, "busy", "claude-code", undefined, true);
  session(task("Codex session, only open"), "running", "codex");
  thread(task("Thread done"), "done");
  const engine = s.fleet.add({
    instanceId: "00000000-0000-4000-8000-00000000e201",
    name: "Engine",
    prefix: "E",
    routes: [{ kind: "socket", deviceId: "seed-engine" }],
  });
  const away = task("At work when its machine went offline");
  const onEngine = { id: engine.instanceId, name: engine.name };
  session(away, "busy", "claude-code", onEngine);
  s.holds.place(away, engine.id, "user");

  const epic = (title: string) => s.tasks.create({ projectId: project.id, title, kind: "epic", actor: AGENT }).id;
  const own = epic("Epic with its own thread at work");
  task("Nothing on this one", "planned", own);
  task("Nor on this one", "in_progress", own);
  thread(own, "working");
  const inside = epic("Epic with a task at work: fold it");
  thread(task("At work inside the epic", "in_progress", inside), "working");
  task("Not started", "planned", inside);
  // One column wide, with the narrow header, and a finished one, which is a card.
  const narrow = epic("One column wide, with its own session at work");
  task("Still to start", "planned", narrow);
  session(narrow, "busy");
  const finished = epic("Finished, with a session still at work");
  task("Done already", "done", finished);
  session(finished, "busy");
  const awayEpic = epic("Epic at work when its machine went offline");
  task("Nothing on this one either", "planned", awayEpic);
  session(awayEpic, "busy", "claude-code", onEngine);
};

export const SCENARIOS = {
  personal,
  screenshots,
  handback,
  moving,
  merging,
  starting,
  "not-starting": notStarting,
  planning,
  machine,
  branches,
  basic,
  review,
  threads,
  showcase,
  social,
  stats,
  dense,
  huge,
  large,
  "large-stats": largeStats,
  sail,
  crowded,
  epics,
  working,
} satisfies Record<string, Scenario>;
export type ScenarioName = keyof typeof SCENARIOS;

/** The made-up tracker the seeded tasks' keys (SHOP-77, PAY-88) belong to. */
const SEED_TICKET_SYSTEM: TicketSystem = {
  id: "tracker",
  name: "Tracker",
  keyPattern: String.raw`(?:SHOP|PAY)-\d+`,
  urlPattern: String.raw`^https://tracker\.example\.com/browse/((?:SHOP|PAY)-\d+)`,
  linkTemplate: "https://tracker.example.com/browse/{key}",
  autoLink: true,
  importTools: [],
  importInstructions: "",
};

/**
 * The sandbox's server is this computer's Cortex, where the owner is whoever is at it (ADR 0041). The seed writes as that
 * owner, so what only the owner may change (a project's repository, Sail's settings) goes in as it would from the page.
 */
const SEED_SIGN_IN: SignInConfig = {
  provider: { kind: "local" },
  ownerEmail: "",
  origin: null,
  // Nothing is signed in while seeding; the server makes its own secret when it starts.
  cookieSecret: "the seed signs no cookies",
};

export const isScenarioName = (name: string): name is ScenarioName => Object.hasOwn(SCENARIOS, name);

/**
 * Seeds a data dir that no server is using yet: opening the database runs the migrations, so seeding first and
 * starting the server after means they never race.
 */
export function seedDatabase(dbPath: string, scenario: ScenarioName, opts: SeedOptions = {}): void {
  const ctx = createContext({
    role: "cortex",
    signIn: SEED_SIGN_IN,
    dbPath,
    port: 0,
    webPort: 0,
    token: null,
    t3Home: "/nonexistent",
    pollers: false,
    userHome: "/nonexistent",
    sessionDirs: {
      claudeDir: "/nonexistent/.claude",
      copilotDir: "/nonexistent/.copilot",
      antigravityDir: "/nonexistent/.gemini/antigravity-cli",
      antigravityAppDir: "/nonexistent/.gemini/antigravity",
      codexHome: "/nonexistent/.codex",
    },
  });
  try {
    // One transaction for the whole board: each service write joins it rather than committing on its own, which on a
    // Windows runner cost a sync to disk per write (the `huge` board makes over a thousand).
    transaction(ctx.db, () => {
      // Every scenario's tasks link tickets, which need a system to belong to.
      ctx.services.settings.update({ ticketSystems: [SEED_TICKET_SYSTEM] });
      asRequester(requesterOf(LOCAL_OWNER), () =>
        scenario === "large"
          ? seedLarge(ctx.services, ctx.db, opts.largeMachines ? { machines: opts.largeMachines } : {})
          : scenario === "large-stats"
            ? seedLargeStats(ctx.services, ctx.db, opts.largeStatsSize)
            : SCENARIOS[scenario](ctx.services, { dataDir: dirname(dbPath), ...opts }),
      );
      if (scenario === "stats") {
        seedUsage(ctx.services, ctx.db, { cwd: opts.thisComputer?.folder });
        spreadOverWeeks(ctx.db);
        ageLinks(ctx.db);
      }
    });
    // Usage is priced from a seeded LiteLLM list, so the sandbox never needs to fetch one.
    seedModelPrices(dirname(dbPath));
  } finally {
    ctx.db.close();
  }
}
