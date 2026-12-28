/// <reference lib="dom" />
/**
 * Makes the film from the take, in a page: what the camera sees, the pointer and the keys, all in a frame with a line of
 * text below, and the name at the end.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser } from "playwright";
import { BRAND } from "../../packages/contracts/src/brand.ts";
import { APP, FPS, type Take, type View } from "./take.ts";

/** The app in the film. Around it is the background, with more room below for the line that says what is happening. */
const SCREEN = { width: 1200, height: 720 };
const EDGE = { side: 40, top: 40, bottom: 72 };
export const FRAME = {
  width: SCREEN.width + 2 * EDGE.side,
  height: EDGE.top + SCREEN.height + EDGE.bottom,
};
/** In frames: how long a line takes to come or go. */
const LINE_FADE = 0.25 * FPS;

/** In frames: how long the end card comes, stays and gives way. */
const CARD_IN = 0.6 * FPS;
const CARD = 2.2 * FPS;
const LOOP = 0.6 * FPS;

/** How long the film is, in frames, for a take of so many. */
export const filmLength = (frames: number) => frames + CARD + LOOP;

interface Layer {
  /** The take's frame. */
  frame: number;
  view: View;
  alpha: number;
}

/** All there is to one frame of the film. */
interface Picture {
  layers: Layer[];
  pointer: { x: number; y: number; alpha: number };
  /** Rings where a button was pressed, from 0 as it was to 1 as they are gone. */
  clicks: { x: number; y: number; progress: number }[];
  key: { label: string; alpha: number; drop: number } | null;
  line: { text: string; alpha: number };
  /** The end card, and how much of the app's first frame has come over it. */
  card: number;
  loop: number;
}

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const soft = (p: number) => p * p * (3 - 2 * p);

const sameView = (a: View, b: View) => a.x === b.x && a.y === b.y && a.width === b.width;

/** The line of a scene goes before the next one comes, and is away while the end card is there. */
function lineAt(n: number, lines: Take["lines"], card: number, loop: number): Picture["line"] {
  if (loop > 0) return { text: lines[0]!.text, alpha: loop };
  const i = lines.findLastIndex((l) => l.at <= n);
  const { at, text } = lines[i]!;
  const next = lines[i + 1];
  const comes = i === 0 ? 1 : clamp((n - at + 1) / LINE_FADE);
  const goes = next ? clamp((next.at - n - 1) / LINE_FADE) : 1;
  return { text, alpha: soft(Math.min(comes, goes)) * (1 - card) };
}

function pictureAt(n: number, take: Take): Picture {
  const last = take.frames.length - 1;
  const { view, pointer } = take.frames[Math.min(n, last)]!;
  const start = take.frames[0]!;
  const inFilm = (x: number, y: number, seen = view) => ({
    x: ((x - seen.x) / seen.width) * SCREEN.width + SCREEN.width / 2,
    y: ((y - seen.y) / seen.width) * SCREEN.width + SCREEN.height / 2,
  });
  // The map never rests, so where the camera does every other frame of it is enough.
  const rests = n > 0 && n <= last && sameView(view, take.frames[n - 1]!.view);
  const space = take.scenes.findLast((s) => s.at <= n)!.look === "space";
  const shown = rests && space && n % 2 === 1 ? n - 1 : Math.min(n, last);
  const layers: Layer[] = [{ frame: shown, view, alpha: 1 }];
  const cut = take.cuts.findLast(({ at }) => at <= n);
  const over = cut ? (n - cut.at + 1) / (cut.frames + 1) : 1;
  if (cut && over < 1) {
    // The old map goes on under the new one as the camera moves, its Cortex under the other's.
    const scale = cut.from.width / cut.to.width;
    const under = {
      x: cut.from.x + (view.x - cut.to.x) * scale,
      y: cut.from.y + (view.y - cut.to.y) * scale,
      width: view.width * scale,
    };
    layers[0]!.alpha = soft(over);
    layers.unshift({ frame: cut.at - 1, view: under, alpha: 1 });
  }
  const card = soft(clamp((n - last) / CARD_IN));
  const loop = soft(clamp((n - last - CARD) / LOOP));
  const key = take.keys.findLast((k) => k.at <= n);
  const held = key ? (n - key.at) / (1.1 * FPS) : 1;
  return {
    layers,
    pointer:
      loop > 0
        ? { ...inFilm(start.pointer.x, start.pointer.y, start.view), alpha: loop }
        : { ...inFilm(pointer.x, pointer.y), alpha: 1 - card },
    clicks: take.clicks
      .filter((c) => n >= c.at && n < c.at + 0.45 * FPS)
      .map((c) => ({ ...inFilm(c.x, c.y), progress: (n - c.at + 0.5) / (0.45 * FPS) })),
    key:
      key && held < 1
        ? {
            label: key.label,
            alpha: Math.min(1, held / 0.12, (1 - held) / 0.2),
            drop: 8 * (1 - Math.min(1, held / 0.12)),
          }
        : null,
    line: lineAt(n, take.lines, card, loop),
    card,
    loop,
  };
}

