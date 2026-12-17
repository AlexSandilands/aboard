/// <reference lib="dom" />
/**
 * Counts white frames while the task panel opens and closes on a running sandbox, in dark mode. Chromium's screencast
 * sends every composited frame; each is checked for light pixels in the board, sidebar and panel areas, where a
 * dark theme has none.
 *
 *   pnpm flash:check <sandbox url> [--runs 10] [--headed] [--reflow] [--css <file>] [--out <dir>] [--all]
 *     [--arg <chromium switch>]... [--cdp <endpoint>]
 *
 * Headless Chromium composites in software, which never flashed: pass --headed to use the GPU. --reflow turns Smooth
 * board motion off. --css injects a stylesheet, for trying a fix without rebuilding. --out keeps the frames that flashed
 * (with --all, every frame). A fresh profile each time, so the first open is as cold as the browser gets. --cdp drives
 * a browser that is already open instead, such as the desktop shell started with --remote-debugging-port. --sidebar
 * opens and closes the sidebar instead of the panel. --storage key=value sets one of the app's saved prefs first (a
 * theme: `theme=light`, `theme-id=ember`); in a light theme the counts mean nothing, so look at the frames. Each slide
 * also reports its slowest animation frame.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright";

const args = process.argv.slice(2);
const url = args.find((a) => !a.startsWith("--") && /^https?:/.test(a));
if (!url) throw new Error("usage: pnpm flash:check <sandbox url> [--runs n] [--headed] [--reflow]");
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const runs = Number(flag("runs") ?? 10);
const out = flag("out");
const css = flag("css");
const all = args.includes("--all");
/** The storage keys' prefix (storageKey in contracts): the root package's name. */
const brand = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { name: string }).name;
const switches = args.flatMap((a, i) => (args[i - 1] === "--arg" ? [a] : []));
/**
 * A pixel this bright in every channel is light for a dark theme. Not only white: cards and the sidebar are
 * translucent, so over a white page they come out a light grey.
 */
const WHITE = 140;
/** A region with this share of light pixels flashed. A dark board's text and badges are about 1.5%. */
const FLASHED = 0.1;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Frame {
  data: string;
  at: number;
}

const cdpEndpoint = flag("cdp");
const browser = cdpEndpoint
  ? await chromium.connectOverCDP(cdpEndpoint)
  : await chromium.launch({ headless: !args.includes("--headed"), args: switches });
const context = cdpEndpoint
  ? browser.contexts()[0]!
  : await browser.newContext({ viewport: { width: 1600, height: 960 }, colorScheme: "dark" });
const page = cdpEndpoint ? context.pages().find((p) => p.url().startsWith(url))! : await context.newPage();
const motion = args.includes("--reflow") ? "reflow" : "snapshot";
if (!cdpEndpoint) await page.goto(url);
await page.waitForSelector("[data-task-card]");
// --storage theme=light, --storage theme-id=ember: the app's own saved prefs (storageKey), set before measuring.
const stored = args.flatMap((a, i) => (args[i - 1] === "--storage" ? [a.split("=") as [string, string]] : []));
if (stored.length) {
  await page.evaluate(
    ({ prefix, entries }) => {
      for (const [key, value] of entries) localStorage.setItem(`${prefix}:${key}`, value);
      location.reload();
    },
    { prefix: brand, entries: stored },
  );
  await page.waitForLoadState("load");
  await page.waitForSelector("[data-task-card]");
}
await setMotion(page, motion);
if (css) await page.addStyleTag({ content: readFileSync(css, "utf8") });

const regions = await page.evaluate(() => {
  const box = (selector: string) => {
    const r = document.querySelector(selector)?.getBoundingClientRect();
    return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
  };
  return { board: box("[data-board-scroll]"), sidebar: box('[data-slot="sidebar-container"]') };
});

const cdp = await context.newCDPSession(page);
let frames: Frame[] = [];
const started = performance.now();
cdp.on("Page.screencastFrame", ({ data, sessionId }) => {
  frames.push({ data, at: performance.now() - started });
  void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
});
await cdp.send("Page.startScreencast", { format: "png", everyNthFrame: 1, maxWidth: 1600, maxHeight: 960 });

