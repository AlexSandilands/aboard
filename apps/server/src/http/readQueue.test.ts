import { request } from "node:http";
import { DEVICES_PATH } from "@repo/contracts";
import { Hono, type Context } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stopServers } from "../test/boards.ts";
import { floodFromOutside } from "../test/flood.ts";
import { computer, ownerBrowserAt } from "../test/moves.ts";
import { ownFetch } from "../test/ownFetch.ts";
import { createReadQueue } from "./readQueue.ts";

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
  it("answers health checks meanwhile", async () => {
    const { server, headers } = await slowCortex(40);
    // Four times what it can do, on a connection each, from a browser that is signed in.
    const flood = { port: server.port, paths: [PICK], headers, perSecond: 100, giveUpMs: 300 };
    const { answered, health } = await floodFromOutside(flood, 2_500);
    // Without the queue the slowest takes 7 s here, and a host gives up after ten or so and restarts the server. With it they
    // take some 30 ms; the limit is far above that because one took just over a second, once in some 200 runs.
    expect(Math.max(...health)).toBeLessThan(2_500);
    expect(answered).toBeGreaterThan(0);
  });

  it("skips those whose client has gone, never a change, which goes first, and a read that waits holds up no other", async () => {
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
    // The queue is in order, so once one more is answered, the turns of those three have passed.
    expect((await read()).status).toBe(200);
    expect(order.filter((one) => one === "read")).toHaveLength(13);
    expect(order.indexOf("change")).toBeGreaterThan(0);
    expect(order.indexOf("change")).toBeLessThan(6);
    letGo();
    expect((await waits).status).toBe(200);
  });

  it("answers none to a device that was signed out, or lost its right to manage Cortex, while they waited", async () => {
    const { server, pick } = await slowCortex(0);
    const { devices } = server.ctx.services;
    const { device: agent, token } = devices.add({ kind: "client", name: "Agent" });
    const cookies = new Map<string, string>();
    await ownerBrowserAt(server.url, cookies);
    const second = devices.list().find((device) => device.kind === "browser" && !device.canManage)!;
    devices.setCanManage(second.id, true);
    pick.mockImplementationOnce(() => {
      devices.revoke(agent.id);
      devices.setCanManage(second.id, false);
      return null;
    });
    const asAgent = { authorization: `Bearer ${token}` };
    const asSecond = { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") };
    const first = ownFetch(`${server.url}${PICK}`, { headers: asAgent });
    const waiting = [
      ...Array.from({ length: 4 }, () => ownFetch(`${server.url}${PICK}`, { headers: asAgent })),
      ownFetch(`${server.url}${DEVICES_PATH}`, { headers: asSecond }),
    ];
    const statuses = (await Promise.all([first, ...waiting])).map((res) => res.status);
    expect(statuses.slice(0, 5).toSorted((a, b) => a - b)).toEqual([200, 401, 401, 401, 401]);
    expect(statuses[5]).toBe(403);
    expect(pick).toHaveBeenCalledTimes(1);
  });

  it("starts none any more once the server stops, whose databases are closed then", async () => {
    const { server, pick, headers } = await slowCortex(0);
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    let stopped = Promise.resolve();
    pick.mockImplementation(() => {
      // By the fifth all the others are in the queue, past the guard, which would fail on a closed database as well.
      if (pick.mock.calls.length === 5) stopped = server.close();
      busyFor(5);
      return null;
    });
    const reads = Array.from({ length: 30 }, () => ownFetch(`${server.url}${PICK}`, { headers }).catch(() => "gone"));
    expect(await Promise.all(reads)).toContain("gone");
    await stopped;
    // Any that was still to come has had its turn by then.
    for (let turn = 0; turn < 50; turn += 1) await new Promise((next) => setImmediate(next));
    expect(failed).not.toHaveBeenCalled();
  });

  it("skips one whose connection the server dropped, before Node has marked its request", async () => {
    const app = new Hono();
    const read = vi.fn<(c: Context) => Response>((c) => c.text("read"));
    app.use(createReadQueue().behind(() => null)).get("/api/board", read);
    const ask = (dropped: boolean) =>
      app.request("/api/board", {}, { incoming: { destroyed: false, socket: { destroyed: dropped } } });
    expect((await ask(true)).status).toBe(499);
    expect(read).not.toHaveBeenCalled();
    expect((await ask(false)).status).toBe(200);
  });
});
