import { describe, expect, it } from "vitest";
import { scrub } from "../logging.ts";
import { createTestHarness, TEST_SIGN_IN } from "../test/harness.ts";
import { createKeyPair } from "../integrations/deployKey.ts";
import { createCore } from "./core.ts";
import { createRepos } from "../db/repos/index.ts";
import { createSecretsService } from "./secrets.ts";

describe("secrets", () => {
  const setup = () => {
    const h = createTestHarness({ role: "cortex" });
    const core = createCore({
      db: h.db,
      bus: h.bus,
      repos: createRepos(h.db),
      t3Status: () => h.integrations.t3Status(),
    });
    return { ...h, with: (cookieSecret: string | null) => createSecretsService(core, cookieSecret) };
  };

  it("come back with the same cookie secret only, and aren't in the database as they are", () => {
    const { services, db, with: withSecret } = setup();
    services.secrets.set("a", "the value");
    expect(services.secrets.get("a")).toEqual({ state: "ok", value: "the value" });
    expect(withSecret(TEST_SIGN_IN.cookieSecret).get("a")).toEqual({ state: "ok", value: "the value" });
    expect(withSecret("something else").get("a")).toEqual({ state: "unreadable" });
    expect(withSecret(null).get("a")).toEqual({ state: "unreadable" });
    expect(JSON.stringify(db.prepare("SELECT * FROM secrets").all())).not.toContain("the value");
    services.secrets.remove("a");
    expect(services.secrets.get("a")).toEqual({ state: "none" });
  });

  it("can't stand in for one another, or be changed", () => {
    const { services, db } = setup();
    services.secrets.set("a", "one");
    services.secrets.set("b", "two");
    db.exec("UPDATE secrets SET sealed = (SELECT sealed FROM secrets WHERE name = 'a') WHERE name = 'b'");
    expect(services.secrets.get("b")).toEqual({ state: "unreadable" });
    db.exec("UPDATE secrets SET sealed = 'v1.AAAA' WHERE name = 'a'");
    expect(services.secrets.get("a")).toEqual({ state: "unreadable" });
  });

  it("aren't kept by a machine's own server", () => {
    expect(() => createTestHarness({ role: "runner" }).services.secrets.set("a", "x")).toThrow("in the cloud");
  });

  it("stay out of a backup, and a private key out of the log", () => {
    const { services } = setup();
    const { privateKey } = createKeyPair("test");
    services.secrets.set("a", privateKey);
    expect(Object.keys(services.backup.dump())).not.toContain("secrets");
    expect(scrub(`it failed:\n${privateKey}after`)).toBe("it failed:\n***\nafter");
  });
});
