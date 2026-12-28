import { randomUUID } from "node:crypto";
import { machineListValue, type MachineRoute } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRepos } from "../../db/repos/index.ts";
import { AppError } from "../../errors.ts";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";
import { createCore } from "../core.ts";
import { createFleetService } from "./fleet.ts";

const routes: MachineRoute[] = [{ kind: "socket" as const, deviceId: "device-1" }];

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
};

describe("fleet", () => {
  // code-web-astra R4: Needs attention's Choose a machine depends on how many machines there are (none or several),
  // and adding one didn't tell open pages, so a task stayed in or out of it until they reloaded.
  describe.each(["joins", "comes from the server's list"] as const)("when a machine %s", (how) => {
    it("republishes the open planned cards and their detail when that changes whether there is a choice", () => {
      const h = createTestHarness();
      const { services } = h;
      const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
      const plannedIn = (title: string) => {
        const project = services.projects.create({ title, repository: `github.com/acme/${title.toLowerCase()}` });
        const task = asOwner(() => services.tasks.create({ projectId: project.id, title, sail: true, plan }));
        return { project, task };
      };
      const { task } = plannedIn("Open");
      // r2 R3: a lane that is archived isn't on the board, so its tasks aren't published into it.
      const retired = plannedIn("Retired");
      services.projects.update(retired.project.id, { archived: true });
      const published = (id: string) =>
        h.events.filter(
          (e) => (e.type === "task.upserted" ? e.task.id : e.type === "task.detail_changed" && e.taskId) === id,
        );
      const flagged = () => {
        const last = h.events.findLast((e) => e.type === "task.upserted" && e.task.id === task.id);
        return last?.type === "task.upserted" ? last.task.attention.some((r) => r.kind === "choose_machine") : null;
      };
      const join = (name: string) => {
        h.events.length = 0;
        const instanceId = randomUUID();
        if (how === "joins") services.fleet.add({ instanceId, name, routes });
        else {
          services.fleet.mirror({
            id: randomUUID(),
            instanceId,
            name,
            routes,
            note: null,
            replacedAt: null,
            createdAt: new Date().toISOString(),
            prefix: name.slice(0, 1).toUpperCase(),
            knownAs: randomUUID(),
          });
        }
      };
      expect(services.tasks.summary(task.id).attention.map((r) => r.kind)).toContain("choose_machine");
      join("engine");
      expect(flagged()).toBe(false);
      join("studio");
      expect(flagged()).toBe(true);
      // r2 R4: an open panel reads its task again on task.detail_changed, so its menu offers Dismiss.
      expect(published(task.id).map((e) => e.type)).toEqual(["task.upserted", "task.detail_changed"]);
      expect(published(retired.task.id)).toEqual([]);
      // What the panel reads then, whose More actions offers Dismiss warning for it.
      expect(services.tasks.detail(task.id).attention.map((r) => r.kind)).toContain("choose_machine");
      // A third changes nothing: there was a choice already.
      join("nas");
      expect(flagged()).toBeNull();
    });
  });

  it("raises a Sail task whose list allows none of the board's machines, until one it allows is there", () => {
    const h = createTestHarness();
    const { services } = h;
    const add = (name: string) => services.fleet.add({ instanceId: randomUUID(), name, routes }).id;
    const [engine, studio] = [add("engine"), add("studio")];
    const project = services.projects.create({ title: "Shop", repository: "github.com/acme/shop" });
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const flagged = (runOn: string) => {
      const { id } = asOwner(() => services.tasks.create({ projectId: project.id, title: runOn, sail: true, plan }));
      asOwner(() => services.tasks.setRunOn(id, runOn, "user"));
      return () => services.tasks.summary(id).attention.some((r) => r.kind === "choose_machine");
    };
    const these = flagged(machineListValue("only", [engine, studio]));
    const others = flagged(machineListValue("except", [engine, studio]));
    expect([these(), others()]).toEqual([false, true]);
    // A third machine is one it allows, and open pages hear so of that task alone.
    h.events.length = 0;
    const nas = add("nas");
    expect([these(), others()]).toEqual([false, false]);
    expect(h.events.filter((e) => e.type === "task.upserted")).toHaveLength(1);
    services.fleet.remove(engine);
    expect(these()).toBe(false);
    // With one machine left, which isn't its choice, it still needs the user.
    services.fleet.remove(studio);
    expect(services.fleet.list().map((m) => m.id)).toEqual([nas]);
    expect([these(), others()]).toEqual([true, false]);
  });

  it("refuses Share session history for a machine the server can't switch before saving anything else sent with it", () => {
    const h = createTestHarness();
    const core = createCore({
      db: h.db,
      bus: h.bus,
      repos: createRepos(h.db),
      t3Status: () => h.integrations.t3Status(),
    });
    const fleet = createFleetService(core, {
      get: (_id, key) => ({ shareSessions: true, takesWork: "yes" as const })[key],
      settable: () => false,
      set: () => {
        throw new AppError("CONFLICT", "not on the list");
      },
      color: () => null,
      setColor: () => {
        throw new AppError("CONFLICT", "not on the list");
      },
    });
    const engine = fleet.add({ instanceId: randomUUID(), name: "engine", routes });
    expect(() => fleet.update(engine.id, { name: "renamed", shareSessions: false })).toThrow(
      "isn't on the server's list of machines",
    );
    expect(fleet.get(engine.id).name).toBe("engine");
    // Without it, the rename goes through.
    expect(fleet.update(engine.id, { name: "renamed" }).name).toBe("renamed");
  });

  it("adds a machine with a prefix suggested from its name, unique among machines", () => {
    const { services } = createTestHarness();
    const engine = services.fleet.add({ instanceId: randomUUID(), name: "engine", routes });
    expect(engine).toMatchObject({ name: "engine", prefix: "E", prefixFixed: false, routes, version: null });
    const second = services.fleet.add({ instanceId: randomUUID(), name: "Edge box", routes });
    expect(second.prefix).toBe("ED");
    expect(services.fleet.list().map((m) => m.name)).toEqual(["engine", "Edge box"]);
  });

  it("refuses a machine already connected and a prefix in use", () => {
    const { services } = createTestHarness();
    const instanceId = randomUUID();
    services.fleet.add({ instanceId, name: "engine", routes });
    expect(codeOf(() => services.fleet.add({ instanceId, name: "again", routes }))).toBe("CONFLICT");
    expect(codeOf(() => services.fleet.add({ instanceId: randomUUID(), name: "x", prefix: "e", routes }))).toBe(
      "CONFLICT",
    );
  });

  it("stores no route it couldn't read back", () => {
    const { services } = createTestHarness();
    const bad = [...routes, { kind: "ssh", target: "engine" } as unknown as MachineRoute];
    expect(codeOf(() => services.fleet.add({ instanceId: randomUUID(), name: "engine", routes: bad }))).toBe(
      "VALIDATION",
    );
    const engine = services.fleet.add({ instanceId: randomUUID(), name: "engine", routes });
    expect(codeOf(() => services.fleet.update(engine.id, { routes: bad }))).toBe("VALIDATION");
    expect(codeOf(() => services.fleet.update(engine.id, { routes: [] }))).toBe("VALIDATION");
    expect(services.fleet.get(engine.id).routes).toEqual(routes);
  });

  it("changes the name, prefix and routes until a task carries the prefix", () => {
    const { services } = createTestHarness();
    const engine = services.fleet.add({ instanceId: randomUUID(), name: "engine", routes });
    const direct: MachineRoute[] = [{ kind: "socket" as const, deviceId: "device-3" }, ...routes];
    expect(services.fleet.update(engine.id, { name: "Engine room", prefix: "ER", routes: direct })).toMatchObject({
      name: "Engine room",
      prefix: "ER",
      routes: direct,
    });
    services.fleet.fixPrefix(engine.id);
    expect(codeOf(() => services.fleet.update(engine.id, { prefix: "X" }))).toBe("CONFLICT");
    // The same prefix again is not a change.
    expect(services.fleet.update(engine.id, { prefix: "ER", name: "engine" }).name).toBe("engine");
  });

  it("keeps what the machine last said, and the logins of its last full answer", () => {
    const { services } = createTestHarness();
    const engine = services.fleet.add({ instanceId: randomUUID(), name: "engine", routes });
    const logins = [{ name: "gh" as const, state: "ok" as const, detail: null }];
    services.fleet.observe(engine.id, { version: "1.2.0", protocolVersion: 1, platform: "linux-x64", logins });
    const seen = services.fleet.observe(engine.id, { version: "1.3.0", protocolVersion: 2 });
    expect(seen).toMatchObject({ version: "1.3.0", protocolVersion: 2, platform: "linux-x64", logins });
    expect(seen?.lastSeenAt).not.toBeNull();
    services.fleet.remove(engine.id);
    expect(services.fleet.observe(engine.id, { version: "1.3.0", protocolVersion: 2 })).toBeNull();
    expect(codeOf(() => services.fleet.get(engine.id))).toBe("NOT_FOUND");
  });
});
