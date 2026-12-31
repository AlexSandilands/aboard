import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { changesIn } from "./changes.ts";
import { createRepos } from "./index.ts";

// The machines are kept as last read until something is written: what is kept must never outlive a write to them.

function setup() {
  const h = createTestHarness({ role: "cortex" });
  const add = (name: string) =>
    h.services.fleet.add({ instanceId: randomUUID(), name, routes: [{ kind: "socket", deviceId: name }] });
  const { fleet } = createRepos(h.db);
  const names = () => fleet.all().map((machine) => machine.name);
  return { h, fleet, add, names };
}

describe("the machines as read last", () => {
  it("are read once until something is written", () => {
    const { fleet, add } = setup();
    const { id } = add("engine");
    const [first] = fleet.all();
    expect(fleet.all()[0]).toBe(first);
    expect(fleet.get(id)).toBe(first);
    add("bridge");
    expect(fleet.all()).toHaveLength(2);
  });

  it("are read again after a write that says nothing of itself, by this code or another's", () => {
    const { h, fleet, add, names } = setup();
    const { id } = add("engine");
    fleet.all();
    changesIn(h.db).quietly(() => h.db.prepare("UPDATE fleet SET last_seen_at = 'now' WHERE id = ?").run(id));
    expect(fleet.get(id)?.lastSeenAt).toBe("now");
    h.db.prepare("UPDATE fleet SET name = 'shuttle' WHERE id = ?").run(id);
    expect(names()).toEqual(["shuttle"]);
    expect(fleet.get(id)?.name).toBe("shuttle");
  });

  it("aren't kept from inside a write, which may be rolled back", () => {
    const { h, fleet, add, names } = setup();
    const { id } = add("engine");
    fleet.all();
    h.db.exec("BEGIN");
    h.db.prepare("UPDATE fleet SET name = 'shuttle' WHERE id = ?").run(id);
    expect(names()).toEqual(["shuttle"]);
    expect(fleet.get(id)?.name).toBe("shuttle");
    h.db.exec("ROLLBACK");
    expect(names()).toEqual(["engine"]);
    expect(fleet.get(id)?.name).toBe("engine");
  });

  it("are the same list while machines only check in, for what goes by anything else of them", () => {
    const { h, fleet, add } = setup();
    const { id } = add("engine");
    const before = fleet.allButSeen();
    h.services.fleet.seen(id);
    expect(fleet.allButSeen()).toBe(before);
    expect(h.services.fleet.byDevice("engine")?.id).toBe(id);
    h.services.fleet.update(id, { name: "shuttle", routes: [{ kind: "socket", deviceId: "another" }] });
    expect(fleet.allButSeen().map((machine) => machine.name)).toEqual(["shuttle"]);
    expect(h.services.fleet.byDevice("engine")).toBeNull();
    expect(h.services.fleet.byDevice("another")?.name).toBe("shuttle");
  });

  it("give each caller a list of its own", () => {
    const { fleet, add, names } = setup();
    add("engine");
    fleet.all().length = 0;
    expect(names()).toEqual(["engine"]);
  });
});
