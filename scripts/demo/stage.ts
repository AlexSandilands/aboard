/// <reference lib="dom" />
/** Puts the film's pictures together in a page: the takes, the captions, and space behind them. */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser } from "playwright";
import { BRAND } from "../../packages/contracts/src/brand.ts";
import { CORTEX_GLOW, CORTEX_LOOK_CSS, cortexSky } from "../../packages/contracts/src/cortexLook/index.ts";
import { FRAME, LENGTH, type Picture, pictureAt, WINDOW } from "./film.ts";
import { CORTEX_AT, FONT_CSS, FPS, type Take, type TakeName } from "./takes.ts";

const root = new URL("../../", import.meta.url);
/** The app's own mark, as its page names it. */
const icon = () => {
  const page = readFileSync(new URL("apps/web/index.html", root), "utf8");
  const href = /<link rel="icon"[^>]*href="([^"]+)"/.exec(page)![1]!;
  return readFileSync(new URL(`apps/web/public${href}`, root), "utf8");
};

const html = () => `<!doctype html><html style="color-scheme:dark"><head><meta charset="utf-8"><style>
${CORTEX_LOOK_CSS}
${FONT_CSS}
:root{--canvas:#0a0a0a;--border:transparent}
*{margin:0;box-sizing:border-box}
body{width:${FRAME.width}px;height:${FRAME.height}px;overflow:hidden;position:relative;color:#f5f6f8;font-family:Geist}
.sky{z-index:0}
.map{position:absolute;inset:0;overflow:hidden}
.map img{position:absolute;left:0;max-width:none}
#window{position:absolute;left:${WINDOW.x}px;top:${WINDOW.y}px;width:${WINDOW.width}px;border-radius:14px;overflow:hidden;
  box-shadow:0 0 0 1px rgb(255 255 255 / .13)}
#window img{display:block;width:100%}
#caption{position:absolute;left:${WINDOW.x}px;top:644px;font-size:40px;line-height:52px;font-weight:500;letter-spacing:-.035em;
  white-space:pre;color:#8f9bb0}
#caption span{display:inline-block}
#caption .strong{color:#fff;font-weight:600}
#search{position:absolute;left:50%;top:22px;width:300px;height:46px;margin-left:-150px;overflow:hidden;border-radius:13px;
  border:1px solid rgb(255 255 255 / .17);background:#0b0d11}
#search img{position:absolute;max-width:none}
#flash{position:absolute;left:${CORTEX_AT.x}px;top:${CORTEX_AT.y}px;width:560px;height:560px;margin:-280px;border-radius:50%;
  background:radial-gradient(circle,rgb(255 255 255 / .8),rgb(${CORTEX_GLOW.dark.join(" ")} / .55) 16%,rgb(${CORTEX_GLOW.dark.join(" ")} / .16) 40%,transparent 68%)}
#end{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;gap:30px;
  font-size:128px;line-height:1;font-weight:600;letter-spacing:-.045em}
#end svg{width:124px;height:124px}
</style></head><body>${cortexSky()}
<div class="map"><img></div><div class="map"><img></div><div id="flash"></div>
<div id="window"><img></div><div id="search"><img></div><div id="caption"></div>
<div id="end">${icon()}<div id="name"></div></div></body></html>`;

/** Runs in the page: draws one picture, its images decoded before it returns. */
async function draw(args: { picture: Picture; takes: Record<TakeName, Take>; cortex: { x: number; y: number } }) {
  const { picture, takes, cortex } = args;
  const el = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const show = async (img: HTMLImageElement, take: TakeName, frame: number) => {
    const src = `/${take}/${String(frame).padStart(5, "0")}.png`;
    if (img.getAttribute("src") === src) return;
    img.src = src;
    await img.decode();
  };
  await Promise.all(
    [...document.querySelectorAll<HTMLElement>(".map")].map(async (host, i) => {
      const map = picture.maps[i];
      host.style.display = map ? "" : "none";
      if (!map) return;
      const img = host.querySelector("img")!;
      await show(img, map.take, map.frame);
      img.style.width = `${takes[map.take].width}px`;
      // The take may have the map's own bar over it, which stays out of the picture.
      img.style.top = `${-(takes[map.take].marks.map?.y ?? 0)}px`;
      host.style.opacity = String(map.alpha);
      host.style.maskImage =
        map.reach === undefined
          ? ""
          : `radial-gradient(circle ${map.reach}px at ${cortex.x}px ${cortex.y}px, #000 55%, transparent)`;
    }),
  );
  const host = el("#window");
  const { window: app } = picture;
  host.style.display = app ? "" : "none";
  if (app) {
    await show(host.querySelector("img")!, app.take, app.frame);
    host.style.opacity = String(app.alpha);
    host.style.transform = `translate(${app.x}px,${app.y}px) scale(${app.scale})`;
  }
  el("#caption").replaceChildren(
    ...picture.caption.flatMap((word) => {
      const span = document.createElement("span");
      span.textContent = word.text;
      span.className = word.strong ? "strong" : "";
      span.style.opacity = String(word.alpha);
      span.style.transform = `translateY(${word.drop * 100}%)`;
      return [span, " "];
    }),
  );
  const search = el("#search");
  search.style.opacity = String(picture.search?.alpha ?? 0);
  if (picture.search) {
    const img = search.querySelector("img")!;
    await show(img, "many", picture.search.frame);
    // The bar's search box, up to its text.
    const at = takes.many.marks.search!;
    const scale = 46 / at.height;
    img.style.width = `${takes.many.width * scale}px`;
    img.style.left = `${-at.x * scale + 8}px`;
    img.style.top = `${-at.y * scale - 1}px`;
  }
  el("#flash").style.opacity = String(picture.flash);
  const end = el("#end");
  end.style.opacity = String(picture.end?.alpha ?? 0);
  end.style.transform = `translateY(${picture.end?.rise ?? 0}px)`;
}

/**
 * Draws every frame of the film into `dir`, twice the size and then brought
 * down to 1280 px, which is cleaner than the browser drawing it small. Several pages share the work.
 */
export async function assemble(
  browser: Browser,
  takesDir: string,
  takes: Record<TakeName, Take>,
  dir: string,
  pages = 6,
): Promise<number> {
  const frames = Array.from({ length: Math.round(LENGTH * FPS) }, (_, i) => i);
  const page = html();
  mkdirSync(dir, { recursive: true });
  const work = async (mine: number[]) => {
    const context = await browser.newContext({ viewport: FRAME, deviceScaleFactor: 2, colorScheme: "dark" });
    const stage = await context.newPage();
    await stage.route("http://stage/**", (route) => {
      const { pathname } = new URL(route.request().url());
      return pathname === "/"
        ? route.fulfill({ contentType: "text/html", body: page })
        : route.fulfill({ path: join(takesDir, pathname) });
    });
    await stage.goto("http://stage/");
    await stage.evaluate(async (name) => {
      document.querySelector("#name")!.textContent = name;
      await Promise.all([500, 600].map((weight) => document.fonts.load(`${weight} 40px Geist`)));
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
      await stage.evaluate(draw, { picture: pictureAt(n / FPS, takes, FPS), takes, cortex: CORTEX_AT });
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
