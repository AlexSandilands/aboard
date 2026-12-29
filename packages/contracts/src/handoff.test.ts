import { describe, expect, it } from "vitest";
import { AGENT_HARNESSES } from "./providers/agentSessions.ts";
import { OFFERED_HARNESSES } from "./providers/providers.ts";
import { BRAND } from "./brand.ts";
import {
  customHandoffWritesCode,
  defaultHandoffMode,
  handoffModeError,
  isFollowUpThread,
  sessionWritesCode,
  suggestEpicsPrompt,
  taskBoardUrl,
  taskHandoffPrompt,
  taskReferenceLine,
  taskShortUrl,
  workingBranchLine,
} from "./handoff.ts";
import { MOCKUP_FIRST_SUBAGENT, MOCKUP_FIRST_WORK, PICK_STEP } from "./checkWithUser.ts";
import { DECIDED_HEADING } from "./planDepth.ts";
import type { TaskLink, TaskSummary } from "./schemas.ts";
import { EMPTY_MODEL_TIERS, type SuggestedModel } from "./providers/modelTiers.ts";

const task = { id: "abc-123", number: 9, title: "Hand tasks to agents" };

describe("taskHandoffPrompt", () => {
  it("points a work session at the task and the skill", () => {
    const prompt = taskHandoffPrompt({ task, boardUrl: "http://127.0.0.1:5317/", mode: "work" });
    expect(prompt).toContain(`Let's work on #9 "Hand tasks to agents" from the ${BRAND.id} task board.`);
    expect(prompt).toContain("Board: http://127.0.0.1:5317/?task=abc-123");
    expect(prompt).toContain(`Call get_task("abc-123") on the ${BRAND.id} MCP server first`);
    expect(prompt).toContain("add_note");
    expect(prompt).toContain("never all at the end of a phase");
    expect(prompt).not.toContain("already linked");
    expect(prompt).toContain('link(value: "<thread id>")');
    expect(prompt).toContain("t3_thread_configure");
    expect(prompt).toContain("its ticket with link");
  });

  it("tells a session on a Mockup first task to stop for the pick, and a planning one not to get it", () => {
    const mockup = { ...task, mockupFirst: true };
    const at = (mode: "work" | "plan", over: Partial<typeof mockup> & { autoMerge?: boolean } = {}) =>
      taskHandoffPrompt({ task: { ...mockup, ...over }, boardUrl: "http://x", mode });
    expect(at("work")).toContain(MOCKUP_FIRST_WORK);
    expect(at("work")).toContain("no review round and no pull request");
    expect(at("work", { mockupFirst: false })).not.toContain("Mockup first");
    expect(at("plan")).toContain("don't get my pick now");
    expect(at("plan")).toContain(`last step is "${PICK_STEP}"`);
    expect(at("plan", { mockupFirst: false })).not.toContain("Mockup first");
    // One that never checks may not wait for the user, so its questions are settled while planning.
    expect(at("plan", { mockupFirst: false, autoMerge: true })).toContain("no step may wait for me");
    // A subagent can't ask: it reports the link, and never flags the user by itself.
    const subagent = taskHandoffPrompt({ task: mockup, boardUrl: "http://x", mode: "work", subagent: true });
    expect(subagent).toContain(MOCKUP_FIRST_SUBAGENT);
    expect(subagent).not.toContain("request_attention");
  });

  it("tells a work session not to start a blocked task", () => {
    const free = taskHandoffPrompt({ task: { ...task, blocked: false }, boardUrl: "http://x", mode: "work" });
    expect(free).not.toContain("is blocked");
    const blocked = taskHandoffPrompt({ task: { ...task, blocked: true }, boardUrl: "http://x", mode: "work" });
    expect(blocked).toContain("This task is blocked");
    expect(blocked).toContain("Blocked by");
  });

  it("says which branch a reassigned task goes on on, and which are a record", () => {
    const at = (workingBranch: object) =>
      taskHandoffPrompt({ task: { ...task, workingBranch } as typeof task, boardUrl: "http://x", mode: "work" });
    const forked = at({ name: "feat-laptop", from: "feat", base: "abcdef1234567", retired: ["feat"] });
    expect(forked).toContain("`feat-laptop`, a fresh branch made from `feat` at abcdef1");
    expect(forked).toContain("start from `origin/feat-laptop`");
    expect(forked).toContain("Never push to `feat`: it is kept as a record.");
    expect(at({ name: null, from: null, base: null, retired: [] })).toContain("start a new branch for it.");
    const merged = { kind: "pr", snapshot: { state: "merged", headRef: "feat-laptop" } } as unknown as TaskLink;
    const workingBranch = { name: "feat-laptop", from: "feat", base: "abcdef1234567", retired: ["feat"] };
    const over = workingBranchLine({ links: [merged], workingBranch });
    expect(over).toContain("`feat-laptop` has merged: start a new branch for what is left.");
    expect(over).toContain("Never push to `feat`");
  });

  it("asks a planning session to collaborate and not implement", () => {
    const prompt = taskHandoffPrompt({ task, boardUrl: "http://x", mode: "plan" });
    expect(prompt).toContain("Let's plan #9");
    expect(prompt).toContain("Ask me clarifying questions");
    expect(prompt).toContain("set_plan");
    expect(prompt).toContain("Don't implement anything yet.");
    // Printed before the questions and restated last, so apps that fold a finished turn keep it in view.
    expect(prompt).toContain("Print it in full as its own message first");
    expect(prompt).toContain("restates the plan you saved");
  });

  it("has a quick plan decided by the agent, which asks only what is really the user's", () => {
    const at = (over: object = {}, planDepth: "quick" | "with_user" = "quick") =>
      taskHandoffPrompt({ task: { ...task, ...over }, boardUrl: "http://x", mode: "plan", planDepth });
    const prompt = at();
    expect(prompt).toContain(`Write a quick plan for #9 "Hand tasks to agents" from the ${BRAND.id} task board`);
    expect(prompt).toContain('Call get_task("abc-123")');
    expect(prompt).toContain("without showing me a draft or getting my agreement");
    expect(prompt).toContain("Stop and ask only when something is really mine to decide");
    // A task has one request at a time: another agent's is neither replaced nor cleared.
    expect(prompt).toContain("only if a fresh get_task shows no Needs attention line");
    expect(prompt).toContain("only if you flagged it and get_task still shows your message there, clear the flag");
    expect(prompt).toContain("Don't save that task's plan or move it until I answer");
    expect(prompt).toContain("comes first wherever a skill");
    expect(prompt).toContain(`"${DECIDED_HEADING}" heading in the plan context`);
    expect(prompt).toContain("Don't set the Sail flag");
    expect(prompt).toContain("Don't implement anything.");
    expect(prompt).toContain('label: "Planning #9"');
    expect(prompt).not.toMatch(/together|clarifying|ask me whether|once I've answered/);
    // Planning with the user is the default, and says nothing of the other.
    expect(at({}, "with_user")).toBe(taskHandoffPrompt({ task, boardUrl: "http://x", mode: "plan" }));
    expect(at({}, "with_user")).not.toContain("quick plan");
    // What the task's Check with me asks of the plan holds for both.
    expect(at({ mockupFirst: true })).toContain(`last step is "${PICK_STEP}"`);
    expect(at({ autoMerge: true })).toContain("no step may wait for me");
    expect(at({ autoMerge: true })).not.toContain("settle everything now");
  });

  it("leaves the depth out of every prompt but planning", () => {
    const at = (planDepth?: "quick") => taskHandoffPrompt({ task, boardUrl: "http://x", mode: "work", planDepth });
    expect(at("quick")).toBe(at());
  });

  it("tells a board-started thread it is already linked, instead of asking it to link itself", () => {
    const prompt = taskHandoffPrompt({ task, boardUrl: "http://x", mode: "work", linkedThread: true });
    expect(prompt).toContain("already linked to the task");
    expect(prompt).not.toContain("t3Thread");
  });

  it("tells a board-started CLI session it is linked, without the model line or asking it to link itself", () => {
    const suggested = { ...task, suggestedModel: { tier: "deep" as const, reason: null } };
    for (const mode of ["work", "plan"] as const) {
      const prompt = taskHandoffPrompt({ task: suggested, boardUrl: "http://x", mode, linkedSession: true });
      expect(prompt).toContain("The board started this session and already linked it to the task");
      expect(prompt).toContain("its ticket with link");
      expect(prompt).not.toContain("agentSession");
      expect(prompt).not.toContain("t3Thread");
      expect(prompt).not.toContain("Suggested model");
    }
  });

  it("tells a board-started Codex session to link itself, as Codex picks its own session id", () => {
    for (const mode of ["work", "plan"] as const) {
      const prompt = taskHandoffPrompt({
        task,
        boardUrl: "http://x",
        mode,
        linkedSession: true,
        sessionHarness: "codex",
      });
      expect(prompt).toContain("The board started this Codex session but couldn't link it");
      expect(prompt).toContain(
        `harness: "codex", sessionId: $CODEX_THREAD_ID, cwd: your working directory}, label: "${mode === "plan" ? "Planning" : "Implementing"} #${task.number}"`,
      );
      expect(prompt).not.toContain("already linked");
    }
    const epic = taskHandoffPrompt({
      task: { ...task, kind: "epic" },
      boardUrl: "http://x",
      mode: "orchestrate",
      linkedSession: true,
      sessionHarness: "codex",
    });
    expect(epic).toContain(`link it to the epic yourself first`);
    expect(epic).toContain(`label: "Orchestrating #${task.number}"`);
    const followup = taskHandoffPrompt({
      task: { ...task, status: "done" },
      boardUrl: "http://x",
      mode: "followup",
      linkedSession: true,
      sessionHarness: "codex",
    });
    expect(followup).toContain(`label: "Follow-up on #${task.number}"`);
    // A Claude Code session the board started was linked by it.
    expect(
      taskHandoffPrompt({
        task,
        boardUrl: "http://x",
        mode: "work",
        linkedSession: true,
        sessionHarness: "claude-code",
      }),
    ).toContain("already linked it to the task");
  });

  it("tells work and planning sessions to ask before flagging the task for Sail", () => {
    for (const mode of ["work", "plan"] as const) {
      const prompt = taskHandoffPrompt({ task, boardUrl: "http://x", mode });
      expect(prompt).toContain("asks about the Sail flag, ask me");
    }
  });

  it("makes the screen capture step required, looked at, and attached with update_step", () => {
    for (const subagent of [false, true]) {
      const prompt = taskHandoffPrompt({ task, boardUrl: "http://x", mode: "work", subagent });
      expect(prompt).toContain("Screen capture step (UI tasks do), it is required");
      expect(prompt).toContain("look at every one");
      expect(prompt).toContain("JPEG or WebP");
      expect(prompt).toContain(
        'update_step(step, status: "done", images: [absolute paths], captions: [what each shows])',
      );
    }
    expect(taskHandoffPrompt({ task, boardUrl: "http://x", mode: "plan" })).not.toContain("Screen capture");
  });

  it("asks a session to link itself under a name saying what it does", () => {
    const work = taskHandoffPrompt({ task, boardUrl: "http://x", mode: "work" });
    expect(work).toContain(`link(agentSession: {harness, sessionId, cwd}, label: "Implementing #9")`);
    // Every harness whose agents can link themselves, with the variable its id is in.
    for (const { idEnvVar } of OFFERED_HARNESSES.map((h) => AGENT_HARNESSES[h])) expect(work).toContain(`$${idEnvVar}`);
    const plan = taskHandoffPrompt({ task, boardUrl: "http://x", mode: "plan" });
    expect(plan).toContain(`label: "Planning #9"`);
  });

  it("asks a planning session to link itself too", () => {
    expect(taskHandoffPrompt({ task, boardUrl: "http://x", mode: "plan" })).toContain('link(value: "<thread id>")');
  });
});

describe("subagent work prompt", () => {
  const suggestedModel: SuggestedModel = { tier: "light", reason: "Small" };
  const prompt = taskHandoffPrompt({
    task: { ...task, suggestedModel },
    boardUrl: "http://x",
    mode: "work",
    subagent: true,
  });

  it("reports back instead of asking the user or running the review loop", () => {
    expect(prompt).toContain("You are a subagent");
    expect(prompt).toContain(`Call get_task("abc-123")`);
    expect(prompt).toContain("mark the step blocked");
    expect(prompt).toContain("never all at the end of a phase");
    expect(prompt).toContain(
      "don't run the review loop and don't open a pull request, even though the result describes the loop and a self-review",
    );
    expect(prompt).toContain("end your reply with a short report");
  });

  it("leaves out the model line and T3 thread linking, which belong to the orchestrator", () => {
    expect(prompt).not.toContain("Suggested model");
    expect(prompt).not.toContain("link(t3Thread");
    expect(prompt).toContain("Don't link a T3 thread");
    expect(prompt).not.toContain("--base");
  });

  it("leaves the Sail flag to the user", () => {
    expect(prompt).toContain("Don't set the task's Sail flag");
  });
});

describe("orchestrate prompt", () => {
  const epic = { id: "epic-1", number: 7, title: "Epics", kind: "epic" as const };
  const prompt = taskHandoffPrompt({ task: epic, boardUrl: "http://x", mode: "orchestrate" });

  it("starts from the epic overview and plans unplanned tasks with the user first", () => {
    expect(prompt).toContain(`Let's run the epic #7 "Epics"`);
    expect(prompt).toContain(`epic_overview("epic-1")`);
    expect(prompt).toContain("save each with set_plan (with suggestedModel) and move_task it to planned");
  });

  it("offers T3 threads first, then subagents, then prompts to paste, without assuming one harness", () => {
    const t3 = prompt.indexOf("for the tasks epic_overview says start_task_thread can start: start_task_thread(task)");
    const subagents = prompt.indexOf("get_handoff_prompt(task, subagent: true)");
    const manual = prompt.indexOf("give me get_handoff_prompt(task)");
    expect(t3).toBeGreaterThan(0);
    expect(subagents).toBeGreaterThan(t3);
    expect(manual).toBeGreaterThan(subagents);
    expect(prompt).toContain("Claude Code's Agent tool, or your harness's equivalent");
    expect(prompt).toContain("own git worktree");
    expect(prompt).toContain("use message_task_thread for a T3 thread");
  });

  it("runs the review loop for subagent tasks and leaves the epic itself alone", () => {
    expect(prompt).toContain("call start_review(task) for the open round's reviewer brief");
    expect(prompt).toContain("fresh reviewer subagent working in the task's worktree");
    expect(prompt).toContain("resolve_finding");
    expect(prompt).toContain("the board's own reviewer has it");
    expect(prompt).toContain("if its latest round was already submitted");
    expect(prompt).toContain("Don't set_plan, move or review the epic itself");
  });

  it("links the orchestrator's own thread to the epic unless the board already did", () => {
    expect(prompt).toContain("link this thread to #7");
    const linked = taskHandoffPrompt({ task: epic, boardUrl: "http://x", mode: "orchestrate", linkedThread: true });
    expect(linked).toContain("already linked to the epic");
    expect(linked).not.toContain("t3Thread");
  });

  it("has the orchestrator link its own Claude Code or Copilot session, unless the board started it", () => {
    expect(prompt).toContain('label: "Orchestrating #7"');
    const started = taskHandoffPrompt({ task: epic, boardUrl: "http://x", mode: "orchestrate", linkedSession: true });
    expect(started).toContain("The board started this session and already linked it to the epic");
    expect(started).not.toContain("agentSession");
    expect(started).not.toContain("t3Thread");
  });
});

describe("follow-up prompt", () => {
  const pr = {
    id: "l1",
    taskId: "abc-123",
    kind: "pr" as const,
    url: "https://github.com/o/r/pull/5",
    label: null,
    syncedAt: null,
    createdAt: "",
    ref: null,
    snapshot: null,
  };
  const done = { ...task, status: "done" as const, links: [pr] };

  it("asks the user what to do and leaves the task alone", () => {
    const prompt = taskHandoffPrompt({ task: done, boardUrl: "http://x", mode: "followup" });
    expect(prompt).toContain(`Let's follow up on #9 "Hand tasks to agents"`);
    expect(prompt).toContain('get_task("abc-123")');
    expect(prompt).toContain("Its pull request: https://github.com/o/r/pull/5.");
    expect(prompt).toContain("on the default branch");
    expect(prompt).toContain("Don't move the task");
    expect(prompt).toContain("add_to_backlog");
    expect(prompt).toContain('label: "Follow-up on #9"');
    expect(prompt).toContain("Don't link a T3 thread");
    expect(prompt).not.toContain("--base");
    expect(prompt).not.toContain("set_plan");
  });

  it("points at the epic's branch while the code is only there", () => {
    const prompt = taskHandoffPrompt({
      task: { ...done, parent: { id: "e", number: 3, title: "Epic" }, integrationBranch: "epic/3-epic" },
      boardUrl: "http://x",
      mode: "followup",
      codeBranch: "epic/3-epic",
    });
    expect(prompt).toContain("integration branch `epic/3-epic` of epic #3");
    expect(prompt).toContain("`origin/epic/3-epic`");
    expect(prompt).toContain("open a pull request against `epic/3-epic` (`gh pr create --base epic/3-epic`)");
    expect(prompt).not.toContain("on the default branch,");
  });

  it("points at the target branch while the code is only there", () => {
    const prompt = taskHandoffPrompt({
      task: { ...done, targetBranch: "develop" },
      boardUrl: "http://x",
      mode: "followup",
      codeBranch: "develop",
    });
    expect(prompt).toContain("It merged into `develop`, its target branch");
    expect(prompt).toContain("(`gh pr create --base develop`)");
    expect(prompt).not.toContain("epic");
  });

  it("says when the board linked the session or thread", () => {
    const session = taskHandoffPrompt({ task: done, boardUrl: "http://x", mode: "followup", linkedSession: true });
    expect(session).toContain("already linked it to the task");
    expect(session).not.toContain("link(agentSession");
    const thread = taskHandoffPrompt({ task: done, boardUrl: "http://x", mode: "followup", linkedThread: true });
    expect(thread).toContain("This thread is already linked");
  });

  it("says a task in Review may only be on its PR's branch", () => {
    const prompt = taskHandoffPrompt({ task: { ...done, status: "review" }, boardUrl: "http://x", mode: "followup" });
    expect(prompt).toContain("Its work is in Review.");
    expect(prompt).toContain("only on its pull request's branch");
  });
});

describe("handoffModeError", () => {
  it("refuses every prompt for a manual task", () => {
    for (const mode of ["work", "plan"] as const) {
      expect(handoffModeError({ number: 7, kind: "task", manual: true }, mode)).toContain("is a manual task");
    }
  });

  it("orchestrates epics only, and gives subagents work prompts only", () => {
    expect(handoffModeError({ number: 7, kind: "epic" }, "orchestrate")).toBeNull();
    expect(handoffModeError({ number: 7, kind: "epic" }, "work")).toContain("is an epic");
    expect(handoffModeError({ number: 9, kind: "task" }, "orchestrate")).toContain("isn't an epic");
    expect(handoffModeError({ number: 9 }, "work", true)).toBeNull();
    expect(handoffModeError({ number: 9 }, "plan", true)).toContain("Only work prompts go to subagents");
    expect(handoffModeError({ number: 9, progress: { done: 0, total: 0 } }, "work", true)).toContain("has no plan yet");
    expect(handoffModeError({ number: 9, progress: { done: 0, total: 0 } }, "work")).toBeNull();
  });

  it("follows up on finished tasks only, never in a subagent or on an epic", () => {
    expect(handoffModeError({ number: 9, kind: "task", status: "done" }, "followup")).toBeNull();
    expect(handoffModeError({ number: 9, kind: "task", status: "review" }, "followup")).toBeNull();
    expect(handoffModeError({ number: 9, kind: "task", status: "in_progress" }, "followup")).toContain(
      "isn't finished",
    );
    expect(handoffModeError({ number: 7, kind: "epic", status: "done" }, "followup")).toContain("is an epic");
    expect(handoffModeError({ number: 9, status: "done" }, "followup", true)).toContain(
      "Only work prompts go to subagents",
    );
    expect(handoffModeError({ number: 9, status: "done", manual: true }, "followup")).toContain("is a manual task");
  });
});

describe("defaultHandoffMode", () => {
  it("orchestrates epics", () => {
    expect(defaultHandoffMode({ kind: "epic", status: "backlog", progress: { done: 0, total: 0 } })).toBe(
      "orchestrate",
    );
  });

  it("plans backlog and plan-less tasks, works otherwise", () => {
    expect(defaultHandoffMode({ status: "backlog", progress: { done: 0, total: 3 } })).toBe("plan");
    expect(defaultHandoffMode({ status: "planned", progress: { done: 0, total: 0 } })).toBe("plan");
    expect(defaultHandoffMode({ status: "in_progress", progress: { done: 1, total: 3 } })).toBe("work");
    expect(defaultHandoffMode({ status: "review", progress: { done: 3, total: 3 } })).toBe("work");
  });

  it("follows up on Done tasks, but still orchestrates a Done epic", () => {
    expect(defaultHandoffMode({ status: "done", progress: { done: 3, total: 3 } })).toBe("followup");
    expect(defaultHandoffMode({ status: "done", progress: { done: 0, total: 0 } })).toBe("followup");
    expect(defaultHandoffMode({ kind: "epic", status: "done", progress: { done: 0, total: 0 } })).toBe("orchestrate");
  });
});

it("taskBoardUrl encodes the id and trims trailing slashes", () => {
  expect(taskBoardUrl("http://h:1//", "a b")).toBe("http://h:1/?task=a%20b");
});

it("taskReferenceLine points at the task by uuid", () => {
  expect(taskReferenceLine({ task, boardUrl: "http://127.0.0.1:5317/" })).toBe(
    [
      `#9 "Hand tasks to agents"`,
      "Board: http://127.0.0.1:5317/?task=abc-123",
      `Call get_task("abc-123") on the ${BRAND.id} MCP server, then continue from the current step.`,
    ].join("\n"),
  );
});

describe("suggested model in the prompt", () => {
  const tiers = {
    ...EMPTY_MODEL_TIERS,
    standard: {
      description: null,
      t3: { selection: { instanceId: "claude", model: "sonnet", options: [] }, label: "Claude Sonnet 5.5" },
    },
    deep: { description: "Opus 5.5, high effort", t3: null },
  };

  it("names the tier's description, else its T3 label, else the bare tier, in a copied work prompt", () => {
    const work = (suggestedModel: SuggestedModel, modelTiers = tiers) =>
      taskHandoffPrompt({ task: { ...task, suggestedModel }, boardUrl: "http://x", mode: "work", modelTiers });
    expect(work({ tier: "deep", reason: "Touches the migration runner." })).toContain(
      "Suggested model: deep (Opus 5.5, high effort): Touches the migration runner. Switch your session's model if it differs.",
    );
    expect(work({ tier: "standard", reason: null })).toContain("Suggested model: standard (Claude Sonnet 5.5). Switch");
    expect(work({ tier: "light", reason: null })).toContain("Suggested model: light. Switch");
  });

  it("leaves it out of planning prompts, board-started threads and tasks without one", () => {
    const suggested = { ...task, suggestedModel: { tier: "deep" as const, reason: null } };
    expect(taskHandoffPrompt({ task: suggested, boardUrl: "http://x", mode: "plan" })).not.toContain("Suggested model");
    expect(
      taskHandoffPrompt({ task: suggested, boardUrl: "http://x", mode: "work", linkedThread: true }),
    ).not.toContain("Suggested model");
    expect(taskHandoffPrompt({ task, boardUrl: "http://x", mode: "work" })).not.toContain("Suggested model");
  });
});

describe("suggestEpicsPrompt", () => {
  const prompt = suggestEpicsPrompt({ project: { id: "p-1", title: "Billing API" }, boardUrl: "http://x//" });

  it("reads the project's open tasks and existing epics, then proposes groups for the user to agree", () => {
    expect(prompt).toContain("group the open work in the Billing API project");
    expect(prompt).toContain("Board: http://x/");
    expect(prompt).toContain(`board_overview(projectId: "p-1")`);
    expect(prompt).toContain(`create_epic(projectId: "p-1"`);
    expect(prompt).toContain("leave tasks already in an epic where they are");
    expect(prompt).toContain("Wait for me to agree");
    expect(prompt).toContain("create_epic");
    expect(prompt).toContain(`update_task(task, epic: "#N")`);
  });

  it("only groups, without planning or starting anything", () => {
    expect(prompt).toContain("Don't plan, start or move any task");
    expect(prompt).not.toContain("set_plan(");
  });
});

describe("a target branch in the prompts", () => {
  const work = (target: Partial<TaskSummary>) =>
    taskHandoffPrompt({ task: { ...task, kind: "task", ...target }, boardUrl: "http://x", mode: "work" });

  it("says where the work starts and where its pull request goes, and what decided it", () => {
    const own = work({ targetBranch: "release/2.1", projectTargetBranch: "develop" });
    expect(own).toContain("This task's target branch is `release/2.1`: start from `origin/release/2.1`");
    expect(own).toContain("`gh pr create --base release/2.1`");
    expect(own).not.toContain("develop");
    expect(work({ projectTargetBranch: "develop" })).toContain("This project's work goes into `develop`: start from");
    expect(work({})).not.toContain("--base");
  });

  it("goes before the epic's branch, and never promises that Sail merges", () => {
    const own = work({ targetBranch: "develop", integrationBranch: "epic/4-checkout" });
    expect(own).not.toContain("epic/4-checkout");
    expect(own).not.toContain("Sail merges");
    expect(own).toContain("Don't merge it yourself.");
  });
});

describe("integration branch delivery in the prompts", () => {
  const inEpic = {
    ...task,
    kind: "task" as const,
    parent: { id: "e", number: 4, title: "Checkout" },
    integrationBranch: "epic/4-checkout",
  };

  it("tells work sessions and subagents to branch from the epic's branch and open their PR against it", () => {
    for (const prompt of [
      taskHandoffPrompt({ task: inEpic, boardUrl: "http://x", mode: "work" }),
      taskHandoffPrompt({ task: inEpic, boardUrl: "http://x", mode: "work", subagent: true }),
    ]) {
      expect(prompt).toContain("epic #4, which is delivered through the integration branch `epic/4-checkout`");
      expect(prompt).toContain("gh pr create --base epic/4-checkout");
      expect(prompt).toContain("don't merge it yourself");
    }
    expect(taskHandoffPrompt({ task: inEpic, boardUrl: "http://x", mode: "plan" })).not.toContain("epic/4-checkout");
    expect(taskHandoffPrompt({ task, boardUrl: "http://x", mode: "work" })).not.toContain("integration branch");
  });

  it("tells the orchestrator about the branch, or to ask about delivery when nobody chose one", () => {
    const epic = { ...task, kind: "epic" as const };
    const branch = taskHandoffPrompt({
      task: { ...epic, delivery: "integration", integrationBranch: "epic/9-hand" },
      boardUrl: "http://x",
      mode: "orchestrate",
    });
    expect(branch).toContain("This epic is delivered through the integration branch `epic/9-hand`");
    expect(branch).not.toContain("delivery isn't chosen");
    const unchosen = taskHandoffPrompt({
      task: { ...epic, delivery: null },
      boardUrl: "http://x",
      mode: "orchestrate",
    });
    expect(unchosen).toContain("If epic_overview says the epic's delivery isn't chosen, ask me");
    const main = taskHandoffPrompt({ task: { ...epic, delivery: "main" }, boardUrl: "http://x", mode: "orchestrate" });
    expect(main).not.toContain("integration branch");
  });

  it("tells the orchestrator where tasks go that don't follow the epic, whichever way it is delivered", () => {
    const epic = { ...task, kind: "epic" as const };
    const told = (over: Partial<typeof epic> & Record<string, unknown>) =>
      taskHandoffPrompt({ task: { ...epic, ...over }, boardUrl: "http://x", mode: "orchestrate" });
    for (const over of [
      { delivery: null },
      { delivery: "main" as const },
      { delivery: "integration" as const, integrationBranch: "epic/9-hand" },
    ]) {
      expect(told(over)).toContain(
        "A task whose get_task has a `Target:` line goes into the branch that names instead",
      );
    }
    expect(told({ delivery: "main" })).toContain("Each task starts from the default branch");
    expect(told({ delivery: "main", projectTargetBranch: "develop" })).toContain(
      "Each task starts from `origin/develop`, this project's target branch,",
    );
    // The epic's branch comes before the project's.
    const both = told({ delivery: "integration", integrationBranch: "epic/9-hand", projectTargetBranch: "develop" });
    expect(both).not.toContain("origin/develop");
  });
});

describe("which sessions write code (ADR 0020)", () => {
  it("is work and fixing a PR; planning, a follow-up and an epic's orchestrating session write none", () => {
    expect(sessionWritesCode("work")).toBe(true);
    expect(sessionWritesCode("fix")).toBe(true);
    expect(sessionWritesCode("plan")).toBe(false);
    expect(sessionWritesCode("followup")).toBe(false);
    expect(sessionWritesCode("orchestrate")).toBe(false);
  });

  it("follows a custom hand-off's workspace unless it says: a worktree writes code, the checkout doesn't", () => {
    expect(customHandoffWritesCode({ workspace: "new_worktree" })).toBe(true);
    expect(customHandoffWritesCode({ workspace: "task_worktree" })).toBe(true);
    expect(customHandoffWritesCode({ workspace: "current" })).toBe(false);
    expect(customHandoffWritesCode({ workspace: "current", writesCode: true })).toBe(true);
    expect(customHandoffWritesCode({ workspace: "new_worktree", writesCode: false })).toBe(false);
  });
});

describe("isFollowUpThread (#234)", () => {
  it("counts a thread asked as a follow-up only on finished work, which then writes no code and moves nothing", () => {
    expect(isFollowUpThread("review", true)).toBe(true);
    expect(isFollowUpThread("done", true)).toBe(true);
    expect(isFollowUpThread("in_progress", true)).toBe(false);
    expect(isFollowUpThread("review", false)).toBe(false);
    expect(isFollowUpThread("review", undefined)).toBe(false);
  });
});

describe("taskShortUrl", () => {
  it("names the task by its number", () => {
    expect(taskShortUrl("http://127.0.0.1:4317", { number: 378 })).toBe("http://127.0.0.1:4317/?task=378");
    expect(taskShortUrl("http://127.0.0.1:4317/", { number: 378, numberPrefix: "" })).toBe(
      "http://127.0.0.1:4317/?task=378",
    );
  });

  it("keeps a machine's prefix", () => {
    expect(taskShortUrl("http://127.0.0.1:4317", { number: 7, numberPrefix: "E" })).toBe(
      "http://127.0.0.1:4317/?task=E7",
    );
  });
});
