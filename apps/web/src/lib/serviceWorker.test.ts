import { SERVICE_WORKER_PATH } from "@repo/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { registerServiceWorker } from "./serviceWorker";

const register = vi.fn<() => Promise<never>>(() => Promise.reject(new Error("blocked")));
const page = (bridge?: object) => {
  vi.stubGlobal("window", bridge ? { desktopBridge: bridge } : {});
  vi.stubGlobal("navigator", { serviceWorker: { register } });
};

afterEach(() => {
  vi.unstubAllGlobals();
  register.mockClear();
});

it("registers the worker for the whole server in a browser, and carries on when it is refused", async () => {
  page();
  registerServiceWorker(true);
  expect(register).toHaveBeenCalledExactlyOnceWith(SERVICE_WORKER_PATH, { scope: "/", updateViaCache: "none" });
  await Promise.resolve();
});

it("leaves it out in the desktop app, in development and where a browser has none", () => {
  page({});
  registerServiceWorker(true);
  page();
  registerServiceWorker(false);
  vi.stubGlobal("navigator", {});
  registerServiceWorker(true);
  expect(register).not.toHaveBeenCalled();
});
