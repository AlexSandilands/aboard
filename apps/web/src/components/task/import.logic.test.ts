import { TICKET_SYSTEM_PRESETS, type TaskImport } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { importNotice, importPendingLabel, importSourceLabel } from "./import.logic";

const imp = (
  status: TaskImport["status"],
  error: string | null = null,
  sourceUrl = "PROJ-1",
): { import: TaskImport } => ({ import: { status, error, sourceUrl } });

const systems = [TICKET_SYSTEM_PRESETS[0]!.system];

describe("import labels", () => {
  it("names where the import reads from", () => {
    expect(importSourceLabel("PROJ-1", systems)).toBe("Jira PROJ-1");
    expect(importSourceLabel("https://jira.example.com/browse/PROJ-2", systems)).toBe("Jira PROJ-2");
    expect(importSourceLabel("PROJ-1")).toBe("PROJ-1");
    expect(importSourceLabel("https://github.com/acme/app/issues/45")).toBe("GitHub acme/app#45");
    expect(importSourceLabel("https://github.com/acme/app/milestone/7")).toBe("GitHub acme/app milestone 7");
  });

  it("shows fetching only while pending, with the machine that reads it or that it waits for one", () => {
    expect(importPendingLabel(imp("pending"))).toBe("Fetching details…");
    expect(importPendingLabel({ import: { ...imp("pending").import, machine: "engine" } })).toBe("Importing on engine");
    expect(
      importPendingLabel({
        import: { ...imp("pending").import, waiting: "No machine can read it now: engine is offline." },
      }),
    ).toBe("Waiting for a machine");
    expect(importPendingLabel(imp("done"))).toBeNull();
    expect(importPendingLabel({ import: null })).toBeNull();
  });
});

describe("importNotice", () => {
  const child = (status: TaskImport["status"] | null) => ({
    import: status ? { status, error: null, sourceUrl: "PROJ-2" } : null,
  });
  const task = (patch: { import: TaskImport | null }) => ({ kind: "task" as const, children: [], ...patch });
  const epic = (children: Array<{ import: TaskImport | null }>) => ({
    kind: "epic" as const,
    ...imp("done"),
    children,
  });

  it("explains a failure with the reason", () => {
    expect(importNotice(task(imp("failed", "No import tool available")), systems)).toEqual({
      state: "failed",
      title: "Couldn't import Jira PROJ-1",
      text: "No import tool available. The task is usable as it is.",
    });
    expect(importNotice(task(imp("failed", "It timed out.")))?.text).toBe("It timed out. The task is usable as it is.");
  });

  it("says what a running import reads, or what it waits for", () => {
    expect(importNotice(task(imp("pending")), systems)).toEqual({
      state: "pending",
      title: "Fetching details…",
      text: "Reading Jira PROJ-1 to fill in the title, description and labels.",
    });
    const milestone = imp("pending", null, "https://github.com/acme/app/milestone/7");
    expect(importNotice(task(milestone))?.text).toBe(
      "Reading GitHub acme/app milestone 7 to make it an epic of its open issues.",
    );
    const waiting = { import: { ...imp("pending").import, waiting: "Engine is offline." } };
    expect(importNotice(task(waiting), systems)?.text).toBe(
      "Engine is offline. It starts as soon as one can read Jira PROJ-1.",
    );
  });

  it("counts an imported epic's tasks that have finished, while some haven't", () => {
    expect(importNotice(epic([child("done"), child("failed"), child("pending"), child(null)]))).toMatchObject({
      state: "epic",
      title: "Importing the epic's tasks: 2 of 3",
    });
    expect(importNotice(epic([child("done"), child(null)]))).toBeNull();
    expect(importNotice({ ...epic([child("pending")]), kind: "task" })).toBeNull();
  });

  it("says nothing once it is done, or of a task nobody imported", () => {
    expect(importNotice(task(imp("done")))).toBeNull();
    expect(importNotice(task({ import: null }))).toBeNull();
    expect(importNotice({ ...epic([child("pending")]), import: null })).toBeNull();
  });
});
