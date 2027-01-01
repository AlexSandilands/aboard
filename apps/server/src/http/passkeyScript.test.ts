import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { PASSKEY_SCRIPT } from "./passkeyScript.ts";

// The passkey page's script, in a page of fakes: when a click uses the page's own challenge and when it asks for a new
// one. That the answers sign in is passkey.test.ts's.

const bytes = (text: string) => new Uint8Array(Buffer.from(text, "base64url"));
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** One browser: its tabs hear each other's messages. */
function browser() {
  type Listener = (event: { data: string }) => void;
  const channels: { onmessage: Listener | null }[] = [];
  let asked = 0;
  const open = (returnTo: string) => {
    let submit: (event: object) => Promise<void> = async () => {};
    let hide = () => {};
    const challenges: string[] = [];
    const bodies: unknown[] = [];
    const channel = {
      onmessage: null as Listener | null,
      postMessage: (data: string) => {
        for (const other of channels) if (other !== channel) other.onmessage?.({ data });
      },
    };
    channels.push(channel);
    const response = { value: "" };
    const form = {
      dataset: { ceremony: "sign-in", options: "/options", returnTo, connect: "" },
      elements: { namedItem: () => response },
      querySelector: () => ({ disabled: false }),
      addEventListener: (_: string, listener: typeof submit) => (submit = listener),
      submit: vi.fn<() => void>(),
    };
    const document = {
      hidden: false,
      getElementById: (id: string) =>
        id === "passkey"
          ? form
          : id === "passkey-status"
            ? { textContent: "" }
            : { textContent: JSON.stringify({ challenge: "cGFnZQ" }) },
      addEventListener: (_: string, listener: () => void) =>
        (hide = () => {
          document.hidden = true;
          listener();
          document.hidden = false;
          listener();
        }),
    };
    const window = { PublicKeyCredential: {}, BroadcastChannel: {} };
    runInNewContext(PASSKEY_SCRIPT, {
      window,
      document,
      Date,
      Uint8Array,
      atob,
      btoa,
      BroadcastChannel: function () {
        return channel;
      },
      fetch: async (_: string, init: { body: string }) => {
        bodies.push(JSON.parse(init.body));
        return { ok: true, json: async () => ({ challenge: Buffer.from(`new${++asked}`).toString("base64url") }) };
      },
      navigator: {
        credentials: {
          get: async ({ publicKey }: { publicKey: { challenge: Uint8Array } }) => {
            challenges.push(Buffer.from(publicKey.challenge).toString());
            const empty = bytes("");
            return {
              id: "id",
              rawId: empty,
              type: "public-key",
              response: { clientDataJSON: empty, authenticatorData: empty, signature: empty },
              getClientExtensionResults: () => ({}),
            };
          },
        },
      },
    });
    return {
      challenges,
      bodies,
      form,
      hide: () => hide(),
      click: async () => {
        await submit({ preventDefault: () => {} });
        await tick();
      },
    };
  };
  return { open };
}

describe("the passkey page's challenge", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  it("is the page's own only on a click soon after, in the only tab, and else a new one that keeps its way back", async () => {
    const soon = browser().open("/");
    await soon.click();
    expect(soon.challenges).toEqual(["page"]);
    expect(soon.bodies).toEqual([]);
    expect(soon.form.submit).toHaveBeenCalledOnce();

    const outOfSight = browser().open("/");
    outOfSight.hide();
    await outOfSight.click();
    expect(outOfSight.challenges).toEqual(["new1"]);

    // Each of two tabs takes the cookie from the other, and the one that opened last can't know that its own came last.
    const { open } = browser();
    const first = open("/?task=7");
    const last = open("/?task=8");
    await last.click();
    expect(last.challenges).toEqual(["new1"]);
    expect(last.bodies).toEqual([{ returnTo: "/?task=8" }]);
    await first.click();
    expect(first.challenges).toEqual(["new2"]);

    const old = browser().open("/?task=7");
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    await old.click();
    expect(old.challenges).toEqual(["new1"]);
    expect(old.bodies).toEqual([{ returnTo: "/?task=7" }]);
  });
});