const root = new URL("../../", import.meta.url);
/** The app's own mark, as its page names it. */
const icon = () => {
  const page = readFileSync(new URL("apps/web/index.html", root), "utf8");
  const href = /<link rel="icon"[^>]*href="([^"]+)"/.exec(page)![1]!;
  return readFileSync(new URL(`apps/web/public${href}`, root), "utf8");
};

const html = () => `<!doctype html><html style="color-scheme:dark"><head><meta charset="utf-8"><style>
*{margin:0;box-sizing:border-box}
body{width:${FRAME.width}px;height:${FRAME.height}px;overflow:hidden;position:relative;color:#fff;
  background:radial-gradient(90% 110% at 12% 0%,#4b46b8 0%,transparent 62%),radial-gradient(80% 100% at 100% 100%,#1f5f86 0%,transparent 60%),#1d1b3f;
  font-family:ui-sans-serif,system-ui,sans-serif}
#screen{position:absolute;left:${EDGE.side}px;top:${EDGE.top}px;width:${SCREEN.width}px;height:${SCREEN.height}px;
  overflow:hidden;border-radius:14px;background:#0a0a0a}
/* Under the app, which would cut its own shadow off. */
#shadow{position:absolute;left:${EDGE.side}px;top:${EDGE.top}px;width:${SCREEN.width}px;height:${SCREEN.height}px;border-radius:14px;
  box-shadow:0 0 0 1px rgb(255 255 255 / .14),0 14px 36px rgb(0 0 0 / .45)}
#line{position:absolute;right:${EDGE.side + 4}px;bottom:0;height:${EDGE.bottom}px;display:flex;align-items:center;
  font-size:23px;font-weight:500;color:rgb(255 255 255 / .92)}
.app{position:absolute;left:0;top:0;width:${APP.width}px;height:${APP.height}px;max-width:none;transform-origin:0 0}
#shot{position:absolute;inset:0}
#pointer{position:absolute;left:0;top:0;width:26px;height:26px;filter:drop-shadow(0 2px 3px rgb(0 0 0 / .45))}
.click{position:absolute;width:40px;height:40px;margin:-20px;border-radius:50%;border:2px solid rgb(255 255 255 / .9);
  background:rgb(255 255 255 / .18)}
#key{position:absolute;left:50%;bottom:36px;padding:10px 18px;border-radius:12px;font:600 20px/1 ui-sans-serif,system-ui,sans-serif;
  letter-spacing:.02em;background:rgb(20 20 24 / .92);border:1px solid rgb(255 255 255 / .16);box-shadow:0 8px 30px rgb(0 0 0 / .35)}
#card{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:20px;
  background:rgb(10 10 14 / .55);font-weight:700;font-size:76px;line-height:1;letter-spacing:-.02em}
#card svg{width:112px;height:112px;filter:drop-shadow(0 10px 30px rgb(0 0 0 / .5))}
</style></head><body><div id="shadow"></div><div id="screen"><div id="shot"><img class="app"><img class="app"></div><div id="clicks"></div>
<div id="key"></div><div id="card">${icon()}<div id="name"></div></div><img class="app" id="first">
<svg id="pointer" viewBox="0 0 26 26"><path d="M4 2.5v18.2l4.6-4.4 3 7 3.2-1.4-3-6.9h6.5z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg></div><div id="line"></div></body></html>`;

