/// <reference lib="dom" />
/**
 * A page whose time only moves when it is told to, so each frame of a take can wait for its screenshot and the motion
 * still comes out even: Playwright's clock holds the timers and animation frames, and this holds the CSS animations,
 * transitions and `element.animate`, which run on the browser's own.
 */
import { join } from "node:path";
import type { CDPSession, Page } from "playwright";
import { writeFile } from "node:fs/promises";

declare global {
  interface Window {
    demoStep?: (ms: number) => void;
  }
}

/** Runs in the page, so it can use nothing of this module. */
function holdAnimations(): void {
  const held = new WeakSet<Animation>();
  window.demoStep = (ms) => {
    for (const a of document.getAnimations()) {
      if (!held.has(a)) {
        held.add(a);
        a.pause();
        // It ran on the browser's time until now.
        a.currentTime = 0;
      }
      // Cortex's glow breathes so slowly that it only costs: every pixel around it would change on every frame.
      if (a instanceof CSSAnimation && a.animationName === "cortex-breathe") continue;
      const at = Number(a.currentTime ?? 0) + ms;
      if (at >= Number(a.effect?.getComputedTiming().endTime ?? Infinity)) a.finish();
      else a.currentTime = at;
    }
  };
}

export interface Clip {
  /** Moves time on by one frame and photographs it. */
  frame(): Promise<void>;
  /** Moves time on by one frame that is not in the film. */
  skip(): Promise<void>;
  /** Lets real time pass while the page's stands still, for what comes from the server. */
  settle(ms?: number): Promise<void>;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Stops the page's time and photographs `clip` of it into `dir`, as 00000.png on. */
export async function startClip(page: Page, dir: string, fps: number, clip: Box): Promise<Clip> {
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.evaluate(holdAnimations);
  await page.evaluate(() => window.demoStep!(0));
  const cdp: CDPSession = await page.context().newCDPSession(page);
  let count = 0;
  const step = 1000 / fps;
  const skip = async () => {
    await page.clock.runFor(step);
    await page.evaluate((ms) => window.demoStep!(ms), step);
  };
  const frame = async () => {
    await skip();
    const { data } = await cdp.send("Page.captureScreenshot", {
      format: "png",
      optimizeForSpeed: true,
      clip: { ...clip, scale: 1 },
    });
    await writeFile(join(dir, `${String(count).padStart(5, "0")}.png`), Buffer.from(data, "base64"));
    count++;
  };
  return {
    frame,
    skip,
    async settle(ms = 250) {
      const until = Date.now() + ms;
      // Whatever starts to move meanwhile has to wait at its start for the next frame.
      while (Date.now() < until) {
        await page.evaluate(() => window.demoStep!(0));
        await new Promise((done) => setTimeout(done, 5));
      }
    },
  };
}
