import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SAIL_DIGEST, SAIL_RECURRING, localTimeZone, type RecurringSchedule } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createContext } from "../context.ts";
import { digest } from "../sail/automations/digest.ts";
import { recurring } from "../sail/automations/recurring.ts";
import { createSailEngine, type SailEngine } from "../sail/engine.ts";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";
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

/** A cloud server in London at noon there on the 11th, with a rule and the digest due every day at 9:00. */
function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(utc(11, 11));
  const h = createTestHarness({ role: "cortex", integrations: { automations: [recurring, digest] } });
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
  const template = s.templates.create({ name: "Bump", titlePattern: "Bump {{date}}" });
  const rule = s.recurring.create(project.id, { name: "Daily bump", templateId: template.id, schedule: daily });
  s.sail.setScope("board", null, SAIL_DIGEST, { mode: "on", config: { time: "09:00", weekdaysOnly: false } });
  const pass = async (when: Date) => {
    vi.setSystemTime(when);
    await engine.pass();
    await engine.idle();
  };
  const made = () => {
    const tasks = s.tasks.summaries({ projectId: project.id, includeArchived: true });
    // Put away, so that the next slot isn't skipped for an open task.
    for (const t of tasks) if (t.archivedAt === null) s.tasks.update(t.id, { archived: true }, "user");
    return { tasks: tasks.length, digests: s.digests.list().items.length };
  };
  const due = () => s.recurring.list(project.id)[0]!.nextDueAt;
  const moveTo = (zone: string, when: Date) => {
    vi.setSystemTime(when);
    s.settings.update({ timeZone: zone });
  };
  return { ...h, s, project, template, rule, pass, made, due, moveTo };
}

describe("a cloud server's clock", () => {
  it("goes to the zone at once, and to another", () => {
    const { s } = setup();
    expect(localTimeZone()).toBe(LONDON);
    expect(utc(12, 8).getHours()).toBe(9);
    expect(s.settings.get().timeZone).toBe(LONDON);
    s.settings.update({ timeZone: NEW_YORK });
    expect(utc(12, 8).getHours()).toBe(4);
  });

  it("keeps the host's clock while no zone is set", () => {
    const { services } = createTestHarness({ role: "cortex" });
    expect(services.settings.get().timeZone).toBeNull();
    expect(services.settings.timeZoneChangedAt()).toBeNull();
    expect(localTimeZone()).toBe("UTC");
  });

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

  it("stays where it was when the write that moves it fails", () => {
    const { s } = setup();
    expect(() =>
      s.settings.update({
        timeZone: NEW_YORK,
        savedViews: [
          { id: "a", name: "Same", filters: {} },
          { id: "b", name: "same", filters: {} },
        ] as never,
      }),
    ).toThrow(/already exists/);
    expect(localTimeZone()).toBe(LONDON);
    expect(s.settings.get().timeZone).toBe(LONDON);
  });

  it("stays out of backup files", () => {
    const { s } = setup();
    expect(s.backup.dump().settings.map((r) => r.key)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^timeZone/)]),
    );
  });
});

describe("schedules after the time zone changed", () => {
  it("doesn't repeat what already ran when the clock goes back", async () => {
    const { pass, made, due, moveTo } = setup();
    await pass(utc(12, 8));
    expect(made()).toEqual({ tasks: 1, digests: 1 });

    // 10:00 in London is 5:00 in New York, so 9:00 comes round again.
    moveTo(NEW_YORK, utc(12, 9));
    expect(due()).toBe(utc(13, 13).toISOString());
    await pass(utc(12, 13));
    await pass(utc(13, 12, 59));
    expect(made()).toEqual({ tasks: 1, digests: 1 });
    await pass(utc(13, 13));
    expect(made()).toEqual({ tasks: 2, digests: 2 });
  });

  it("knows what already ran after the rule's marker moved past it", async () => {
    const { s, rule, pass, made, due, moveTo } = setup();
    await pass(utc(12, 8));
    vi.setSystemTime(utc(12, 8, 30));
    s.recurring.update(rule.id, { enabled: false });
    s.recurring.update(rule.id, { enabled: true });
    moveTo(NEW_YORK, utc(12, 9));
    expect(due()).toBe(utc(13, 13).toISOString());
    await pass(utc(12, 14));
    expect(made()).toEqual({ tasks: 1, digests: 1 });
  });

  it("runs what hadn't run yet at its hour on the clock that went back", async () => {
    const { s, project, template, pass, moveTo } = setup();
    vi.setSystemTime(utc(12, 11));
    // Noon in London: its 9:00 has passed there, but not in New York.
    const late = s.recurring.create(project.id, { name: "Late", templateId: template.id, schedule: daily });
    moveTo(NEW_YORK, utc(12, 11, 5));
    expect(s.recurring.list(project.id).find((r) => r.id === late.id)?.nextDueAt).toBe(utc(12, 13).toISOString());
    await pass(utc(12, 13));
    expect(s.sail.runsForProject(project.id).filter((r) => r.automation === SAIL_RECURRING)).toHaveLength(2);
  });

  it("skips today's when the clock jumps past it", async () => {
    const { pass, made, due, moveTo } = setup();
    await pass(utc(11, 12));
    // 8:00 in London is 12:30 in Kolkata.
    moveTo(KOLKATA, utc(12, 7));
    expect(due()).toBe(utc(13, 3, 30).toISOString());
    await pass(utc(12, 7, 1));
    await pass(utc(12, 8));
    expect(made()).toEqual({ tasks: 0, digests: 0 });
    await pass(utc(13, 3, 30));
    expect(made()).toEqual({ tasks: 1, digests: 1 });
  });

  it("leaves them alone when the new name is the same zone", async () => {
    const { s, pass, moveTo, due } = setup();
    moveTo("Asia/Calcutta", utc(12, 12));
    const changedAt = s.settings.timeZoneChangedAt();
    const before = due();
    // Due, but not dealt with yet: that isn't lost to a change of name.
    moveTo(KOLKATA, utc(13, 3, 31));
    expect(s.settings.get().timeZone).toBe(KOLKATA);
    expect(s.settings.timeZoneChangedAt()).toBe(changedAt);
    expect(due()).toBe(before);
    await pass(utc(13, 3, 32));
    expect(s.digests.list().items).toHaveLength(1);
  });

  it("keeps the hour over summer time", async () => {
    const { pass, due, made } = setup();
    // London's clock goes back on Sunday the 25th.
    await pass(utc(24, 8));
    expect(due()).toBe(utc(25, 9).toISOString());
    await pass(utc(25, 8, 59));
    expect(made()).toEqual({ tasks: 1, digests: 1 });
    await pass(utc(25, 9));
    expect(made()).toEqual({ tasks: 2, digests: 2 });
  });
});

