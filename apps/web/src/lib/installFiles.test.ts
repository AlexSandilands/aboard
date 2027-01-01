import { SERVICE_WORKER_PATH } from "@repo/contracts";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const publicFile = (path: string) => fileURLToPath(new URL(`../../public${path}`, import.meta.url));

describe("the service worker", () => {
  it("leaves every request to the network and keeps nothing, so no phone stays on an old version", () => {
    const listeners = new Map<string, () => void>();
    let skipped = false;
    // No `caches` and no `fetch` in here: a worker that reached for either would throw.
    runInNewContext(readFileSync(publicFile(SERVICE_WORKER_PATH), "utf8"), {
      self: {
        addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
        skipWaiting: () => (skipped = true),
      },
    });
    expect(listeners.has("fetch")).toBe(false);
    for (const listener of listeners.values()) listener();
    expect(skipped).toBe(true);
  });
});
