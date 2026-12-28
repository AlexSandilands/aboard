/**
 * Records the README's film again:
 *
 *   pnpm demo:record [--out <file.avif>] [--keep]
 *
 * It starts a sandbox of this checkout with the `showcase` board, uses the real app on it in headless Chromium and
 * photographs that frame by frame (take.ts), adds the camera, the pointer and the end card (stage.ts), encodes the
 * whole as an animated AVIF and stops the sandbox. It needs an ffmpeg with SVT-AV1, and about two minutes. --out writes
 * somewhere else than .github/assets/demo.avif, and --keep leaves the take and the film's frames behind, to look at.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { api, setUpBoard } from "./board.ts";
import { assemble } from "./stage.ts";
import { FPS, record } from "./take.ts";

const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const root = fileURLToPath(new URL("../../", import.meta.url));
const out = outAt >= 0 ? resolve(args[outAt + 1]!) : join(root, ".github/assets/demo.avif");
const keep = args.includes("--keep");

const ENCODER = "libsvtav1";
const LABELS = "colorspace=bt709:color_primaries=bt709:color_trc=iec61966-2-1:range=tv";

/** Encodes the numbered PNGs in `dir` as one AVIF that plays again and again. */
function encode(dir: string) {
  const { status } = spawnSync(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(dir, "%05d.png")]
      // The colours are converted as they are labelled, or a browser would guess and show them slightly off. Ten bits a
      // channel keep the dark gradients from banding, and cost next to nothing.
      .concat(["-vf", `scale=out_color_matrix=bt709:out_range=tv,format=yuv420p10le,setparams=${LABELS}`])
      .concat(["-c:v", ENCODER, "-crf", "28", "-preset", "6", "-loop", "0", "-f", "avif", out]),
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  if (status !== 0) throw new Error(`ffmpeg ended with ${status}`);
}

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

const encoders = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
if (encoders.status !== 0) throw new Error("ffmpeg is needed, and is not on the PATH");
if (!encoders.stdout.includes(ENCODER)) {
  throw new Error(`this ffmpeg can't write AV1: install one built with SVT-AV1 (${ENCODER})`);
}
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
  say("recording the take");
  const takeDir = join(work, "take");
  const take = await record(browser, url, await setUpBoard(api(serverPort)), takeDir);
  writeFileSync(join(work, "take.json"), JSON.stringify(take));
  say("putting the film together");
  const film = join(work, "film");
  const frames = await assemble(browser, takeDir, take, film);
  say("encoding");
  encode(film);
  say(`${out}: ${frames / FPS} s, ${(statSync(out).size / 1e6).toFixed(1)} MB`);
} finally {
  await browser.close();
  pnpm("sandbox", "stop");
  if (keep) say(`kept the take and the frames in ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
// The sandbox's own process may take a moment more to go.
process.exit();
