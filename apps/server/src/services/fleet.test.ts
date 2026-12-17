import { randomUUID } from "node:crypto";
import type { MachineRoute } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { AppError } from "../errors.ts";
import { createTestHarness } from "../test/harness.ts";
import { createCore } from "./core.ts";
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
  it("refuses Share session history for a machine the server can't switch before saving anything else sent with it", () => {
    const h = createTestHarness();
    const core = createCore({
      db: h.db,
      bus: h.bus,
      repos: createRepos(h.db),
      t3Status: () => h.integrations.t3Status(),
    });
    const fleet = createFleetService(core, {
      of: () => true,
      settable: () => false,
      set: () => {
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
