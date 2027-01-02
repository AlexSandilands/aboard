import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stopServers } from "../test/boards.ts";
import { floodFromOutside } from "../test/flood.ts";
import { computer, ownerBrowserAt } from "../test/moves.ts";
import { ownFetch } from "../test/ownFetch.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await stopServers();
});

/** Keeps the thread busy, as a slow read does. */
const busyFor = (ms: number) => {
  const until = performance.now() + ms;
  while (performance.now() < until);
};

/** A Cortex whose `machine-pick` takes `ms` of the thread, and the headers of a browser signed in to it. */
async function slowCortex(ms: number) {
  const { server } = await computer();
  const cookies = new Map<string, string>();
  const browser = await ownerBrowserAt(server.url, cookies);
  const pick = vi.spyOn(server.ctx.integrations, "machinePickNow").mockImplementation(() => {
    busyFor(ms);
    return null;
  });
  const project = await browser.json<{ id: string }>("/api/projects", { method: "POST", json: { title: "Flooded" } });
  await browser.json("/api/tasks", { method: "POST", json: { projectId: project.id, title: "A task" } });
  const headers = { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") };
  return { server, browser, pick, headers };
}

const PICK = "/api/tasks/1/machine-pick";

describe("reads on a Cortex with more of them than it can do", () => {
  it("answers health checks meanwhile, and skips the reads whose client has gone", async () => {
    const { server, pick, headers } = await slowCortex(40);
    // Four times what it can do, on a connection each, from a browser that is signed in.
    const flood = { port: server.port, paths: [PICK], headers, perSecond: 100, giveUpMs: 300 };
    const { asked, answered, health } = await floodFromOutside(flood, 2_000);
    // Without the queue the slowest took 5 s here. A host gives up after ten or so, and restarts the server.
    expect(Math.max(...health)).toBeLessThan(1_000);
    expect(answered).toBeGreaterThan(0);
    expect(pick.mock.calls.length).toBeLessThan(asked / 2);
  });

  it("lets a change go first, whose client has gone too, and isn't held up by a read that waits", async () => {
    const { server, browser, pick, headers } = await slowCortex(0);
    const { integrations, services } = server.ctx;
    const order: string[] = [];
    const given = new AbortController();
    pick.mockImplementation(() => {
      // All are in the queue by then. The client of the last three goes, and so does that of a change it sends.
      if (order.length === 0) {
        given.abort();
        const change = request(`${server.url}/api/projects/${unwanted.id}`, {
          method: "DELETE",
          headers: { ...headers, origin: server.url },
          agent: false,
        });
        change.on("error", () => {});
        change.end(() => change.destroy());
      }
      order.push("read");
      busyFor(20);
      return null;
    });
    const remove = services.projects.delete.bind(services.projects);
    vi.spyOn(services.projects, "delete").mockImplementation((id) => {
      order.push("change");
      return remove(id);
    });
    let letGo = () => {};
    const launchOptions = vi
      .spyOn(integrations, "t3LaunchOptions")
      .mockReturnValue(new Promise((done) => (letGo = () => done({} as never))));

    const unwanted = await browser.json<{ id: string }>("/api/projects", {
      method: "POST",
      json: { title: "Unwanted" },
    });
    const waits = ownFetch(`${server.url}/api/tasks/1/t3-launch-options`, { headers });
    await vi.waitFor(() => expect(launchOptions).toHaveBeenCalled());
    const read = (signal?: AbortSignal) => ownFetch(`${server.url}${PICK}`, { headers, ...(signal ? { signal } : {}) });
    const wanted = Array.from({ length: 12 }, () => read());
    const unread = Array.from({ length: 3 }, () => read(given.signal).catch(() => "gone"));
    expect((await Promise.all(wanted)).map((res) => res.status)).toEqual(wanted.map(() => 200));
    expect(await Promise.all(unread)).toEqual(["gone", "gone", "gone"]);
    expect(order.filter((one) => one === "read")).toHaveLength(12);
    expect(order.indexOf("change")).toBeGreaterThan(0);
    expect(order.indexOf("change")).toBeLessThan(6);
    letGo();
    expect((await waits).status).toBe(200);
  });
});
