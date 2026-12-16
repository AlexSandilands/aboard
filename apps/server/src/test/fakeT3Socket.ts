import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SocketLike } from "../integrations/t3Rpc.ts";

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
  const socket = fakeSocket((frame) => {
    if (frame.tag === "orchestration.dispatchCommand") return success(frame.id, { sequence: 1 });
    if (frame.tag === "attachments.createUploadUrl") {
      const attachmentId = `t3-image-${uploads.length + 1}`;
      return success(frame.id, { attachmentId, relativeUrl: `/uploads/${attachmentId}` });
    }
    if (frame.tag === "orchestration.launchThread") {
      return success(frame.id, { threadId: `thread-${socket.sent.length}`, resumed: false });
    }
    if (frame.tag !== "projects.mutate") return undefined;
    const { projectId, title, workspaceRoot } = frame.payload as Record<string, string>;
    const made = { id: projectId!, title: title!, workspaceRoot: workspaceRoot! };
    projects.push(made);
    return success(frame.id, made);
  });
  return { t3Home, projects, uploads, socket, overrides: { fetch, openSocket: socket.open } };
}
