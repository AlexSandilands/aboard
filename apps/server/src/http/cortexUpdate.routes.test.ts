import {
  BRAND_REPOSITORY,
  CORTEX_UPDATE_CHECK_PATH,
  CORTEX_UPDATE_PATH,
  CortexUpdate,
  releaseNotesUrl,
  SERVER_CHECKSUMS,
  type AppSettings,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config.ts";
import { DEMO_CORTEX_UPDATES } from "../dev/cortexUpdateDemo.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import type { CortexUpdateHere } from "../server.ts";
import { LOCAL_SIGN_IN } from "../test/serverConfig.ts";
import { signInBrowser } from "../test/signIn.ts";
import { createTestHarness } from "../test/harness.ts";

afterEach(stopServers);

const newer = {
  tag_name: "v1.6.0",
  published_at: "2026-11-01T10:00:00Z",
  html_url: releaseNotesUrl(BRAND_REPOSITORY!, "1.6.0"),
  assets: [{ name: SERVER_CHECKSUMS }],
};

/** A Cortex on this computer that may ask, with a GitHub of the test's. */
async function cortex(config: Partial<Config> = {}, list: object[] = [newer], update?: CortexUpdateHere) {
  const updateFetch = vi.fn<() => Promise<Response>>(() => Promise.resolve(Response.json(list)));
  const s = await boardsServer(
    { signIn: LOCAL_SIGN_IN, startedBy: "docker", ...config },
    { updateFetch, appVersion: "1.5.0" },
    update && { runner: () => null, update },
  );
  return { s, updateFetch };
}
const read = (s: BoardsServer, at = "") => s.json<CortexUpdate>(`${at}${CORTEX_UPDATE_PATH}`);
const set = (s: BoardsServer, checkForUpdates: boolean) =>
  s.json<AppSettings>("/api/settings", { method: "PATCH", json: { checkForUpdates } });

describe("GET /api/cortex-update", () => {
  it("asks once for every board, when the setting is switched on, and never because a page reads it", async () => {
    // No board's own pollers, which reach for more than this: only the check may ask.
    const { s, updateFetch } = await cortex({ pollers: true });
    const other = await s.add("Other");
    expect(await read(s)).toMatchObject({ version: "1.5.0", runBy: "docker", checkedAt: null, release: null });
    expect(updateFetch).not.toHaveBeenCalled();
    expect((await s.json<AppSettings>("/api/settings")).checkForUpdates).toBe(true);

    await set(s, false);
    expect(updateFetch).not.toHaveBeenCalled();
    await set(s, true);
    // The answer is on its way: the page gets it, at either board's address.
    for (const at of ["", `/b/${other.id}`]) {
      const update = CortexUpdate.parse(await read(s, at));
      expect(update.release).toMatchObject({ version: "1.6.0", url: newer.html_url });
    }
    expect(updateFetch).toHaveBeenCalledTimes(1);

    // One setting for every board; off, nothing is said.
    await set(s, false);
    expect((await s.json<AppSettings>(`/b/${other.id}/api/settings`)).checkForUpdates).toBe(false);
    expect(await read(s)).toMatchObject({ checkedAt: null, release: null });
  });

  it("counts pre-releases for an app with Insiders on", async () => {
    const rc = { ...newer, tag_name: "v1.7.0-rc.1", prerelease: true };
    const { s } = await cortex({ pollers: true }, [rc, newer]);
    await set(s, true);
    expect((await read(s)).release?.version).toBe("1.6.0");
    expect((await s.json<CortexUpdate>(`${CORTEX_UPDATE_PATH}?insiders=1`)).release?.version).toBe("1.7.0-rc.1");
  });

  it("asks when Check now is pressed, and says when GitHub doesn't answer", async () => {
    const rc = { ...newer, tag_name: "v1.7.0-rc.1", prerelease: true, published_at: new Date().toISOString() };
    const { s, updateFetch } = await cortex({ pollers: true }, [rc, newer]);
    updateFetch.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    const press = (query = "") => s.request(`${CORTEX_UPDATE_CHECK_PATH}${query}`, { method: "POST" });
    const refused = await press();
    expect([refused.status, await refused.text()]).toEqual([409, expect.stringContaining("GitHub didn't answer")]);
    // Not again within a minute, and off it asks nothing.
    expect((await press()).status).toBe(409);
    expect(updateFetch).toHaveBeenCalledTimes(1);
    await set(s, false);
    expect(await (await press()).json()).toMatchObject({ checkedAt: null, release: null });
    expect(updateFetch).toHaveBeenCalledTimes(1);
  });

  it("answers Check now with what the page reads", async () => {
    const rc = { ...newer, tag_name: "v1.7.0-rc.1", prerelease: true, published_at: new Date().toISOString() };
    const { s, updateFetch } = await cortex({ pollers: true }, [rc, newer]);
    const press = async (query = "") =>
      CortexUpdate.parse(await s.json(`${CORTEX_UPDATE_CHECK_PATH}${query}`, { method: "POST" }));
    const first = await press();
    expect(first).toMatchObject({ release: { version: "1.6.0" }, upcoming: null });
    expect(await read(s)).toEqual(first);
    expect((await press("?insiders=1")).upcoming?.version).toBe("1.7.0-rc.1");
    expect(updateFetch).toHaveBeenCalledTimes(1);
  });

  it("is only for a device that can manage Cortex, and isn't a runner's", async () => {
    const h = createTestHarness({ role: "cortex" });
    await signInBrowser(h);
    const other = await signInBrowser(h);
    for (const method of ["GET", "POST", "DELETE"]) {
      expect((await other.request(CORTEX_UPDATE_PATH, { method })).status).toBe(403);
    }
    const check = { method: "POST" };
    expect((await other.request(CORTEX_UPDATE_CHECK_PATH, check)).status).toBe(403);
    // The harness's own requests are an agent's.
    expect((await h.request(CORTEX_UPDATE_CHECK_PATH, check)).status).toBe(403);
    const runner = createTestHarness({ role: "runner" });
    expect((await runner.request(CORTEX_UPDATE_PATH)).status).toBe(404);
  });

  it("can't update a Cortex that no service of ours runs", async () => {
    const { s } = await cortex({ pollers: true });
    await set(s, true);
    expect(await read(s)).toMatchObject({ updatesItself: false, progress: null, outcome: null });
    const res = await s.request(CORTEX_UPDATE_PATH, { method: "POST", json: { version: "1.6.0" } });
    expect([res.status, await res.text()]).toEqual([409, expect.stringContaining("can't update itself")]);
  });

  it("updates a Cortex in the image that has a volume, to a version that is offered", async () => {
    const apply = vi.fn<(version: string) => Promise<void>>(() => Promise.resolve());
    const updateHere = {
      install: { nameOf: (version: string) => version, fetch: () => Promise.resolve() },
      shortOfRoom: () => [],
      outcome: () => null,
      told: () => {},
      keep: () => {},
      apply,
    } as unknown as CortexUpdateHere;
    const image = { version: "1.4.0", level: 1, volume: true };
    const { s } = await cortex({ pollers: true, image }, [newer], updateHere);
    await set(s, true);
    expect(await read(s)).toMatchObject({ updatesItself: true, image: { version: "1.4.0", volume: true } });
    const press = (version: string) => s.request(CORTEX_UPDATE_PATH, { method: "POST", json: { version } });
    expect((await press("1.5.5")).status).toBe(409);
    expect((await press("1.6.0")).status).toBe(200);
    await vi.waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith("1.6.0"));
    expect((await read(s)).progress).toMatchObject({ state: "restarting", waitingFor: [] });
  });

  it("shows each example in the sandbox, which never asks", async () => {
    const { s, updateFetch } = await cortex({ demo: true, pollers: true });
    const show = (example: string | null) =>
      s.request("/api/demo/cortex-update", { method: "PUT", json: { example } }).then((res) => res.status);
    for (const example of DEMO_CORTEX_UPDATES) {
      expect(await show(example)).toBe(204);
      const update = CortexUpdate.parse(await read(s));
      expect([example, example.startsWith(update.runBy) || update.release === null]).toEqual([example, true]);
    }
    // Update now can be pressed there, and cancelled.
    const press = (method: string) =>
      s.request(CORTEX_UPDATE_PATH, method === "POST" ? { method, json: { version: "1.5.0" } } : { method });
    await show("service-updates-itself");
    expect((await press("POST")).status).toBe(200);
    expect((await read(s)).progress).toMatchObject({ state: "waiting", waitingFor: { length: 2 } });
    expect((await press("DELETE")).status).toBe(204);
    expect((await read(s)).progress).toBeNull();
    await show("too-new");
    const checked = await s.json<CortexUpdate>(CORTEX_UPDATE_CHECK_PATH, { method: "POST" });
    expect(checked).toMatchObject({ release: null, upcoming: { version: "1.5.0" } });
    await show("no-answer");
    expect((await s.request(CORTEX_UPDATE_CHECK_PATH, { method: "POST" })).status).toBe(409);
    await show("service-no-space");
    const refused = await press("POST");
    expect([refused.status, await refused.text()]).toEqual([409, expect.stringContaining("isn't enough disk space")]);

    await show("service");
    expect((await read(s)).installCommand).toContain("install-runner.sh");
    await set(s, false);
    expect(await read(s)).toMatchObject({ runBy: "service", release: null, installCommand: null });
    await set(s, true);
    expect(await show(null)).toBe(204);
    expect((await read(s)).release).toBeNull();
    expect(updateFetch).not.toHaveBeenCalled();
  });
});
