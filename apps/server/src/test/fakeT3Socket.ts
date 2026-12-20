import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SocketLike } from "../integrations/t3/t3Rpc.ts";

export interface SentFrame {
  id: string;
  tag: string;
  payload: unknown;
}

/** In-memory socket: `reply` answers each request frame; `opens` controls the handshake. */
export function fakeSocket(reply: (frame: SentFrame) => unknown, opens = true) {
  const sent: SentFrame[] = [];
  const listeners: Record<string, Array<(event?: { data: unknown }) => void>> = {};
  let url = "";
  let closed = false;
  const socket: SocketLike = {
    send(data) {
      const frame = JSON.parse(data) as SentFrame;
      sent.push(frame);
      const response = reply(frame);
      if (response !== undefined) {
        queueMicrotask(() => listeners.message?.forEach((l) => l({ data: JSON.stringify(response) })));
      }
    },
    close() {
      closed = true;
    },
    addEventListener(type: string, listener: (event?: { data: unknown }) => void) {
      (listeners[type] ??= []).push(listener);
    },
  } as SocketLike;
  return {
    sent,
    get url() {
      return url;
    },
    get closed() {
      return closed;
    },
    /** Fires a socket event, e.g. `emit("close")` or `emit("message", frame)`. */
    emit: (type: string, frame?: unknown) =>
      listeners[type]?.forEach((l) => l(frame === undefined ? undefined : { data: JSON.stringify(frame) })),
    open: (u: string) => {
      url = u;
      queueMicrotask(() => listeners[opens ? "open" : "error"]?.forEach((l) => l()));
      return socket;
    },
  };
}

export const success = (id: string, value: unknown) => ({
  _tag: "Exit",
  requestId: id,
  exit: { _tag: "Success", value },
});

/** The config a machine's T3 Code answers: one ready Claude provider, on full access by default. */
export const MACHINE_T3_CONFIG = {
  providers: [
    {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      status: "ready",
      models: [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, isDefault: true }],
    },
  ],
  settings: { favorites: [], defaultModelSelection: null, defaultRuntimeMode: "full-access" },
};

/**
 * T3 Code running on a runner, with the projects it has and what `projects.mutate` made. It launches every thread and
 * takes every command it is sent (a message), which `socket.sent` records. Its folder is the test's to remove.
 */
export function fakeMachineT3() {
  const t3Home = mkdtempSync(join(tmpdir(), "machine-t3-"));
  mkdirSync(join(t3Home, "userdata"));
  const origin = "http://127.0.0.1:3773";
  writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ version: 1, pid: 1, origin }));
  const projects: Array<{ id: string; title: string; workspaceRoot: string }> = [];
  /** The images uploaded to it, by the URL each went to. */
  const uploads: string[] = [];
  const fetch = (url: string) => {
    if (url.endsWith("/.well-known/t3/environment"))
      return Promise.resolve(Response.json({ environmentId: "env-engine" }));
    if (url.endsWith("/api/auth/websocket-ticket"))
      return Promise.resolve(Response.json({ ticket: "t", expiresAt: "x" }));
    if (url.endsWith("/api/orchestration/shell")) return Promise.resolve(Response.json({ threads: [], projects }));
    if (url.includes("/uploads/")) {
      uploads.push(url);
      return Promise.resolve(Response.json({}));
    }
    return Promise.resolve(Response.json({}, { status: 404 }));
  };
  /** `garbleNextLaunch`: the next launch is taken but answered with nothing the board can read. */
  const state = { garbleNextLaunch: false };
  /** Each launch's thread by its commandId: T3 de-duplicates launches by it, so a retry gets the same thread. */
  const launched = new Map<string, string>();
  const socket = fakeSocket((frame) => {
    if (frame.tag === "orchestration.dispatchCommand") return success(frame.id, { sequence: 1 });
    // What an unattended launch reads first (autoLaunchSettings): one ready provider, and the folder's branches.
    if (frame.tag === "server.getConfig") return success(frame.id, MACHINE_T3_CONFIG);
    if (frame.tag === "vcs.listRefs") {
      return success(frame.id, {
        isRepo: true,
        refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
      });
    }
    if (frame.tag === "attachments.createUploadUrl") {
      const attachmentId = `t3-image-${uploads.length + 1}`;
      return success(frame.id, { attachmentId, relativeUrl: `/uploads/${attachmentId}` });
    }
    if (frame.tag === "orchestration.launchThread") {
      const { commandId } = frame.payload as { commandId: string };
      const threadId = launched.get(commandId) ?? `thread-${socket.sent.length}`;
      const resumed = launched.has(commandId);
      launched.set(commandId, threadId);
      // Taken, then an answer the board can't read: the launch may have started, as after a lost reply.
      if (state.garbleNextLaunch) {
        state.garbleNextLaunch = false;
        return success(frame.id, {});
      }
      return success(frame.id, { threadId, resumed });
    }
    if (frame.tag !== "projects.mutate") return undefined;
    const { projectId, title, workspaceRoot } = frame.payload as Record<string, string>;
    const made = { id: projectId!, title: title!, workspaceRoot: workspaceRoot! };
    projects.push(made);
    return success(frame.id, made);
  });
  return { t3Home, projects, uploads, socket, state, overrides: { fetch, openSocket: socket.open } };
}
