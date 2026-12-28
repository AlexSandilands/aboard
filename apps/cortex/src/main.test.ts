import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND, brandEnv } from "@repo/contracts";
import { afterAll, expect, it } from "vitest";

// The package as a process: what it adds over the server's own tests is only the role it starts in.

const home = mkdtempSync(join(tmpdir(), "cortex-test-"));
let child: ChildProcess | undefined;

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = new Promise((resolve) => child!.once("close", resolve));
    child.kill();
    await closed;
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

it("starts the server in the cortex role, whatever role the environment names", { timeout: 120_000 }, async () => {
  const kept = Object.entries(process.env).filter(([key]) => !key.startsWith(brandEnv("")));
  child = spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./main.ts", import.meta.url))],
    {
      env: {
        ...Object.fromEntries(kept),
        [brandEnv("ROLE")]: "runner",
        [brandEnv("HOME")]: join(home, "data"),
        [brandEnv("PORT")]: "0",
        [brandEnv("POLLERS")]: "0",
        [brandEnv("SIGN_IN")]: "stand-in",
      },
      stdio: "pipe",
    },
  );
  const url = await new Promise<string>((resolve, reject) => {
    let out = "";
    const read = (chunk: Buffer) => {
      out += chunk.toString("utf8");
      const listening = /listening on (http:\S+)/.exec(out);
      if (listening) resolve(listening[1]!);
    };
    child!.stdout!.on("data", read);
    child!.stderr!.on("data", read);
    child!.once("close", () => reject(new Error(`The server stopped: ${out}`)));
  });

  const health = await (await fetch(`${url}/api/health`)).json();
  expect(health).toMatchObject({ ok: true, id: BRAND.id, role: "cortex" });
  expect(existsSync(join(home, "data", "data.sqlite"))).toBe(true);
  // Nothing of it is an agent app's folder: those belong to the user's computer.
  expect(readdirSync(join(home, "data"))).not.toContain("no-user-home");
});
