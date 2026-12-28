/// <reference lib="dom" />
/**
 * The film's one take: the real app in headless Chromium, used as somebody at the board would, and photographed frame
 * by frame. The pointer, the keys and the camera are only written down here; stage.ts draws them.
 */
import { mkdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import type { Browser, Locator, Page } from "playwright";
import { BRAND } from "../../packages/contracts/src/brand.ts";
import {
  type Board,
  dressPage,
  endAgents,
  fakeSessions,
  type Fleet,
  giveAgents,
  remind,
  showChecks,
  showSail,
  tell,
} from "./board.ts";
import { type Box, type Clip, startClip } from "./clock.ts";
import { FEW, many } from "./fleet.ts";

export const FPS = 20;
/** The app's window: wide enough for its sidebar and all five columns beside it. */
export const APP = { width: 1600, height: 960 };
/** Pixels to one of the app's, so that it stays sharp where the camera goes in. */
const SHARP = 1.5;
/** How many machines there are in the end. */
const MANY = 240;

interface Point {
  x: number;
  y: number;
}

/** What the camera sees: how wide, around which point, in the app's pixels. */
export interface View extends Point {
  width: number;
}

export interface Take {
  /** The camera and the pointer, frame by frame. */
  frames: { view: View; pointer: Point }[];
  clicks: (Point & { at: number })[];
  keys: { at: number; label: string }[];
  /**
   * Where the frame before gives way to the next ones over some `frames`, and what is to stay in place meanwhile: it is
   * at `from` before and at `to` after.
   */
  cuts: { at: number; frames: number; from: View; to: View }[];
  /** The first frame of each scene. */
  scenes: { at: number; look: "app" | "space" }[];
  /** What the film says is happening, each line until the next; an empty one says nothing. */
  lines: { at: number; text: string }[];
}

const WHOLE: View = { x: APP.width / 2, y: APP.height / 2, width: APP.width };
const HEIGHT = APP.height / APP.width;
/** Where the pointer is at first: on nothing. */
const START: Point = { x: 1190, y: 440 };

/** Easing in and out, for the pointer as for the camera. */
const eased = (p: number) => (p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2);
const mix = (a: number, b: number, share: number) => a + (b - a) * share;
const middle = (box: Box): Point => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

/** The view `width` wide around a point, moved as far as it takes to stay inside `room`. */
function around(point: Point, width: number, room: Box = { x: 0, y: 0, ...APP }): View {
  const inside = (v: number, from: number, size: number, half: number) =>
    Math.min(Math.max(v, from + half), from + size - half);
  return {
    x: inside(point.x, room.x, room.width, width / 2),
    y: inside(point.y, room.y, room.height, (width * HEIGHT) / 2),
    width,
  };
}

interface Move<T> {
  from: T;
  to: T;
  at: number;
  frames: number;
}

/** Somebody at the board: moves the real pointer, presses real keys, and lets the camera follow. */
class Hand {
  readonly take: Take = {
    frames: [],
    clicks: [],
    keys: [],
    cuts: [],
    scenes: [{ at: 0, look: "app" }],
    lines: [],
  };
  #pointer = START;
  #view: View = WHOLE;
  #camera: Move<View> | null = null;
  readonly #page: Page;
  readonly #clip: Clip;

  constructor(page: Page, clip: Clip) {
    this.#page = page;
    this.#clip = clip;
  }

  get now() {
    return this.take.frames.length;
  }

  async #frame() {
    const camera = this.#camera;
    if (camera) {
      const p = eased(Math.min(1, (this.now + 1 - camera.at) / camera.frames));
      const { from, to } = camera;
      this.#view = { x: mix(from.x, to.x, p), y: mix(from.y, to.y, p), width: mix(from.width, to.width, p) };
      if (p === 1) this.#camera = null;
    }
    await this.#clip.frame();
    this.take.frames.push({ view: this.#view, pointer: this.#pointer });
    // This computer's name must never be in the film.
    if (this.now % 10 === 0) {
      const text = (await this.#page.locator("body").innerText()).toLowerCase();
      if (text.includes(hostname().toLowerCase())) throw new Error(`frame ${this.now} would show this computer's name`);
    }
  }

  async wait(ms: number) {
    for (let i = 0; i < Math.round((ms * FPS) / 1000); i++) await this.#frame();
  }

  /** What is happening from now on, in words. */
  say(text: string) {
    this.take.lines.push({ at: this.now, text });
  }

  /** Lets the server's answer arrive. */
  settle(ms?: number) {
    return this.#clip.settle(ms);
  }

  /** Lets a frame's time pass unseen. */
  skip() {
    return this.#clip.skip();
  }

  /** Lets the server's answer arrive, then plays `ms` of what it changed. */
  async answer(ms: number) {
    await this.#clip.settle();
    await this.wait(ms);
  }

  /** The camera sets off for a view, while whatever comes next goes on. */
  look(to: View, ms: number) {
    this.#camera = { from: this.#view, to, at: this.now, frames: Math.round((ms * FPS) / 1000) };
  }

  /** Another map is there from now on: everything stays where it was around Cortex, which is `to` where it was `from`. */
  cut(from: View, to: View) {
    const scale = to.width / from.width;
    const carry = <T extends Point>(p: T): T => ({
      ...p,
      x: to.x + (p.x - from.x) * scale,
      y: to.y + (p.y - from.y) * scale,
    });
    this.take.cuts.push({ at: this.now, frames: 0.6 * FPS, from, to });
    this.take.scenes.push({ at: this.now, look: "space" });
    this.take.clicks = this.take.clicks.map((click) => (click.at === this.now ? carry(click) : click));
    this.#pointer = carry(this.#pointer);
    this.#camera = null;
    this.#view = { ...carry(this.#view), width: this.#view.width * scale };
  }

  /** What is there now fades into what comes next. */
  fade() {
    this.take.cuts.push({ at: this.now, frames: 0.25 * FPS, from: WHOLE, to: WHOLE });
  }

  async at(target: Locator, fx = 0.5, fy = 0.5): Promise<Point> {
    const box = await target.boundingBox();
    if (!box) throw new Error(`${target.toString()} is not on the page`);
    return { x: box.x + box.width * fx, y: box.y + box.height * fy };
  }

  async glide(to: Point, ms: number) {
    const from = this.#pointer;
    const frames = Math.round((ms * FPS) / 1000);
    for (let i = 1; i <= frames; i++) {
      const p = eased(i / frames);
      this.#pointer = { x: mix(from.x, to.x, p), y: mix(from.y, to.y, p) };
      await this.#page.mouse.move(this.#pointer.x, this.#pointer.y);
      await this.#frame();
    }
  }

  async click(to: Point, ms: number) {
    await this.glide(to, ms);
    this.take.clicks.push({ ...to, at: this.now });
    await this.#page.mouse.down();
    await this.#page.mouse.up();
  }

  async drag(from: Point, to: Point, ms: number) {
    await this.glide(from, 200);
    await this.#page.mouse.down();
    await this.glide(to, ms);
    await this.#page.mouse.up();
  }

  async press(key: string, label?: string) {
    if (label) this.take.keys.push({ at: this.now, label });
    await this.#page.keyboard.press(key);
  }

  async type(text: string) {
    for (const letter of text) {
      await this.#page.keyboard.type(letter);
      await this.#frame();
    }
  }
}

async function openBoard(browser: Browser, url: string, board: Board, fleet: Fleet): Promise<Page> {
  const context = await browser.newContext({
    viewport: APP,
    deviceScaleFactor: SHARP,
    colorScheme: "dark",
    timezoneId: "UTC",
    reducedMotion: "no-preference",
  });
  context.setDefaultTimeout(8000);
  const page = await context.newPage();
  await page.clock.install();
  // The app may move the board as a View Transition, whose snapshots do not go by the clock that is held here; without
  // the browser's support for one it moves the same things as animations.
  await page.addInitScript(() => Object.assign(Document.prototype, { startViewTransition: undefined }));
  await dressPage(page, board, fleet);
  await fakeSessions(page, board);
  await page.goto(url);
  // The noise in the app's surfaces is too faint to see here, but the film would have to carry all of it.
  await page.addStyleTag({ content: ":root,.dark{--surface-grain:none!important}" });
  await page.locator("[data-task-card]").first().waitFor();
  await page.waitForTimeout(1500);
  return page;
}

/** Records the take into `dir`, a picture a frame. */
export async function record(browser: Browser, url: string, board: Board, dir: string): Promise<Take> {
  const fleet: Fleet = { machines: FEW };
  const blocker = board.task("Inline payment form");
  giveAgents(board, blocker.id);
  const page = await openBoard(browser, url, board, fleet);
  const card = (id: string) => page.locator(`[data-task-card="${id}"]`).first();
  const button = (name: string | RegExp) => page.getByRole("button", { name }).first();
  const freed = ["Save cards for next time", "Express checkout buttons"].map((t) => board.task(t));
  const merging = board.task("Merge shipping and billing steps");

  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const hand = new Hand(page, await startClip(page, dir, FPS, { x: 0, y: 0, ...APP }));
  await page.mouse.move(START.x, START.y);

  // A task opens beside the board, and its plan ticks off as its agent works.
  hand.say("The agent checks off each step as it finishes.");
  await hand.wait(500);
  await hand.glide(await hand.at(card(blocker.id), 0.5, 0.4), 750);
  await hand.click(await hand.at(card(blocker.id), 0.5, 0.4), 50);
  await hand.answer(1300);
  const left = (await board.stepsOf(blocker.title)).filter((s) => s.status !== "done");
  const last = left.pop()!;
  for (const [i, step] of left.entries()) {
    await board.call("PATCH", `/api/steps/${step.id}`, { status: "done" });
    await board.call("PATCH", `/api/steps/${(left[i + 1] ?? last).id}`, { status: "in_progress" });
    await hand.settle();
    await remind(page, board, blocker.id);
    await hand.answer(900);
  }

  // Then in the large window, where the agents at work on it are.
  hand.say("Agents on different machines are working on this task.");
  await hand.click(await hand.at(button("Open in window")), 700);
  await hand.answer(800);
  await hand.click(
    await hand.at(page.getByRole("region", { name: "Sessions", exact: true }).getByRole("heading")),
    700,
  );
  await hand.answer(500);
  await hand.click(await hand.at(button(/^Show \d+ more$/), 0.2), 500);
  // Near enough to read which machine each is on, and the pointer out of the way.
  hand.look(around({ x: 1060, y: 400 }, 1080), 800);
  await hand.glide({ x: 860, y: 660 }, 800);
  await hand.wait(2200);
  // They finish the last step.
  endAgents(board, blocker.id);
  await board.call("PATCH", `/api/steps/${last.id}`, { status: "done" });
  await hand.settle();
  await remind(page, board, blocker.id);
  await hand.answer(600);
  hand.look(WHOLE, 700);
  await hand.click(await hand.at(button("Close task")), 700);
  await hand.wait(900);

  // It was in the way of two others: lines show which. Once it is done, Sail starts them.
  hand.say("Sail starts agents on the two tasks that were waiting.");
  const grip = await hand.at(card(blocker.id), 0.5, 0.35);
  await hand.glide({ x: grip.x + 8, y: grip.y + 6 }, 250);
  await hand.wait(1000);
  await hand.drag(grip, await hand.at(card(board.task("Address autocomplete").id), 0.5, 0.35), 900);
  await hand.answer(700);
  await remind(page, board, blocker.id);
  await showSail(page, "start_planned", freed);
  await hand.answer(700);
  for (const task of freed) {
    await board.call("POST", `/api/tasks/${task.id}/move`, { status: "in_progress" });
    await hand.answer(350);
  }
  await hand.wait(500);
  await showSail(page, "start_planned", []);

  // The checks of a pull request fail, and Sail sees to that too.
  hand.say("Sail starts an agent to fix the failing checks.");
  const pr = card(merging.id).getByText("#91");
  const at = await hand.at(pr);
  hand.look(around({ x: at.x, y: at.y + 20 }, 1080), 800);
  await hand.glide(at, 700);
  await hand.wait(700);
  await showSail(page, "fix_prs", [merging]);
  await hand.answer(900);
  await showChecks(page, board, merging.id, "pending");
  await hand.answer(900);
  await showChecks(page, board, merging.id, "passing");
  await showSail(page, "fix_prs", []);
  await hand.answer(900);
  hand.look(WHOLE, 800);
  await hand.glide({ x: 860, y: 780 }, 700);

  // A new task, and an agent for it on another machine.
  hand.say("A new task is added to the board.");
  await hand.press("n", "N");
  await hand.answer(400);
  await hand.type("store");
  await hand.press("Enter");
  await hand.wait(200);
  await hand.type("Apple Pay at checkout");
  await hand.wait(200);
  await hand.press("Enter", "Enter");
  await hand.answer(900);
  const made = page.locator('[data-task-card][aria-label$="Apple Pay at checkout"]').first();
  hand.say("A session for it starts on a cloud VM.");
  await hand.click(await hand.at(made.getByRole("button", { name: "Hand off to an agent" })), 700);
  await hand.answer(400);
  await hand.click(await hand.at(page.getByRole("menuitem", { name: /New Claude Code session/ }), 0.4), 400);
  const message = page.getByRole("textbox", { name: "First message" });
  await message.waitFor();
  // Its link to the board has the sandbox's address in it.
  await message.fill((await message.inputValue()).replaceAll(new URL(url).origin, "https://cortex.example.com"));
  await message.evaluate((box) => (box.scrollTop = 0));
  await hand.answer(700);
  const dialog = page.getByRole("dialog").last();
  await hand.click(await hand.at(dialog.getByText("Workstation", { exact: true }).first()), 500);
  await hand.answer(400);
  await hand.click(await hand.at(page.getByText("Cloud VM", { exact: true }).last()), 400);
  await hand.answer(400);
  await hand.click(await hand.at(button("Start session")), 500);
  await hand.answer(1500);
  // The notice would lie over what comes next for some seconds more.
  for (const close of await page.getByRole("button", { name: /^(Close|Dismiss)/ }).all())
    await close.dispatchEvent("click");

  // Where all of it runs: Cortex, and the machines around it.
  hand.say("");
  await hand.click(await hand.at(page.getByLabel("Settings", { exact: true }).first()), 800);
  hand.fade();
  await page.getByRole("dialog").getByText("Cortex", { exact: true }).first().waitFor();
  // A checkout of the source has no version of its own to show.
  await page.getByText(`${BRAND.name} 0.0.0`).evaluate((line, name) => (line.textContent = name), BRAND.name);
  await hand.answer(700);
  await hand.click(await hand.at(page.getByRole("dialog").getByText("Cortex", { exact: true }).first()), 550);
  await page.locator(".cortex-stage").waitFor();
  await page.getByText(" · 0.0.0 · ").evaluate((line) => {
    line.textContent = line.textContent.replace(" · 0.0.0", "");
  });
  await hand.settle();
  hand.take.scenes.push({ at: hand.now, look: "space" });
  hand.say("Cortex holds the board, and the agents run on these four machines.");
  await hand.wait(1400);
  const orb = page.locator('button[aria-label^="Cortex,"]').first();
  const circle = async (): Promise<View> => {
    const box = (await orb.boundingBox())!;
    return { ...middle(box), width: box.width };
  };
  const small = await circle();
  hand.look({ x: 920, y: 316, width: 960 }, 1000);
  await hand.glide(await hand.at(button("Open the large map")), 900);
  await hand.click(await hand.at(button("Open the large map")), 50);

  // The large map, from as near as the small one was, then as much of it as fills the film, without the window around it.
  await page.addStyleTag({ content: ".cortex-stage [data-fixed]{display:none!important}" });
  await hand.settle(300);
  const large = await circle();
  hand.cut(small, large);
  const allAround = async (cortex: Point) => {
    const map = (await page.locator(".cortex-stage").boundingBox())!;
    return around(cortex, Math.min(map.width, map.height / HEIGHT), map);
  };
  hand.look(await allAround(large), 1200);
  await hand.glide({ x: 1330, y: 520 }, 900);
  await hand.wait(900);

  // Then hundreds of machines, which the camera draws back from.
  fleet.machines = many(MANY);
  await tell(page, { type: "fleet.changed" });
  // The map takes them in on a timer of its own, and then has Cortex elsewhere.
  let crowded = large;
  for (let i = 0; crowded.y === large.y && i < 40; i++) {
    await hand.settle(50);
    await hand.skip();
    crowded = await circle();
  }
  if (crowded.y === large.y) throw new Error("the machines did not join the map");
  hand.cut(large, crowded);
  hand.say(`Here one Cortex server has ${MANY} machines.`);
  // The window's bar is taller now that it has a search in it.
  hand.look(await allAround(crowded), 1400);
  await hand.wait(3700);
  await page.context().close();
  return hand.take;
}
