import { promisify } from "node:util";
import { constants, gzip } from "node:zlib";
import type { MiddlewareHandler } from "hono";

const gzipped = promisify(gzip);

/** Below this an answer fits in a packet or two either way. */
const MIN_BYTES = 2048;

/** Whether `Accept-Encoding` takes gzip: named, and not with `q=0`. */
const takesGzip = (accepts: string | undefined): boolean =>
  (accepts ?? "").split(",").some((part) => /^\s*gzip\s*(?:;\s*q=(?!0(?:\.0*)?\s*$).*)?$/i.test(part));

/**
 * Compresses what `/api` answers a read with, off the event loop: a board's tasks are half a megabyte of JSON, a tenth of that
 * compressed. Only whole JSON answers: a file that is downloaded, an image and a stream go out as they are, and so do
 * `/events` and `/mcp`, which aren't under `/api`.
 */
export const compressAnswers: MiddlewareHandler = async (c, next) => {
  await next();
  const { headers, status } = c.res;
  if (c.req.method !== "GET" || status !== 200) return;
  if (!headers.get("content-type")?.startsWith("application/json")) return;
  if (headers.has("content-encoding") || headers.has("content-disposition")) return;
  c.header("vary", "Accept-Encoding", { append: true });
  if (!takesGzip(c.req.header("accept-encoding"))) return;
  const body = Buffer.from(await c.res.arrayBuffer());
  const small = body.length < MIN_BYTES;
  // The fastest level: the others take several times as long for a few percent less.
  const sent = small ? body : await gzipped(body, { level: constants.Z_BEST_SPEED });
  c.res = new Response(new Uint8Array(sent), c.res);
  c.res.headers.delete("content-length");
  if (!small) c.res.headers.set("content-encoding", "gzip");
};
