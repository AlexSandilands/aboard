/// <reference lib="dom" />
/** Puts the film's pictures together in a page: the takes, the captions, and space behind them. */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser } from "playwright";
import { BRAND } from "../../packages/contracts/src/brand.ts";
import { CORTEX_GLOW, CORTEX_LOOK_CSS, cortexSky } from "../../packages/contracts/src/cortexLook/index.ts";
import { FRAME, LENGTH, type Picture, pictureAt } from "./film.ts";
import { FPS, type Take, type TakeName } from "./takes.ts";

const root = new URL("../../", import.meta.url);
/** The app's own mark, as its page names it. */
const icon = () => {
  const page = readFileSync(new URL("apps/web/index.html", root), "utf8");
  const href = /<link rel="icon"[^>]*href="([^"]+)"/.exec(page)![1]!;
  return readFileSync(new URL(`apps/web/public${href}`, root), "utf8");
};
/** The README's one line about the product. */
const tagline = () => /<strong>(.+?)\.?<\/strong>/.exec(readFileSync(new URL("README.md", root), "utf8"))![1]!;

const html = () => `<!doctype html><html style="color-scheme:dark"><head><meta charset="utf-8"><style>
${CORTEX_LOOK_CSS}
:root{--canvas:#0a0a0a;--border:transparent}
*{margin:0;box-sizing:border-box}
body{width:${FRAME.width}px;height:${FRAME.height}px;overflow:hidden;position:relative;color:#f5f5f5;
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
.sky{z-index:0}
.layer{position:absolute;inset:0;overflow:hidden;transform-origin:50% 50%;will-change:transform}
.layer img{position:absolute;left:0;top:0;transform-origin:0 0;max-width:none}
.shade{position:absolute;inset:auto 0 0}
#shade-app{height:240px;background:linear-gradient(transparent,rgb(4 5 9 / .84) 48%,rgb(4 5 9 / .97) 70%)}
#shade-space{height:150px;background:linear-gradient(transparent,rgb(4 6 11 / .86) 45%)}
#caption{position:absolute;inset:auto 0 40px;text-align:center;font-size:54px;line-height:1.2;font-weight:600;letter-spacing:-.022em;white-space:nowrap}
#search{position:absolute;left:50%;top:26px;width:520px;height:66px;margin-left:-260px;overflow:hidden;border-radius:18px;
  border:1.5px solid rgb(255 255 255 / .16);background:#0b0d11}
#search img{position:absolute;max-width:none}
#flash{position:absolute;width:760px;height:760px;margin:-380px;border-radius:50%;
  background:radial-gradient(circle,rgb(255 255 255 / .85),rgb(${CORTEX_GLOW.dark.join(" ")} / .6) 18%,rgb(${CORTEX_GLOW.dark.join(" ")} / .18) 42%,transparent 68%)}
#end{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding-bottom:16px}
#end svg{width:148px;height:148px;filter:drop-shadow(0 0 44px rgb(${CORTEX_GLOW.dark.join(" ")} / .5))}
#name{margin-top:26px;font-size:96px;line-height:1.1;font-weight:700;letter-spacing:-.035em}
#line{margin-top:14px;font-size:38px;font-weight:500;letter-spacing:-.012em;color:#c4c8d0}
</style></head><body>${cortexSky()}
<div class="layer"><img></div><div class="layer"><img></div>
<div id="flash"></div><div class="shade" id="shade-app"></div><div class="shade" id="shade-space"></div><div id="search"><img></div><div id="caption"></div>
<div id="end">${icon()}<div id="name"></div><div id="line"></div></div></body></html>`;

/** Runs in the page: draws one picture, its images decoded before it returns. */
async function draw(args: { picture: Picture; takes: Record<TakeName, Take>; width: number; height: number }) {
  const { picture, takes, width, height } = args;
  const el = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const show = async (img: HTMLImageElement, take: TakeName, frame: number) => {
    const src = `/${take}/${String(frame).padStart(5, "0")}.png`;
    if (img.getAttribute("src") === src) return;
    img.src = src;
    await img.decode();
  };
  const layers = [...document.querySelectorAll<HTMLElement>(".layer")];
  await Promise.all(
    layers.map(async (host, i) => {
      const layer = picture.layers[i];
      host.style.display = layer ? "" : "none";
      if (!layer) return;
      const { camera, window: w, take } = layer;
      const img = host.querySelector("img")!;
      await show(img, take, layer.frame);
      const scale = width / camera.w;
      img.style.width = `${takes[take].width}px`;
      img.style.transform = `translate(${-camera.x * scale}px,${-camera.y * scale}px) scale(${scale})`;
      host.style.transform = w ? `translate(${w.x - width / 2}px,${w.y - height / 2}px) scale(${w.scale})` : "";
      host.style.borderRadius = w ? `${w.radius / w.scale}px` : "";
      host.style.boxShadow = w && w.radius > 0 ? "0 0 0 1.5px rgb(255 255 255 / .16)" : "";
      host.style.opacity = String(w?.alpha ?? 1);
      const reach = w?.iris === undefined ? 0 : 38 + 62 * w.iris;
      host.style.maskImage = reach
        ? `radial-gradient(ellipse ${reach}% ${reach}% at 50% 41%, #000 40%, transparent 100%)`
        : "";
    }),
  );
  el("#shade-app").style.opacity = String(picture.shade.app);
  el("#shade-space").style.opacity = String(picture.shade.space);
  const caption = el("#caption");
  caption.textContent = picture.caption?.text ?? "";
  caption.style.opacity = String(picture.caption?.alpha ?? 0);
  caption.style.transform = `translateY(${picture.caption?.rise ?? 0}px)`;
  const search = el("#search");
  search.style.opacity = String(picture.search?.alpha ?? 0);
  if (picture.search) {
    const img = search.querySelector("img")!;
    await show(img, "many", picture.search.frame);
    // The bar's search box, up to its text.
    const at = takes.many.marks.search!;
    const scale = 66 / at.height;
    img.style.width = `${takes.many.width * scale}px`;
    img.style.left = `${-at.x * scale + 22}px`;
    img.style.top = `${-at.y * scale}px`;
    search.style.transform = `translateY(${picture.search.rise}px)`;
  }
  const flash = el("#flash");
  flash.style.opacity = String(picture.flash?.alpha ?? 0);
  if (picture.flash) Object.assign(flash.style, { left: `${picture.flash.x}px`, top: `${picture.flash.y}px` });
  const end = el("#end");
  end.style.opacity = String(picture.end?.alpha ?? 0);
  end.style.transform = `scale(${picture.end?.scale ?? 1})`;
  for (const words of ["#name", "#line"]) el(words).style.opacity = String(picture.end?.words ?? 0);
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
  const words = { name: BRAND.name, line: tagline() };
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
    await stage.evaluate((w) => {
      document.querySelector("#name")!.textContent = w.name;
      document.querySelector("#line")!.textContent = w.line;
    }, words);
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
      await stage.evaluate(draw, { picture: pictureAt(n / FPS, takes, FPS), takes, ...FRAME });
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