const cards = await page.$$eval("[data-task-card]", (els) =>
  els
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.top > 120 && r.bottom < window.innerHeight - 40 && r.left > 0 && r.right < window.innerWidth / 2;
    })
    .map((el) => el.getAttribute("data-task-card")!),
);
const sidebar = args.includes("--sidebar");
const results: Array<{ white: Record<string, number>; slowest: number }> = [];
let panel: Rect | null = null;
for (let run = 0; run < runs; run++) {
  for (const kind of ["open", "close"] as const) {
    frames = [];
    // Every animation frame's interval for the length of the slide: the main thread's view of how smooth it ran.
    await page.evaluate(() => {
      const times: number[] = [];
      window.flashCheckFrameTimes = times;
      const tick = (t: number) => {
        times.push(t);
        if (times.length < 2 || t - times[0]! < 700) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    if (sidebar) await page.keyboard.press("ControlOrMeta+b");
    else if (kind === "open") await page.click(`[data-task-card="${cards[run % cards.length]}"]`);
    else await page.keyboard.press("Escape");
    await page.waitForTimeout(900);
    if (kind === "open" && !sidebar) {
      panel = await page.$eval("[data-task-panel]", (el) => el.getBoundingClientRect().toJSON());
    }
    if (!sidebar) {
      // The browser's URL must catch up with the panel, however its write was timed.
      const search = await page.evaluate(() => location.search);
      if (search.includes("task=") !== (kind === "open")) throw new Error(`URL after ${kind}: ${search || "(none)"}`);
    }
    const times = await page.evaluate(() => window.flashCheckFrameTimes ?? []);
    const slowest = Math.round(Math.max(0, ...times.slice(1).map((t, i) => t - times[i]!)));
    const white = await analyse(frames, { ...regions, panel }, out ? join(out, `${run}-${kind}`) : undefined);
    results.push({ white, slowest });
    const label = sidebar ? `sidebar ${run}` : `${run} ${kind.padEnd(5)}`;
    console.log(
      `${label} frames ${String(frames.length).padStart(3)} slowest ${slowest} ms white ${JSON.stringify(white)}`,
    );
  }
}
await cdp.send("Page.stopScreencast");
const total = results.reduce((n, r) => n + Object.values(r.white).reduce((a, b) => a + b, 0), 0);
const slowest = results.map((r) => r.slowest).sort((a, b) => a - b);
const median = slowest[Math.floor(slowest.length / 2)];
console.log(
  `FLASH_RESULT ${JSON.stringify({ motion, sidebar, runs, whiteFrames: total, medianSlowestFrameMs: median, switches })}`,
);
await browser.close();

async function setMotion(target: Page, wanted: string) {
  // The appearance store's saved prefs (state/ui.ts), merged over the defaults on load.
  await target.evaluate(
    ({ key, value }) => {
      const saved = JSON.parse(localStorage.getItem(key) ?? "null") ?? { state: {}, version: 0 };
      if (saved.state.boardMotion === value) return;
      saved.state.boardMotion = value;
      localStorage.setItem(key, JSON.stringify(saved));
      location.reload();
    },
    { key: `${brand}:appearance`, value: wanted },
  );
  await target.waitForLoadState("load");
  await target.waitForSelector("[data-task-card]");
  const now = await target.evaluate(() => document.documentElement.dataset.boardMotion);
  if (now !== wanted) throw new Error(`Smooth board motion is ${now}, wanted ${wanted}`);
}

/** How many frames each region was mostly white in. Decodes the frames in the page, which has a PNG decoder. */
async function analyse(captured: Frame[], areas: Record<string, Rect | null>, dir?: string) {
  const counts: Record<string, number> = {};
  for (const [i, frame] of captured.entries()) {
    const shares = await page.evaluate(
      async ({ data, boxes, white }) => {
        const blob = await (await fetch(`data:image/png;base64,${data}`)).blob();
        const bitmap = await createImageBitmap(blob);
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(bitmap, 0, 0);
        const scale = bitmap.width / window.innerWidth;
        const share: Record<string, number> = {};
        for (const [name, r] of Object.entries(boxes)) {
          if (!r) continue;
          const px = ctx.getImageData(r.x * scale, r.y * scale, r.width * scale, r.height * scale).data;
          let hits = 0;
          // Every 7th pixel is plenty for a share.
          for (let p = 0; p < px.length; p += 28) {
            if (px[p]! > white && px[p + 1]! > white && px[p + 2]! > white) hits++;
          }
          share[name] = hits / (px.length / 28);
        }
        return share;
      },
      { data: frame.data, boxes: areas, white: WHITE },
    );
    if (dir && all) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${String(i).padStart(3, "0")}.png`), Buffer.from(frame.data, "base64"));
    }
    for (const [name, light] of Object.entries(shares)) {
      if (light < FLASHED) continue;
      counts[name] = (counts[name] ?? 0) + 1;
      if (dir && !all) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${String(i).padStart(3, "0")}-${name}.png`), Buffer.from(frame.data, "base64"));
      }
    }
  }
  return counts;
}

declare global {
  interface Window {
    flashCheckFrameTimes?: number[];
  }
}