/** Runs in the page: draws one picture, its images decoded before it returns. */
async function draw({ picture, screen, app }: { picture: Picture; screen: typeof SCREEN; app: typeof APP }) {
  const el = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const show = async (img: HTMLImageElement, layer: Layer | undefined) => {
    img.style.opacity = String(layer?.alpha ?? 0);
    if (!layer) return;
    const { view } = layer;
    const scale = screen.width / view.width;
    img.style.transform = `translate(${screen.width / 2 - view.x * scale}px,${screen.height / 2 - view.y * scale}px) scale(${scale})`;
    const src = `/${String(layer.frame).padStart(5, "0")}.png`;
    if (img.getAttribute("src") === src) return;
    img.src = src;
    await img.decode();
  };
  const { layers, pointer, clicks, key, line, card, loop } = picture;
  const whole = { x: app.width / 2, y: app.height / 2, width: app.width };
  const [under, over] = document.querySelectorAll<HTMLImageElement>("#shot img");
  await Promise.all([
    show(under!, layers[0]),
    show(over!, layers[1]),
    show(
      document.querySelector<HTMLImageElement>("#first")!,
      loop > 0 ? { frame: 0, view: whole, alpha: loop } : undefined,
    ),
  ]);
  el("#shot").style.filter = card > 0 ? `blur(${18 * card}px) saturate(${1 + 0.2 * card})` : "";
  // Or the blur would let the page show at the edges.
  el("#shot").style.transform = `scale(${1 + 0.06 * card})`;
  el("#card").style.opacity = String(card);
  el("#pointer").style.opacity = String(pointer.alpha);
  el("#pointer").style.transform = `translate(${pointer.x - 4}px,${pointer.y - 2.5}px)`;
  el("#clicks").replaceChildren(
    ...clicks.map(({ x, y, progress }) => {
      const ring = document.createElement("div");
      ring.className = "click";
      const out = 1 - (1 - progress) ** 3;
      ring.style.cssText = `left:${x}px;top:${y}px;opacity:${1 - out};transform:scale(${0.25 + 0.95 * out})`;
      return ring;
    }),
  );
  el("#line").textContent = line.text;
  el("#line").style.opacity = String(line.alpha);
  el("#key").textContent = key?.label ?? "";
  el("#key").style.opacity = String(key?.alpha ?? 0);
  el("#key").style.transform = `translate(-50%,${key?.drop ?? 0}px)`;
}

/**
 * Draws every frame of the film into `dir`, twice the size and then brought down to 1280 px, which is cleaner than the
 * browser drawing it small. Several pages share the work.
 */
export async function assemble(browser: Browser, takeDir: string, take: Take, dir: string, pages = 6): Promise<number> {
  const frames = Array.from({ length: filmLength(take.frames.length) }, (_, i) => i);
  const page = html();
  mkdirSync(dir, { recursive: true });
  const work = async (mine: number[]) => {
    const context = await browser.newContext({ viewport: FRAME, deviceScaleFactor: 2, colorScheme: "dark" });
    const stage = await context.newPage();
    await stage.route("http://stage/**", (route) => {
      const { pathname } = new URL(route.request().url());
      return pathname === "/"
        ? route.fulfill({ contentType: "text/html", body: page })
        : route.fulfill({ path: join(takeDir, pathname) });
    });
    await stage.goto("http://stage/");
    await stage.evaluate((name) => {
      document.querySelector("#name")!.textContent = name;
    }, BRAND.name);
    const cdp = await context.newCDPSession(stage);
    // One ffmpeg a page, which numbers its frames from the first it is given.
    const scaler = spawn(
      "ffmpeg",
      ["-y", "-loglevel", "error", "-f", "image2pipe", "-c:v", "png", "-framerate", "20", "-i", "-"]
        .concat(["-vf", `scale=${FRAME.width}:${FRAME.height}:flags=area`, "-start_number", String(mine[0])])
        .concat(["-fps_mode", "passthrough", join(dir, "%05d.png")]),
      { stdio: ["pipe", "inherit", "inherit"] },
    );
    const done = new Promise<void>((resolve, reject) =>
      scaler.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ended with ${code}`)))),
    );
    // How it ended says why; what was still on its way to it does not.
    scaler.stdin.on("error", () => {});
    for (const n of mine) {
      await stage.evaluate(draw, { picture: pictureAt(n, take), screen: SCREEN, app: APP });
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true });
      if (!scaler.stdin.write(Buffer.from(data, "base64"))) {
        await Promise.race([done, new Promise((r) => scaler.stdin.once("drain", r))]);
      }
    }
    scaler.stdin.end();
    await done;
    await context.close();
  };
  const each = Math.ceil(frames.length / pages);
  await Promise.all(
    Array.from({ length: pages }, (_, i) => frames.slice(i * each, (i + 1) * each))
      .filter((mine) => mine.length > 0)
      .map(work),
  );
  return frames.length;
}
