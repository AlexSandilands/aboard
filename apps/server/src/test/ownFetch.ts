import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";

/** The statuses `Response` takes no body with. */
const NO_BODY = new Set([204, 205, 304]);

/**
 * `fetch` on a connection of its own, closed after the answer, for a test that stops and starts servers. The real one
 * keeps connections by address, in one pool for this whole process: the tests' and what the servers in it ask each
 * other. A server that starts again on its port is then sent a request on a connection its last life closed, which
 * fails with a reset (`read ECONNRESET`), as Node repeats no POST. It follows no redirect.
 */
export async function ownFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  // Reads the body and its content type as fetch does.
  const request = new Request(url, init);
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : null;
  return new Promise((resolve, reject) => {
    const sent = httpRequest(
      request.url,
      {
        method: request.method,
        headers: { ...Object.fromEntries(request.headers), ...(body ? { "content-length": body.length } : {}) },
        agent: false,
        signal: request.signal,
      },
      (answer) => {
        const headers = new Headers();
        for (let i = 0; i < answer.rawHeaders.length; i += 2)
          headers.append(answer.rawHeaders[i]!, answer.rawHeaders[i + 1]!);
        const status = answer.statusCode!;
        if (NO_BODY.has(status)) answer.resume();
        resolve(
          new Response(NO_BODY.has(status) ? null : (Readable.toWeb(answer) as ReadableStream<Uint8Array>), {
            status,
            headers,
          }),
        );
      },
    );
    // Named, as the error itself has no line of the test's: which request failed is the first thing to know.
    sent.on("error", (error) =>
      reject(new Error(`${request.method} ${request.url} failed: ${error.message}`, { cause: error })),
    );
    sent.end(body ?? undefined);
  });
}
