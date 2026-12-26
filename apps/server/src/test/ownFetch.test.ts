import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { ownFetch } from "./ownFetch.ts";

const listen = (port: number) =>
  new Promise<Server>((resolve) => {
    const server = createServer((req, res) => {
      if (req.url === "/none") return void res.writeHead(204).end();
      let body = "";
      req.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
      req.on("end", () => {
        res.setHeader("set-cookie", ["a=1", "b=2"]);
        res.writeHead(302, { location: "/elsewhere" }).end(`${req.method} ${req.headers["content-type"]} ${body}`);
      });
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
const stop = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

it("reaches a server that started again on its port, where fetch would use the connection its last life closed", async () => {
  let server = await listen(0);
  const { port } = server.address() as AddressInfo;
  const post = () =>
    ownFetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "{}", headers: { "content-type": "text/json" } });
  await (await post()).text();
  await stop(server);
  server = await listen(port);
  const answer = await post();
  expect(answer.status).toBe(302);
  expect(answer.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
  expect(await answer.text()).toBe("POST text/json {}");
  expect((await ownFetch(`http://127.0.0.1:${port}/none`)).status).toBe(204);
  await stop(server);
  await expect(post()).rejects.toThrow(`POST http://127.0.0.1:${port}/ failed: `);
});
