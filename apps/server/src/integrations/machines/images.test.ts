import { attachmentToken, machineAttachmentPath } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";

// Images attached on a machine, copied back to the board (docs/features/remote-machines.md#images).

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const DAY_MS = 24 * 60 * 60 * 1000;

async function setup() {
  const pair = await createBoardAndRunner();
  stops.push(pair.stop);
  const { board, machine } = pair;
  const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const task = board.services.tasks.create({
    projectId: project.id,
    title: "Ship the thing",
    plan: { phases: [{ title: "Build", steps: [{ title: "Screen capture" }] }] },
  });
  await board.integrations.machineSync.handOver(task.id, machine.id, "user");
  // What `update_step(images)` does on the machine: the file stored there, its token in the step's notes.
  const attachThere = (filename = "capture.png") => {
    const image = pair.runner.services.attachments.upload({ taskId: task.id, filename, mime: "image/png", bytes: PNG });
    const step = pair.runner.services.tasks.detail(task.id).phases[0]!.steps[0]!;
    pair.runner.services.plans.updateStep(
      step.id,
      { notes: [step.notes, attachmentToken(image.id, filename)].filter(Boolean).join("\n\n") },
      "claude",
    );
    return image;
  };
  /** One read of the log, and the copying back it starts. */
  const syncImages = async () => {
    await pair.sync();
    await board.integrations.remoteWork.fetchImages(machine.id, []);
  };
  const ask = (id: string) =>
    board.integrations.machines.request(machine.id, `${machineAttachmentPath(id)}?taskId=${task.id}`);
  return { ...pair, project, task, attachThere, syncImages, ask };
}

