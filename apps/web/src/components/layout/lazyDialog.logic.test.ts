import { describe, expect, it } from "vitest";
import { loadable } from "~/lib/loadable.logic";
import { lazyDialogStart, retryScript, scriptSettled, showsFailure, wantsScript } from "./lazyDialog.logic";

const SCRIPT = { Dialog: "the dialog" };

/** A LazyDialog without React: it loads when its effect would, and a test ends each load itself. */
function lazyDialog() {
  const loads: Array<{ succeed: () => void; fail: () => void }> = [];
  const page = loadable(
    () =>
      new Promise<typeof SCRIPT>((resolve, reject) =>
        loads.push({ succeed: () => resolve(SCRIPT), fail: () => reject(new Error("offline")) }),
      ),
  );
  let state = lazyDialogStart(page.script);
  let open = false;
  let wanted = false;
  let settling: Promise<void> = Promise.resolve();
  const render = () => {
    const was = wanted;
    wanted = wantsScript(state, open);
    if (!wanted || was) return;
    settling = settle();
  };
  const settle = async () => {
    await page.load();
    state = scriptSettled(page.script);
    render();
  };
  return {
    loads,
    setOpen(next: boolean) {
      open = next;
      render();
    },
    retry() {
      state = retryScript(state);
      render();
    },
    async end(how: "succeed" | "fail") {
      loads.at(-1)![how]();
      await settling;
    },
    shown: () => (state.script ? "script" : showsFailure(state, open) ? state.status : "nothing"),
  };
}

describe("a dialog whose script loads when it opens", () => {
  it("loads nothing until it first opens, then shows nothing until the script is there", async () => {
    const dialog = lazyDialog();
    dialog.setOpen(false);
    expect(dialog.loads).toHaveLength(0);
    dialog.setOpen(true);
    expect(dialog.loads).toHaveLength(1);
    expect(dialog.shown()).toBe("nothing");
    await dialog.end("succeed");
    expect(dialog.shown()).toBe("script");
  });

  it("keeps the script once it has it, closed and opened again", async () => {
    const dialog = lazyDialog();
    dialog.setOpen(true);
    await dialog.end("succeed");
    dialog.setOpen(false);
    // Still rendered, for its closing animation and its state.
    expect(dialog.shown()).toBe("script");
    dialog.setOpen(true);
    expect(dialog.shown()).toBe("script");
    expect(dialog.loads).toHaveLength(1);
  });

  it("says a load failed, and loads again only when asked to", async () => {
    const dialog = lazyDialog();
    dialog.setOpen(true);
    await dialog.end("fail");
    expect(dialog.shown()).toBe("failed");
    expect(dialog.loads).toHaveLength(1);
    dialog.retry();
    expect(dialog.loads).toHaveLength(2);
    expect(dialog.shown()).toBe("retrying");
    await dialog.end("fail");
    expect(dialog.shown()).toBe("failed");
    dialog.retry();
    await dialog.end("succeed");
    expect(dialog.shown()).toBe("script");
  });

  it("closes while it says so, and says so again when opened, with Try again still working", async () => {
    const dialog = lazyDialog();
    dialog.setOpen(true);
    await dialog.end("fail");
    dialog.setOpen(false);
    expect(dialog.shown()).toBe("nothing");
    dialog.setOpen(true);
    expect(dialog.shown()).toBe("failed");
    expect(dialog.loads).toHaveLength(1);
    dialog.retry();
    await dialog.end("succeed");
    expect(dialog.shown()).toBe("script");
  });

  it("keeps the script of a load that ends after it was closed", async () => {
    const dialog = lazyDialog();
    dialog.setOpen(true);
    dialog.setOpen(false);
    await dialog.end("succeed");
    expect(dialog.shown()).toBe("script");
    dialog.setOpen(true);
    expect(dialog.loads).toHaveLength(1);
  });

  it("shows no failure while closed", async () => {
    const dialog = lazyDialog();
    dialog.setOpen(true);
    dialog.setOpen(false);
    await dialog.end("fail");
    expect(dialog.shown()).toBe("nothing");
  });

  it("opened again during a load, joins it", async () => {
    const dialog = lazyDialog();
    dialog.setOpen(true);
    dialog.setOpen(false);
    dialog.setOpen(true);
    expect(dialog.loads).toHaveLength(1);
    await dialog.end("succeed");
    expect(dialog.shown()).toBe("script");
  });
});
