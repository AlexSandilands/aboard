import type { TaskState } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { lateChanges } from "./lateUpdates.ts";

const step = (id: string, over: object = {}) => ({ id, title: `Step ${id}`, notes: "", status: "todo", ...over });
const state = (
  over: { task?: object; steps?: object[]; links?: object[]; labels?: string[]; reviews?: object[] } = {},
) =>
  ({
    task: {
      title: "T",
      description: "d",
      planContext: "",
      status: "in_progress",
      sail: true,
      attentionRequest: null,
      ...over.task,
    },
    phases: [{ id: "p", title: "P", steps: over.steps ?? [step("a"), step("b")] }],
    links: over.links ?? [],
    labels: over.labels ?? [],
    reviews: over.reviews ?? [],
  }) as unknown as TaskState;

describe("what a machine still says of a task it lost", () => {
  it("is nothing when only the Sail flag moved", () => {
    expect(lateChanges(state(), state({ task: { sail: false, updatedAt: "later" } }))).toEqual([]);
  });

  it("keeps every text in full, and only what was added to a note", () => {
    const before = state({ steps: [step("a", { notes: "First." }), step("b")] });
    const after = state({
      task: {
        status: "review",
        description: "new text",
        attentionRequest: { requestedAt: "t", message: "Which one?" },
      },
      steps: [step("a", { status: "done", notes: "First.\n\nSecond." }), step("c", { status: "in_progress" })],
      links: [{ kind: "pr", url: "https://x/pull/1", label: null }],
      labels: ["server"],
      reviews: [
        {
          id: "r",
          round: 1,
          status: "changes_requested",
          summary: "Two things",
          findings: [{ title: "Bug", status: "open" }],
        },
      ],
    });
    const note = { type: "note", payload: { text: "Handing over" } } as never;
    expect(lateChanges(before, after, [note])).toEqual([
      { what: "moved it from in_progress to review" },
      { what: "changed the description", text: "new text" },
      { what: "asked for you", text: "Which one?" },
      { what: 'marked step 1.1 "Step a" done', text: "Second." },
      { what: 'added step 1.2 "Step c" (in_progress)' },
      { what: 'removed step 1.2 "Step b"' },
      { what: "linked https://x/pull/1", text: "https://x/pull/1" },
      { what: "labelled it server" },
      { what: "review round 1 is changes requested", text: "Two things\n- Bug (open)" },
      { what: "wrote a note", text: "Handing over" },
    ]);
  });
});
