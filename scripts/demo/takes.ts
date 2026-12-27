/// <reference lib="dom" />
/** The takes the film is cut from: the real app in headless Chromium, photographed frame by frame. */
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "playwright";
import { type Board, dressPage, showSailStarting } from "./board.ts";
import { type Box, type Clip, startClip } from "./clock.ts";
import { FEW, many, type Sketch } from "./fleet.ts";

export const FPS = 20;
/** How many machines the big map has. */
const MANY = 240;
export type TakeName = "board" | "sail" | "few" | "many";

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

/**
 * The film's typeface, for the app as for the captions, as an interface font a user may pick. The default is whatever
 * the computer has, so the film would look different on every one that records it.
 */
const FONT = readFileSync(
  fileURLToPath(import.meta.resolve("@fontsource-variable/geist/files/geist-latin-wght-normal.woff2")),
);
export const FONT_CSS = `@font-face{font-family:Geist;font-weight:100 900;src:url(data:font/woff2;base64,${FONT.toString("base64")})}`;

/** The board's window: just wide enough for all five columns, so that their cards are as large as they can be. */
const APP = { width: 1300, height: 690 };

async function open(
  { browser, url, board }: Studio,
  path: string,
  size: { width: number; height: number },
  machines?: readonly Sketch[],
): Promise<Page> {
  const context = await browser.newContext({
    viewport: size,
    deviceScaleFactor: 2,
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
  await page.addStyleTag({
    content: `${FONT_CSS}:root{--font-sans:Geist!important}:root,.dark{--surface-grain:none!important}`,
  });
  await page.evaluate(() => document.fonts.load("500 16px Geist"));
  return page;
}

/** The board, all of it, without its sidebar. */
async function openBoard(studio: Studio): Promise<Page> {
  const page = await open(studio, "/", APP);
  await page.getByLabel("Hide sidebar").first().click();
  await page.mouse.move(2, 2);
  await page.locator("[data-task-card]").first().waitFor();
  await page.waitForTimeout(1500);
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

/** The whole board with work moving on it, then one of its tasks, whose plan ticks off. */
async function boardTake(studio: Studio): Promise<Take> {
  const { board } = studio;
  const page = await openBoard(studio);
  // One task is finished and goes to review, and the next one takes its place: the lane stays as tall as it was.
  const finishing = board.task("Biometric sign-in");
  const shown = board.task("Push notifications when an order ships");
  const [, second, third] = await board.stepsOf(finishing.title);
  const plan = await board.stepsOf(shown.title);
  return roll(studio, "board", page, { x: 0, y: 0, ...APP }, {}, async (clip) => {
    await clip.roll(450);
    for (const step of [second!, third!]) {
      await board.call("PATCH", `/api/steps/${step.id}`, { status: "done" });
      await clip.settle();
      await clip.roll(350);
    }
    await board.call("POST", `/api/tasks/${finishing.id}/move`, { status: "review" });
    await clip.settle();
    await clip.roll(600);
    await board.call("POST", `/api/tasks/${shown.id}/move`, { status: "in_progress" });
    await board.call("PATCH", `/api/steps/${plan[0]!.id}`, { status: "in_progress" });
    await clip.settle();
    await clip.roll(1250);
    // As a user would: Alt and a click open a task in a window of its own, which grows out of the card.
    const at = (await card(page, shown.id).boundingBox())!;
    await page.keyboard.down("Alt");
    await page.mouse.click(at.x + 110, at.y + 60);
    await page.keyboard.up("Alt");
    await page.mouse.move(2, 2);
    await clip.settle();
    await clip.roll(1100);
    for (const i of [0, 1]) {
      await board.call("PATCH", `/api/steps/${plan[i]!.id}`, { status: "done" });
      await board.call("PATCH", `/api/steps/${plan[i + 1]!.id}`, { status: "in_progress" });
      await clip.settle();
      await clip.roll(1050);
    }
    await clip.roll(1000);
  });
}

/** The task two others wait for is finished, and Sail starts both. */
async function sailTake(studio: Studio): Promise<Take> {
  const { board } = studio;
  const page = await openBoard(studio);
  const blocker = board.task("Inline payment form");
  const freed = ["Save cards for next time", "Express checkout buttons"].map((t) => board.task(t));
  // The epic's whole lane right under the names of the columns, which stay put as the board scrolls.
  await page.addStyleTag({ content: "[data-board-scroll]::after{content:'';display:block;height:400px}" });
  await page.evaluate((id) => {
    const scroller = document.querySelector("[data-board-scroll]")!;
    const at = document.querySelector(`[data-task-card="${id}"]`)!.getBoundingClientRect();
    scroller.scrollTop += at.top - 190;
  }, blocker.id);
  await page.waitForTimeout(400);
  const left = (await board.stepsOf(blocker.title)).filter((s) => s.status !== "done");
  return roll(studio, "sail", page, { x: 0, y: 0, ...APP }, {}, async (clip) => {
    await clip.roll(500);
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

/** Where both maps have Cortex and how far in they are, so that one can take the other's place around it. */
export const CORTEX_AT: View = { k: 0.86, x: 640, y: 292 };

/** Puts Cortex there, and says where the map is in the page. */
async function frameMap(page: Page, box: Box): Promise<void> {
  const cortex = (await page.locator('button[aria-label^="Cortex,"]').first().boundingBox())!;
  const home = { x: cortex.x + cortex.width / 2 - box.x, y: cortex.y + cortex.height / 2 - box.y };
  await (
    await pinch(page, { k: 1, ...home })
  )(CORTEX_AT);
}

/** Cortex with a few machines around it, each with its agents. */
async function fewTake(studio: Studio): Promise<Take> {
  const { page, box } = await openMap(studio, FEW);
  return roll(studio, "few", page, { ...box, height: 720 }, {}, async (clip) => {
    await frameMap(page, box);
    await clip.roll(6500);
  });
}

/** The same with hundreds of them, then the few a search finds. */
async function manyTake(studio: Studio): Promise<Take> {
  const { page, box } = await openMap(studio, many(MANY));
  const field = page.getByRole("searchbox", { name: "Search machines" });
  const bar = (await field.locator("xpath=ancestor::header").boundingBox())!;
  const marks: Take["marks"] = {
    // The map's own top in the take, which has the bar over it as well.
    map: { ...box, y: box.y - bar.y },
    search: (await field.locator("xpath=..").boundingBox())!,
  };
  return roll(studio, "many", page, { ...box, y: bar.y, height: 720 + box.y - bar.y }, marks, async (clip) => {
    await frameMap(page, box);
    await clip.roll(3300);
    await field.focus();
    for (const letter of "gpu") {
      await page.keyboard.type(letter);
      await clip.roll(200);
    }
    await clip.roll(3400);
  });
}

/** Shoots the takes at once, but the two that move cards on the same board one after the other. */
export async function shoot(studio: Studio): Promise<Record<TakeName, Take>> {
  const onBoard = async () => ({ board: await boardTake(studio), sail: await sailTake(studio) });
  const [cards, few, hundreds] = await Promise.all([onBoard(), fewTake(studio), manyTake(studio)]);
  return { ...cards, few, many: hundreds };
}
