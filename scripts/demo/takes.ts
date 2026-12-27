/// <reference lib="dom" />
/** The takes the film is cut from: the real app in headless Chromium, photographed frame by frame. */
import { mkdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright";
import { type Board, dressPage, showSailStarting } from "./board.ts";
import { type Box, type Clip, startClip } from "./clock.ts";
import { FEW, many, type Sketch } from "./fleet.ts";

export const FPS = 20;
/** How many machines the big map has. */
const MANY = 240;
export type TakeName = "board" | "plan" | "sail" | "few" | "many";

/** A take: how many frames, how big they are in the page's pixels, and where things worth cutting on are. */
export interface Take {
  frames: number;
  width: number;
  height: number;
  /** Points and boxes in the take, in its own pixels. */
  marks: Record<string, Box>;
}

export interface Studio {
  browser: Browser;
  /** The sandbox's address. */
  url: string;
  board: Board;
  /** The folder for the frames, one folder a take. */
  dir: string;
}

const inOut = (p: number) => (p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2);
const inOutSine = (p: number) => (1 - Math.cos(Math.PI * p)) / 2;
const mix = (a: number, b: number, share: number) => a + (b - a) * share;

async function open(
  { browser, url, board }: Studio,
  path: string,
  size: { width: number; height: number; scale?: number },
  machines?: readonly Sketch[],
): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: size.width, height: size.height },
    deviceScaleFactor: size.scale ?? 2,
    colorScheme: "dark",
    timezoneId: "UTC",
    reducedMotion: "no-preference",
  });
  context.setDefaultTimeout(8000);
  const page = await context.newPage();
  await page.clock.install();
  await dressPage(page, board.machine, machines);
  await page.goto(new URL(path, url).href);
  // The noise in the app's surfaces is too faint to see here, but a GIF would have to carry all of it.
  await page.addStyleTag({ content: ":root,.dark{--surface-grain:none!important}" });
  return page;
}

