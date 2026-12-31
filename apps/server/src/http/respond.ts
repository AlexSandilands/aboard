import { Readable } from "node:stream";
import { ACTOR_HEADER, type ApiErrorBody } from "@repo/contracts";
import type { Context } from "hono";
import { z } from "zod";
import { AppError, httpStatusFor } from "../errors.ts";
import { lostManage } from "./caller.ts";
import { CANT_MANAGE } from "./managePaths.ts";

type Handler = (c: Context) => Response | Promise<Response>;

/** Whoever asks lost the permission the guard let them through on: its 403, from further in. */
class Forbidden extends Error {}

/** Asked once a body is here, as a sender can hold it back until after its permission was taken away. */
function refuseLate(c: Context): void {
  if (lostManage(c)) throw new Forbidden(CANT_MANAGE);
}

/** Maps any thrown error to the API error body and status. */
export function errorResponse(c: Context, error: unknown): Response {
  if (error instanceof AppError) {
    const body: ApiErrorBody = { error: { code: error.code, message: error.message, details: error.details } };
    return c.json(body, httpStatusFor(error.code));
  }
  if (error instanceof Forbidden) {
    const body: ApiErrorBody = { error: { code: "VALIDATION", message: error.message } };
    return c.json(body, 403);
  }
  if (error instanceof z.ZodError) {
    const body: ApiErrorBody = { error: { code: "VALIDATION", message: "Invalid request", details: error.issues } };
    return c.json(body, 400);
  }
  console.error("[api] unhandled error", c.req.method, c.req.path, error);
  const body: ApiErrorBody = { error: { code: "INTERNAL", message: "Internal server error" } };
  return c.json(body, 500);
}

/** Wraps a route handler so thrown errors become API error responses. */
export const handle =
  (fn: Handler): Handler =>
  async (c) => {
    try {
      return await fn(c);
    } catch (error) {
      return errorResponse(c, error);
    }
  };

/**
 * Answers with what `read` returns, and how long reading it and writing it as JSON took in `Server-Timing`, which a
 * browser's network panel shows beside the rest of the wait.
 */
export function timedJson(c: Context, read: () => unknown): Response {
  const start = performance.now();
  const body = read();
  const readAt = performance.now();
  const text = JSON.stringify(body);
  c.header(
    "server-timing",
    `read;dur=${(readAt - start).toFixed(1)}, json;dur=${(performance.now() - readAt).toFixed(1)}`,
  );
  return c.body(text, 200, { "content-type": "application/json" });
}

/** Parses the JSON body with `schema`; malformed JSON or schema mismatch → VALIDATION. */
export async function parseBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S>> {
  let raw: unknown;
  try {
    const text = await c.req.text();
    raw = text ? JSON.parse(text) : {};
  } catch {
    throw new AppError("VALIDATION", "Request body must be valid JSON");
  }
  refuseLate(c);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new AppError("VALIDATION", "Invalid request body", parsed.error.issues);
  return parsed.data;
}

/** The body as it is, for an upload. */
export async function bodyBytes(c: Context): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  refuseLate(c);
  return bytes;
}

/** Parses query-string parameters with `schema`. */
export function parseQuery<S extends z.ZodType>(c: Context, schema: S): z.infer<S> {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) throw new AppError("VALIDATION", "Invalid query parameters", parsed.error.issues);
  return parsed.data;
}

/** Actor for REST writes: the `ACTOR_HEADER` header, else "user". */
export const actorOf = (c: Context): string => c.req.header(ACTOR_HEADER)?.trim() || "user";

/** A file as a download, sent as it is read. */
export const fileAnswer = (
  c: Context,
  { fileName, bytes, stream }: { fileName: string; bytes: number; stream: Readable },
  headers: Record<string, string> = {},
): Response =>
  c.body(Readable.toWeb(stream) as ReadableStream, 200, {
    "content-type": "application/octet-stream",
    "content-length": String(bytes),
    "content-disposition": `attachment; filename="${fileName}"`,
    "cache-control": "no-store",
    ...headers,
  });

export const noContent = (c: Context): Response => c.body(null, 204);

/** Query-string boolean: "1"/"true" → true. */
export const queryFlag = z
  .enum(["0", "1", "true", "false"])
  .optional()
  .transform((v) => v === "1" || v === "true");

/** The `:id` route parameter. */
export const idParam = (c: Context): string => c.req.param("id") ?? "";
