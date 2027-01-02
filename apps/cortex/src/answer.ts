import { createServer } from "node:http";
import { parentPort, workerData } from "node:worker_threads";
import { acceptsPeer } from "@repo/server/peers";

// The thread that answers in the server's place during an update (answering.ts). It ends with its listener and every connection.

export interface Answers {
  port: number;
  /** The addresses to listen at: the first this machine has. */
  hosts: readonly string[];
  /** Whether a peer from the public internet is dropped, as the server does then. */
  privateOnly: boolean;
  /** The JSON for a health check, and for everything else. */
  health: string;
  away: string;
}

/** The server that was there may need a moment to let go of the port. */
const AGAIN_MS = 100;
/** After that long it is worth a line in the log. */
const IN_USE_MS = 5_000;

const { port, hosts, privateOnly, health, away } = workerData as Answers;

const server = createServer((request, response) => {
  const asksHealth = request.url?.split("?")[0] === "/api/health" && /^(GET|HEAD)$/.test(request.method ?? "");
  response.writeHead(asksHealth ? 200 : 503, {
    "content-type": "application/json",
    // A proxy that kept the connection would lose its next request on it to the handover.
    connection: "close",
    ...(asksHealth ? {} : { "retry-after": "5" }),
  });
  response.end(request.method === "HEAD" ? undefined : asksHealth ? health : away);
});
if (privateOnly) {
  server.on("connection", (socket) => {
    if (!acceptsPeer(socket)) socket.destroy();
  });
}

let host = 0;
const since = Date.now();
let said = false;
/** Null once it answers, or else why it doesn't. */
const say = (problem: string | null) => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a thread's port, not window.postMessage
  if (!said) parentPort!.postMessage(problem);
  said = true;
};
const listen = () => server.listen(port, hosts[host]);
server.on("listening", () => say(null));
server.on("error", (error: NodeJS.ErrnoException) => {
  if ((error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL") && host < hosts.length - 1) {
    host += 1;
    listen();
  } else if (error.code === "EADDRINUSE") {
    if (Date.now() - since >= IN_USE_MS) say(error.message);
    setTimeout(listen, AGAIN_MS);
  } else say(error.message);
});
listen();