async function roll(
  studio: Studio,
  name: TakeName,
  page: Page,
  box: Box,
  marks: Take["marks"],
  record: (clip: Clip) => Promise<void>,
): Promise<Take> {
  // This computer's name must never be in a frame.
  const text = (await page.locator("body").innerText()).toLowerCase();
  if (text.includes(hostname().toLowerCase())) throw new Error(`the ${name} take would show this computer's name`);
  const dir = join(studio.dir, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const clip = await startClip(page, dir, FPS, box);
  await record(clip);
  await page.context().close();
  return { frames: clip.length, width: box.width, height: box.height, marks };
}

const card = (page: Page, id: string) => page.locator(`[data-task-card="${id}"]`).first();

/** The whole board, with work moving on it. */
async function boardTake(studio: Studio): Promise<Take> {
  const { board } = studio;
  const page = await open(studio, "/", { width: 1600, height: 900 });
  await card(page, board.task("Biometric sign-in").id).waitFor();
  await page.waitForTimeout(1200);
  // One task is finished and goes to review, and the next one takes its place: the lane stays as tall as it was.
  const finishing = board.task("Biometric sign-in");
  const next = board.task("Push notifications when an order ships");
  const [, second, third] = await board.stepsOf(finishing.title);
  const [first] = await board.stepsOf(next.title);
  const box = { x: 0, y: 0, width: 1600, height: 900 };
  return roll(studio, "board", page, box, {}, async (clip) => {
    await clip.roll(500);
    await board.call("PATCH", `/api/steps/${second!.id}`, { status: "done" });
    await clip.settle();
    await clip.roll(400);
    await board.call("PATCH", `/api/steps/${third!.id}`, { status: "done" });
    await clip.settle();
    await clip.roll(400);
    await board.call("POST", `/api/tasks/${finishing.id}/move`, { status: "review" });
    await clip.settle();
    await clip.roll(600);
    await board.call("POST", `/api/tasks/${next.id}/move`, { status: "in_progress" });
    await clip.settle();
    await clip.roll(700);
    await board.call("PATCH", `/api/steps/${first!.id}`, { status: "done" });
    await clip.settle();
    await clip.roll(1200);
  });
}

/** A task's plan, close up, ticking off. */
async function planTake(studio: Studio): Promise<Take> {
  const { board } = studio;
  const title = "Rewrite the cart drawer";
  const page = await open(studio, `/?task=${board.task(title).id}`, { width: 1600, height: 900, scale: 3 });
  const plan = page.locator('[aria-label="Task details"] button[aria-expanded]').getByText("Plan", { exact: true });
  await plan.waitFor();
  await page.waitForTimeout(1200);
  await plan.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(300);
  const at = (await plan.boundingBox())!;
  const box = { x: Math.round(at.x) - 34, y: Math.round(at.y) - 8, width: 502, height: 300 };
  const left = (await board.stepsOf(title)).filter((s) => s.status !== "done");
  return roll(studio, "plan", page, box, {}, async (clip) => {
    await clip.roll(700);
    // Not the phase's last step: the phase would fold, and the list move away from under the camera.
    for (const [i, step] of left.slice(0, 2).entries()) {
      await board.call("PATCH", `/api/steps/${step.id}`, { status: "done" });
      await board.call("PATCH", `/api/steps/${left[i + 1]!.id}`, { status: "in_progress" });
      await clip.settle();
      await clip.roll(1100);
    }
    await clip.roll(600);
  });
}

/** The task two others wait for is finished, and Sail starts both. */
async function sailTake(studio: Studio): Promise<Take> {
  const { board } = studio;
  const page = await open(studio, "/", { width: 1600, height: 900 });
  const blocker = board.task("Inline payment form");
  const freed = ["Save cards for next time", "Express checkout buttons"].map((t) => board.task(t));
  await card(page, blocker.id).waitFor();
  await page.waitForTimeout(1200);
  // The epic's cards right under the names of the columns, which stay put as the board scrolls.
  await page.addStyleTag({ content: "[data-board-scroll]::after{content:'';display:block;height:400px}" });
  await page.evaluate((id) => {
    const scroller = document.querySelector("[data-board-scroll]")!;
    const at = document.querySelector(`[data-task-card="${id}"]`)!.getBoundingClientRect();
    scroller.scrollTop += at.top - 104;
  }, blocker.id);
  await page.waitForTimeout(400);
  const box = { x: 0, y: 0, width: 1600, height: 900 };
  const left = (await board.stepsOf(blocker.title)).filter((s) => s.status !== "done");
  return roll(studio, "sail", page, box, {}, async (clip) => {
    await clip.roll(600);
    for (const step of left) {
      await board.call("PATCH", `/api/steps/${step.id}`, { status: "done" });
      await clip.settle();
      await clip.roll(300);
    }
    await clip.roll(200);
    await board.call("POST", `/api/tasks/${blocker.id}/move`, { status: "done" });
    await clip.settle();
    await clip.roll(900);
    await showSailStarting(page, freed);
    await clip.settle(100);
    await clip.roll(900);
    for (const task of freed) {
      await board.call("POST", `/api/tasks/${task.id}/move`, { status: "in_progress" });
      await clip.settle();
      await clip.roll(300);
    }
    await clip.roll(700);
    for (const task of freed) {
      const [first] = await board.stepsOf(task.title);
      await board.call("PATCH", `/api/steps/${first!.id}`, { status: "done" });
      await clip.settle();
      await clip.roll(350);
    }
    await clip.roll(1200);
  });
}

interface View {
  /** How far in. */
  k: number;
  /** Where Cortex is. */
  x: number;
  y: number;
}

/**
 * Moves the map as two fingers would: the one way to say both how far in it is and where, frame by frame. It is the
 * map's own camera that moves, so the lights turn into names and boxes as they do for a user.
 */
async function pinch(page: Page, from: View) {
  const finger = (type: string, id: number, x: number, y: number) =>
    page.evaluate(
      (e) => {
        const stage = document.querySelector(".cortex-stage")!;
        const { left, top } = stage.getBoundingClientRect();
        stage.dispatchEvent(
          new PointerEvent(e.type, {
            pointerId: e.id,
            isPrimary: e.id === 71,
            pointerType: "touch",
            clientX: left + e.x,
            clientY: top + e.y,
            bubbles: true,
          }),
        );
      },
      { type, id, x, y },
    );
  const SPREAD = 100;
  await finger("pointerdown", 71, from.x - SPREAD, from.y);
  await finger("pointerdown", 72, from.x + SPREAD, from.y);
  return async ({ k, x, y }: View) => {
    const spread = (SPREAD * k) / from.k;
    await finger("pointermove", 71, x - spread, y);
    await finger("pointermove", 72, x + spread, y);
  };
}

async function openMap(studio: Studio, machines: readonly Sketch[]): Promise<{ page: Page; box: Box }> {
  const page = await open(studio, "/settings/cortex", { width: 1280, height: 800 }, machines);
  await page.locator(".cortex-stage").waitFor();
  await page.getByRole("button", { name: "Open the large map" }).click();
  // Off the map, or it shows the name of the machine the pointer was left on.
  await page.mouse.move(2, 2);
  // The map alone, at a size of the film's own, whatever size its window is.
  await page.addStyleTag({
    content: `[role=dialog]:has(.cortex-stage){position:fixed!important;inset:0!important;width:auto!important;height:auto!important;max-width:none!important;max-height:none!important;border-radius:0!important}
      .cortex-stage [data-fixed]{display:none!important}`,
  });
  await page.waitForTimeout(900);
  const box = (await page.locator(".cortex-stage").boundingBox())!;
  return { page, box };
}

/** Where a machine and Cortex are on the map now, in the take's pixels. */
async function placeOf(page: Page, box: Box, selector: string): Promise<Box> {
  const at = (await page.locator(selector).first().boundingBox())!;
  return { ...at, x: at.x - box.x, y: at.y - box.y };
}
const machineNamed = (name: string) => `[data-machine][aria-label^="${name},"], [data-machine]:has-text("${name}")`;
const CORTEX = 'button[aria-label^="Cortex,"]';
const middle = (b: Box) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });

/** Cortex close up, then the machines around it, each with its agents. */
async function fewTake(studio: Studio): Promise<Take> {
  const { page, box } = await openMap(studio, FEW);
  const home = middle(await placeOf(page, box, CORTEX));
  const marks: Take["marks"] = {};
  return roll(studio, "few", page, box, marks, async (clip) => {
    const move = await pinch(page, { k: 1, ...home });
    const close = { k: 1.5, x: 640, y: 335 };
    const wide = { k: 1, x: 640, y: 200 };
    await move(close);
    marks.cortex = await placeOf(page, box, CORTEX);
    await clip.roll(2300);
    await clip.roll(800, (p) => {
      const e = inOut(p);
      return move({ k: mix(close.k, wide.k, e), x: 640, y: mix(close.y, wide.y, e) });
    });
    marks.machine = await placeOf(page, box, machineNamed("Workstation"));
    await clip.roll(3600);
  });
}

/** One machine among hundreds, then all of them, then the few a search finds. */
async function manyTake(studio: Studio): Promise<Take> {
  const { page, box } = await openMap(studio, many(MANY));
  const home = middle(await placeOf(page, box, CORTEX));
  const one = middle(await placeOf(page, box, machineNamed("Workstation")));
  const marks: Take["marks"] = {};
  const tools = page.getByRole("searchbox", { name: "Search machines" });
  const strip = (await tools.locator("xpath=ancestor::header").boundingBox())!;
  // The map's own top in the take, which has the bar over it as well.
  marks.map = { ...box, y: box.y - strip.y };
  marks.search = { ...(await tools.locator("xpath=..").boundingBox())! };
  return roll(
    studio,
    "many",
    page,
    { ...box, y: strip.y, height: box.height + box.y - strip.y },
    marks,
    async (clip) => {
      const move = await pinch(page, { k: 1, ...home });
      // As far in as it goes, then a little less: the lights are boxes there, with room between them.
      await move({ k: 100, ...home });
      const far = middle(await placeOf(page, box, machineNamed("Workstation")));
      const from = Math.hypot(far.x - home.x, far.y - home.y) / Math.hypot(one.x - home.x, one.y - home.y) / 1.3;
      const to = 0.86;
      /** With the point `share` of the way from the machine to Cortex in the middle. */
      const seen = (k: number, share: number): View => ({
        k,
        x: 640 + (home.x - mix(one.x, home.x, share)) * k,
        y: mix(330, 292, share) + (home.y - mix(one.y, home.y, share)) * k,
      });
      await move(seen(from, 0));
      marks.machine = await placeOf(page, box, machineNamed("Workstation"));
      await clip.roll(1600, (p) => {
        const k = from * (to / from) ** inOutSine(p);
        return move(seen(k, (1 / k - 1 / from) / (1 / to - 1 / from)));
      });
      await clip.roll(1600);
      await tools.focus();
      for (const letter of "gpu") {
        await page.keyboard.type(letter);
        await clip.roll(200);
      }
      await clip.roll(3000);
    },
  );
}

/** Shoots the takes at once, but the two that move cards on the same board one after the other. */
export async function shoot(studio: Studio): Promise<Record<TakeName, Take>> {
  const onBoard = async () => ({ board: await boardTake(studio), sail: await sailTake(studio) });
  const [cards, plan, few, hundreds] = await Promise.all([
    onBoard(),
    planTake(studio),
    fewTake(studio),
    manyTake(studio),
  ]);
  return { ...cards, plan, few, many: hundreds };
}