describe("setting the time zone", () => {
  const fill = (timeZone: unknown) => ({ method: "POST", json: { timeZone } });
  const set = (timeZone: unknown) => ({ method: "PATCH", json: { timeZone } });

  it("is filled in by the first browser only", async () => {
    const h = createTestHarness({ role: "cortex" });
    const [one, two] = [await signInBrowser(h), await signInBrowser(h)];
    const answers = await Promise.all([
      one.request("/api/settings/time-zone", fill(LONDON)),
      two.request("/api/settings/time-zone", fill(NEW_YORK)),
    ]);
    const results = (await Promise.all(answers.map((r) => r.json()))) as Array<{
      filled: boolean;
      settings: { timeZone: string };
    }>;
    // The two race: either may be handled first, and the other is told the zone is set already, and to what.
    const winner = results.find((r) => r.filled)?.settings.timeZone;
    expect([LONDON, NEW_YORK]).toContain(winner);
    expect(results.filter((r) => r.filled)).toHaveLength(1);
    expect(results.map((r) => r.settings.timeZone)).toEqual([winner, winner]);
    expect(localTimeZone()).toBe(winner);
    // Changing it is something else.
    expect((await two.request("/api/settings", set(NEW_YORK))).status).toBe(200);
    expect(localTimeZone()).toBe(NEW_YORK);
  });

  it.each(["Nowhere/Town", "+05:30", "europe/london", "asia/kolkata", "utc", "", null])("refuses %j", async (zone) => {
    const h = createTestHarness({ role: "cortex" });
    const browser = await signInBrowser(h);
    expect((await browser.request("/api/settings", set(zone))).status).toBe(400);
    expect((await browser.request("/api/settings/time-zone", fill(zone))).status).toBe(400);
    expect(h.services.settings.get().timeZone).toBeNull();
    expect(localTimeZone()).toBe("UTC");
  });

  it("is told to every open window, before the schedules they refetch", () => {
    const h = createTestHarness({ role: "cortex" });
    const told = () => h.events.splice(0).filter((e) => e.type === "time_zone.changed" || e.type === "sail.changed");
    h.services.settings.fillTimeZone(LONDON);
    expect(told()).toMatchObject([{ type: "time_zone.changed", timeZone: LONDON }, { type: "sail.changed" }]);
    h.services.settings.update({ timeZone: NEW_YORK });
    expect(told()).toMatchObject([{ type: "time_zone.changed", timeZone: NEW_YORK }, { type: "sail.changed" }]);
    // Nothing was filled in, so there is nothing to tell.
    h.services.settings.fillTimeZone(LONDON);
    expect(told()).toEqual([]);
  });

  it("is the owner's alone: an agent may read it", async () => {
    const h = createTestHarness({ role: "cortex" });
    expect((await h.request("/api/settings", set(LONDON))).status).toBe(403);
    expect((await h.request("/api/settings/time-zone", fill(LONDON))).status).toBe(403);
    expect(await (await h.request("/api/settings")).json()).toMatchObject({ timeZone: null });
    expect(localTimeZone()).toBe("UTC");
  });

  it("isn't there on a machine's own server, which goes by the machine's clock", async () => {
    const h = createTestHarness({ role: "runner" });
    expect((await h.request("/api/settings", set(LONDON))).status).toBe(400);
    expect((await h.request("/api/settings/time-zone", fill(LONDON))).status).toBe(400);
    expect(h.services.settings.get().timeZone).toBeNull();
    expect(localTimeZone()).toBe("UTC");
  });
});
