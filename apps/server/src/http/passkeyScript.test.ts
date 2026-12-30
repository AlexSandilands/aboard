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
    const status = { textContent: "" };
    const challenges: string[] = [];
    const bodies: unknown[] = [];
    let reachable = true;
    let refusal: string | null = null;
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
            ? status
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
        if (!reachable) throw new Error("offline");
        if (refusal) return { ok: false, status: 403, json: async () => ({ error: refusal }) };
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
      status,
      form,
      hide: () => hide(),
      setReachable: (now: boolean) => (reachable = now),
      refuse: (error: string) => (refusal = error),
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

  it("is the page's own on a click soon after it opened, with no request in between", async () => {
    const tab = browser().open("/");
    await tab.click();
    expect(tab.challenges).toEqual(["page"]);
    expect(tab.bodies).toEqual([]);
    expect(tab.form.submit).toHaveBeenCalledOnce();
  });

  it("is a new one on a page left open for an hour, which keeps its way back", async () => {
    const tab = browser().open("/?task=7");
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    await tab.click();
    expect(tab.challenges).toEqual(["new1"]);
    expect(tab.bodies).toEqual([{ returnTo: "/?task=7" }]);
  });

  it("is a new one once another tab has taken the cookie, or the page was out of sight", async () => {
    const { open } = browser();
    const first = open("/?task=7");
    const second = open("/?task=8");
    await first.click();
    expect(first.challenges).toEqual(["new1"]);
    // Which took it from the second in turn.
    await second.click();
    expect(second.challenges).toEqual(["new2"]);

    const alone = browser().open("/");
    alone.hide();
    await alone.click();
    expect(alone.bodies).toHaveLength(1);
  });

  it("is a new one on the tab that opened last too, as another's cookie may have come after its own", async () => {
    const { open } = browser();
    open("/?task=7");
    const last = open("/?task=8");
    await last.click();
    expect(last.challenges).toEqual(["new1"]);
    expect(last.bodies).toEqual([{ returnTo: "/?task=8" }]);
  });

  it("says so when a new one can't be had, and tries again on the next click", async () => {
    const tab = browser().open("/");
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    tab.setReachable(false);
    await tab.click();
    expect(tab.status.textContent).toBe("Couldn't reach the server.");
    expect(tab.form.submit).not.toHaveBeenCalled();

    tab.setReachable(true);
    await tab.click();
    expect(tab.challenges).toEqual(["new1"]);
    expect(tab.form.submit).toHaveBeenCalledOnce();
  });

  it("gives the server's own reason when it refuses a new one", async () => {
    const tab = browser().open("/");
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    tab.refuse("Not from here.");
    await tab.click();
    expect(tab.status.textContent).toBe("Not from here.");
    expect(tab.form.submit).not.toHaveBeenCalled();
  });
});
