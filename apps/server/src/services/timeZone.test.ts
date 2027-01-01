import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localTimeZone, type RecurringSchedule } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createContext } from "../context.ts";
import { recurring } from "../sail/automations/recurring.ts";
import { createSailEngine, type SailEngine } from "../sail/engine.ts";
import { createTestHarness } from "../test/harness.ts";
import { onHostIn } from "../test/timeZone.ts";

// A cloud host's clock.
onHostIn("UTC");

const LONDON = "Europe/London";
const NEW_YORK = "America/New_York";
const KOLKATA = "Asia/Kolkata";

const NO_SESSIONS = {
  claudeDir: "/nonexistent",
  copilotDir: "/nonexistent",
  antigravityDir: "/nonexistent",
  antigravityAppDir: "/nonexistent",
  codexHome: "/nonexistent",
};

const daily: RecurringSchedule = { kind: "weekly", days: [0, 1, 2, 3, 4, 5, 6], time: "09:00" };
/** An instant in October 2026, when London is an hour ahead of UTC, New York four behind and Kolkata 5:30 ahead. */
const utc = (day: number, hour: number, minute = 0) => new Date(Date.UTC(2026, 9, day, hour, minute));

const engines: SailEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vi.useRealTimers();
});

/** A cloud server in London at noon there on the 11th, with a rule due every day at 9:00. */
function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(utc(11, 11));
  const h = createTestHarness({ role: "cortex", integrations: { automations: [recurring] } });
  const s = h.services;
  s.settings.update({ timeZone: LONDON });
  const engine = createSailEngine({
    services: () => s,
    bus: h.bus,
    debounceMs: 5,
    tickMs: 1_000_000,
    log: { warn: () => {} },
  });
  engines.push(engine);
  const project = s.projects.create({ title: "Alpha", repository: "github.com/o/alpha" });
  const rule = s.recurring.create(project.id, { name: "Daily bump", taskTitle: "Bump {{date}}", schedule: daily });
  const pass = async (when: Date) => {
    vi.setSystemTime(when);
    await engine.pass();
    await engine.idle();
  };
  const made = () => {
    const tasks = s.tasks.summaries({ projectId: project.id, includeArchived: true });
    // Put away, so that the next slot isn't skipped for an open task.
    for (const t of tasks) if (t.archivedAt === null) s.tasks.update(t.id, { archived: true }, "user");
    return { tasks: tasks.length };
  };
  const due = () => s.recurring.list(project.id)[0]!.nextDueAt;
  const moveTo = (zone: string, when: Date) => {
    vi.setSystemTime(when);
    s.settings.update({ timeZone: zone });
  };
  return { ...h, s, project, rule, pass, made, due, moveTo };
}

describe("a cloud server's clock", () => {
  it("is in its zone again after a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "time-zone-"));
    const { config } = createTestHarness({ role: "cortex" });
    const start = () =>
      createContext({
        ...config,
        dbPath: join(dir, "board.db"),
        pollers: false,
        t3Home: dir,
        sessionDirs: NO_SESSIONS,
      });
    const first = start();
    first.services.settings.update({ timeZone: KOLKATA });
    const changedAt = first.services.settings.timeZoneChangedAt();
    first.db.close();
    process.env.TZ = "UTC";
    const second = start();
    expect(utc(12, 8).getHours()).toBe(13);
    expect(second.services.settings.get().timeZone).toBe(KOLKATA);
    expect(second.services.settings.timeZoneChangedAt()).toBe(changedAt);
    second.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("schedules after the time zone changed", () => {
  it("doesn't repeat what already ran when the clock goes back", async () => {
    const { pass, made, due, moveTo } = setup();
    await pass(utc(12, 8));
    expect(made()).toEqual({ tasks: 1 });

    // 10:00 in London is 5:00 in New York, so 9:00 comes round again.
    moveTo(NEW_YORK, utc(12, 9));
    expect(due()).toBe(utc(13, 13).toISOString());
    await pass(utc(12, 13));
    await pass(utc(13, 12, 59));
    expect(made()).toEqual({ tasks: 1 });
    await pass(utc(13, 13));
    expect(made()).toEqual({ tasks: 2 });
  });
});

describe("setting the time zone", () => {
  const fill = (timeZone: unknown) => ({ method: "POST", json: { timeZone } });
  const set = (timeZone: unknown) => ({ method: "PATCH", json: { timeZone } });

  it("is the owner's alone: an agent may read it", async () => {
    const h = createTestHarness({ role: "cortex" });
    expect((await h.request("/api/settings", set(LONDON))).status).toBe(403);
    expect((await h.request("/api/settings/time-zone", fill(LONDON))).status).toBe(403);
    expect(await (await h.request("/api/settings")).json()).toMatchObject({ timeZone: null });
    expect(localTimeZone()).toBe("UTC");
  });
});
