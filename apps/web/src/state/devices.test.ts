import type { DeviceList, ListedDevice } from "@repo/contracts";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pinBoard } from "~/lib/boardAddress";
import { canManageWrite, changeDevice, devicesKey, makeCredential } from "./devices";
import { atOnceOptions } from "./optimistic";

// A write first learns the page's board when the address doesn't name one: this page is on "main".
pinBoard({ boards: [], current: "main" });

const device = (id: string): ListedDevice => ({
  id,
  kind: "client",
  name: id,
  createdAt: "2026-12-15T12:00:00.000Z",
  lastUsedAt: null,
  expiresAt: "2026-12-15T12:10:00.000Z",
  app: null,
  machine: null,
  trust: null,
  canManage: false,
  askedAt: null,
  appOf: null,
});

const fetched = vi.fn<typeof fetch>();
const setItem = vi.fn<Storage["setItem"]>();
let client: QueryClient;
const listed = () => client.getQueryData<DeviceList>(devicesKey)?.devices.map((d) => d.id);
const answer = (status: number, body: unknown) =>
  fetched.mockResolvedValueOnce(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );

beforeEach(() => {
  vi.stubGlobal("fetch", fetched);
  // Node 24 has no sessionStorage of its own, and `api` looks there for the board's token.
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem });
  client = new QueryClient();
  client.setQueryData<DeviceList>(devicesKey, {
    devices: [device("a"), device("b")],
    current: null,
    signInAs: null,
    signInAt: null,
    othersManage: true,
  });
});
afterEach(() => {
  fetched.mockReset();
  setItem.mockReset();
  vi.unstubAllGlobals();
});

it("lists a new credential's device, and keeps the credential out of the query client", async () => {
  const { machine: _, ...made } = device("c");
  answer(201, { device: made, token: "the-secret" });
  const result = await makeCredential(client, { kind: "client", name: "c" });
  expect(result.token).toBe("the-secret");
  expect(listed()).toEqual(["a", "b", "c"]);
  const kept = [
    ...client
      .getQueryCache()
      .getAll()
      .map((q) => q.state),
    ...client
      .getMutationCache()
      .getAll()
      .map((m) => m.state),
  ];
  expect(JSON.stringify(kept)).not.toContain("the-secret");
  expect(setItem).not.toHaveBeenCalled();
  // Nor is it sent anywhere, the address of a request included.
  expect(JSON.stringify(fetched.mock.calls)).not.toContain("the-secret");
});

it("takes a revoked device off the list", async () => {
  answer(200, { ok: true });
  await changeDevice(client, "a", { method: "DELETE" });
  expect(listed()).toEqual(["b"]);
});

it("takes one that was revoked elsewhere off the list too, without an error", async () => {
  const gone = { error: { code: "NOT_FOUND", message: "No such device" } };
  answer(404, gone);
  await changeDevice(client, "a", { method: "DELETE" });
  answer(404, gone);
  await changeDevice(client, "b", { method: "PATCH", body: { name: "new" } });
  expect(listed()).toEqual([]);
});

it("keeps the device, and says why, when revoking it fails", async () => {
  answer(500, { error: { code: "INTERNAL", message: "It broke" } });
  await expect(changeDevice(client, "a", { method: "DELETE" })).rejects.toThrow("It broke");
  expect(listed()).toEqual(["a", "b"]);
});

const setCanManage = (id: string, canManage: boolean) =>
  client
    .getMutationCache()
    .build(client, atOnceOptions(client, { ...canManageWrite(client), failed: () => {} }))
    .execute({ id, canManage });

it("shows a new permission at once, and keeps it when the server took it", async () => {
  const row = () => client.getQueryData<DeviceList>(devicesKey)!.devices[0]!;
  answer(200, {});
  const saved = setCanManage("a", true);
  expect(row().canManage).toBe(true);
  await saved;
  expect(row().canManage).toBe(true);
});

it("puts the permission and the ask back when the change fails and the list can't be read either", async () => {
  const askedAt = "2026-12-15T12:01:00.000Z";
  const list = client.getQueryData<DeviceList>(devicesKey)!;
  const devices = [
    { ...device("a"), canManage: true },
    { ...device("b"), askedAt },
  ];
  client.setQueryData<DeviceList>(devicesKey, { ...list, devices });
  const broke = { error: { code: "INTERNAL", message: "It broke" } };
  answer(500, broke);
  answer(500, broke);
  await expect(setCanManage("a", false)).rejects.toThrow("It broke");
  await expect(setCanManage("b", true)).rejects.toThrow("It broke");
  const read = {
    queryKey: devicesKey,
    queryFn: () => Promise.reject(new Error("no server")),
    staleTime: 0,
    retry: false,
  };
  await expect(client.fetchQuery(read)).rejects.toThrow("no server");
  expect(client.getQueryData<DeviceList>(devicesKey)?.devices).toEqual(devices);
});