describe("a machine serving its images", () => {
  it("serves an image of a task it holds, with its type and name", async () => {
    const { attachThere, ask } = await setup();
    const image = attachThere("login page.png");
    const res = await ask(image.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(decodeURIComponent(res.headers.get("x-attachment-filename")!)).toBe("login page.png");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
  });

  it("answers 404 for an id it doesn't have, or one of another task", async () => {
    const { project, attachThere, ask, board, machine } = await setup();
    expect((await ask("00000000-0000-4000-8000-000000000000")).status).toBe(404);
    const image = attachThere();
    const other = board.services.tasks.create({ projectId: project.id, title: "Other" });
    const res = await board.integrations.machines.request(
      machine.id,
      `${machineAttachmentPath(image.id)}?taskId=${other.id}`,
    );
    expect(res.status).toBe(404);
  });

  it("still serves a given-back task's image within the day, and drops it after", async () => {
    const { board, runner, task, attachThere, ask } = await setup();
    const image = attachThere();
    // Copied straight away by the release's own read, so asked of the machine here directly.
    await board.integrations.machineSync.release(task.id, {}, "user");
    expect(runner.services.workingCopies.role(task.id)).toBeNull();
    runner.services.attachments.sweep();
    expect((await ask(image.id)).status).toBe(200);

    // A day on, the sweep drops what was kept.
    const later = new Date(Date.now() + DAY_MS + 60_000);
    const realNow = Date.now;
    Date.now = () => later.getTime();
    try {
      runner.services.attachments.sweep();
    } finally {
      Date.now = realNow;
    }
    expect((await ask(image.id)).status).toBe(404);
  });
});

describe("the board copying back a machine's images", () => {
  it("copies an image in a step's notes to the board under the same id, and says the task changed", async () => {
    const { board, task, attachThere, syncImages } = await setup();
    const image = attachThere();
    board.events.length = 0;
    await syncImages();
    const copied = board.services.attachments.read(image.id);
    expect(copied.attachment).toMatchObject({ taskId: task.id, filename: "capture.png", mime: "image/png" });
    expect(new Uint8Array(copied.bytes)).toEqual(PNG);
    expect(board.events.some((e) => "taskId" in e && e.taskId === task.id)).toBe(true);
  });

  it("copies one attached just before a hand-back, after the machine dropped its copy", async () => {
    const { board, runner, task, net, attachThere, machine, syncImages } = await setup();
    const image = attachThere();
    runner.services.tasks.move(task.id, { status: "done" }, "claude");
    // The image isn't read until the task is back.
    net.rewrite = (path, res) => {
      if (path.startsWith("/machine/attachments/")) throw new TypeError("fetch failed");
      return res;
    };
    await syncImages();
    await board.integrations.machineSync.handBackFinished(machine.id);
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
    expect(runner.services.workingCopies.role(task.id)).toBeNull();
    // What the hand-back's read started ends first; the read after the link is back asks again.
    await board.integrations.remoteWork.fetchImages(machine.id, []);
    expect(() => board.services.attachments.get(image.id)).toThrow("Attachment not found");
    net.rewrite = null;
    await board.integrations.remoteWork.fetchImages(machine.id, []);
    // The runner has no row for it any more: the name comes from the step's text.
    expect(board.services.attachments.get(image.id)).toMatchObject({ taskId: task.id, filename: "capture.png" });
  });

  it("waits for a machine from before images came back, and copies them once it is updated", async () => {
    const { board, net, task, attachThere, syncImages, link, machine } = await setup();
    const image = attachThere();
    // An older runner: it doesn't say it serves images, and has no route for them.
    net.rewrite = async (path, res) => {
      if (path.startsWith("/machine/attachments/")) return new Response("404 Not Found", { status: 404 });
      if (path !== "/machine/descriptor") return res;
      const descriptor = (await res.json()) as { capabilities: string[] };
      const capabilities = descriptor.capabilities.filter((c) => c !== "attachmentsBack");
      return Response.json({ ...descriptor, capabilities });
    };
    await link(true);
    await syncImages();
    await syncImages();
    expect(net.sent.filter((r) => r.path === `/machine/attachments/${image.id}`)).toHaveLength(0);
    expect(() => board.services.attachments.get(image.id)).toThrow("Attachment not found");

    // Updated: it says so, and the image waiting since comes, though its task hasn't changed.
    net.rewrite = null;
    await link(true);
    expect(board.integrations.machines.can(machine.id, "attachmentsBack")).toBe(true);
    await syncImages();
    expect(board.services.attachments.get(image.id).taskId).toBe(task.id);
  });

  it("asks again after a bare 404, which is a route the machine doesn't have, not a missing image", async () => {
    const { board, net, task, attachThere, syncImages } = await setup();
    const image = attachThere();
    net.rewrite = (path, res) =>
      path.startsWith("/machine/attachments/") ? new Response("404 Not Found", { status: 404 }) : res;
    await syncImages();
    expect(() => board.services.attachments.get(image.id)).toThrow("Attachment not found");
    net.rewrite = null;
    await syncImages();
    expect(board.services.attachments.get(image.id).taskId).toBe(task.id);
    expect(net.sent.filter((r) => r.path === `/machine/attachments/${image.id}`)).toHaveLength(2);
  });

  it("asks once for an image the machine no longer has", async () => {
    const { board, runner, net, attachThere, syncImages } = await setup();
    const image = attachThere();
    runner.services.attachments.discard([image.id]);
    await syncImages();
    await syncImages();
    expect(() => board.services.attachments.get(image.id)).toThrow("Attachment not found");
    expect(net.sent.filter((r) => r.path === `/machine/attachments/${image.id}`)).toHaveLength(1);
  });

  it("asks again after the next read when the machine couldn't be reached", async () => {
    const { board, task, net, attachThere, syncImages } = await setup();
    const image = attachThere();
    // The log is read, then the link drops before the image is asked for.
    net.rewrite = (path, res) => {
      if (path.startsWith("/machine/attachments/")) throw new TypeError("fetch failed");
      return res;
    };
    await syncImages();
    expect(() => board.services.attachments.get(image.id)).toThrow("Attachment not found");
    net.rewrite = null;
    // Nothing changed on the task since: the image is still asked for.
    await syncImages();
    expect(board.services.attachments.get(image.id).taskId).toBe(task.id);
  });
});
