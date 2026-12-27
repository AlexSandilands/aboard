/**
 * Records the README's GIF again:
 *
 *   pnpm demo:record [--out <file.gif>] [--keep]
 *
 * It starts a sandbox of this checkout with the `showcase` board, takes pictures of the real app in headless Chromium
 * frame by frame (takes.ts), cuts them into the film with its camera moves and captions (film.ts, stage.ts), encodes that
 * (gif.ts) and stops the sandbox. It needs ffmpeg, and a minute or two. --out writes somewhere else than
 * .github/assets/demo.gif, and --keep leaves the takes and the film's frames behind, to look at.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { api, setUpBoard } from "./board.ts";
import { FRAME, SCENES } from "./film.ts";
import { encodeGif, type GifScene } from "./gif.ts";
import { assemble } from "./stage.ts";
import { FPS, shoot } from "./takes.ts";

const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const root = fileURLToPath(new URL("../../", import.meta.url));
const out = outAt >= 0 ? resolve(args[outAt + 1]!) : join(root, ".github/assets/demo.gif");
const keep = args.includes("--keep");

/** What the encoder may do to each kind of scene, found by trying: as far as it goes unseen. */
const LOOKS: Record<(typeof SCENES)[number]["look"], Omit<GifScene, "first">> = {
  app: { still: 12, loss: 14, colours: 95, grain: 1 },
  space: { still: 14, loss: 18, colours: 95, grain: 0.6 },
  move: { still: 10, loss: 22, colours: 63, grain: 0.4 },
  lines: { still: 10, loss: 30, colours: 31, grain: 0 },
};

const shell = process.platform === "win32";
const pnpm = (...command: string[]) => spawnSync("pnpm", command, { cwd: root, encoding: "utf8", shell }).stdout;

async function startSandbox(): Promise<{ url: string; serverPort: number }> {
  // The film changes the board, so it needs a new one, and somebody may be using the one that runs.
  if (pnpm("sandbox", "status").includes("SANDBOX_READY")) {
    throw new Error("this checkout's sandbox is running: stop it first, with pnpm sandbox stop");
  }
  const child = spawn("pnpm", ["sandbox", "--seed", "showcase", "--prod"], {
    cwd: root,
    shell,
    stdio: ["ignore", "pipe", "inherit"],
  });
  for await (const line of createInterface({ input: child.stdout })) {
    const ready = /^SANDBOX_READY (.+)$/.exec(line);
    if (!ready) continue;
    // Or what it says later would fill the pipe and stop it.
    child.stdout.resume();
    return JSON.parse(ready[1]!) as { url: string; serverPort: number };
  }
  throw new Error("the sandbox did not start");
}

if (spawnSync("ffmpeg", ["-version"]).status !== 0) throw new Error("ffmpeg is needed, and is not on the PATH");
const work = mkdtempSync(join(tmpdir(), "demo-"));
const started = Date.now();
const say = (what: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s] ${what}`);
say("starting a sandbox");
const browser = await chromium.launch();
const { url, serverPort } = await startSandbox().catch(async (error: unknown) => {
  await browser.close();
  throw error;
});
try {
  say("shooting the takes");
  const takesDir = join(work, "takes");
  const takes = await shoot({ browser, url, board: await setUpBoard(api(serverPort)), dir: takesDir });
  say("putting the film together");
  const film = join(work, "film");
  const frames = await assemble(browser, takesDir, takes, film);
  say("encoding");
  const scenes = SCENES.map(({ from, look }) => ({ first: Math.round(from * FPS), ...LOOKS[look] }));
  await encodeGif(film, frames, out, { ...FRAME, fps: FPS, scenes });
  say(`${out}: ${frames / FPS} s, ${(statSync(out).size / 1e6).toFixed(1)} MB`);
} finally {
  await browser.close();
  pnpm("sandbox", "stop");
  if (keep) say(`kept the takes and frames in ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
// The sandbox's own process may take a moment more to go.
process.exit();
