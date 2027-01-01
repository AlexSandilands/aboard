import { spawn } from "node:child_process";
import { delimiter, join } from "node:path";
import { ROOT } from "./git.ts";

/** The checks that read the code without running it. They go first, all at once, and the tests only if they pass. */
export interface Step {
  name: string;
  command: string[];
}

const TYPED = ["packages/contracts", "apps/server", "apps/web", "apps/desktop", "apps/cli", "apps/cortex", "scripts"];

export interface Scope {
  /** What changed, or null for everything. */
  changed: string[] | null;
  /** CI lints every file with the rules that need types, which takes as long as the type check. */
  ci: boolean;
}

const isLinted = (path: string) => /\.(?:ts|tsx|js|mjs|cjs)$/.test(path);

/** What a change to can't affect anything but the text checks. */
const isText = (path: string) => path.endsWith(".md") && !path.startsWith("skills/");

export function stepsFor({ changed, ci }: Scope, exists: (path: string) => boolean): Step[] {
  const steps: Step[] = [
    { name: "format", command: ["oxfmt", "--check"] },
    { name: "doc links", command: ["node", "scripts/check-doc-links.ts"] },
  ];
  if (changed?.every(isText)) return steps;

  const touches = (...places: string[]) => !changed || changed.some((path) => places.some((p) => path.startsWith(p)));
  const files = changed?.filter((path) => isLinted(path) && exists(path)) ?? [];
  // A changed rule can fail any file.
  if (ci || !changed || touches(".oxlintrc", "package.json", "pnpm-lock.yaml", "scripts/lint/")) {
    steps.push({ name: "lint", command: ["oxlint", "--deny-warnings"] });
  } else {
    steps.push({ name: "lint", command: ["oxlint", "--config", ".oxlintrc.fast.json", "--deny-warnings"] });
    // Started without the shell that the tools need on Windows, which would read a file's name as part of the command.
    const typed = ["node", "node_modules/oxlint/bin/oxlint", "--deny-warnings"];
    // So many that Windows can't start a program with them all: every file, then.
    const named = files.join(" ").length < 20_000 ? files : [];
    if (files.length > 0) steps.push({ name: "lint with types", command: [...typed, ...named] });
  }
  for (const project of TYPED) {
    steps.push({ name: `types of ${project}`, command: ["tsc", "-p", join(project, "tsconfig.json")] });
  }
  steps.push(
    { name: "unused code", command: ["knip"] },
    { name: "copies", command: ["node", "scripts/check-copies.ts"] },
    { name: "shipped skills", command: ["node", "scripts/embed-board-skill.ts", "--check"] },
    { name: "required checks", command: ["node", "scripts/github-setup.ts", "--check"] },
  );
  const built = ["packages/contracts/", "apps/", "package.json", "pnpm-lock.yaml", "skills/"];
  if (touches("packages/contracts/", "apps/web/", "pnpm-lock.yaml")) {
    steps.push({ name: "web build", command: ["pnpm", "--silent", "--filter", "@repo/web", "build"] });
  }
  if (ci && touches(...built)) {
    steps.push(
      { name: "server bundle", command: ["pnpm", "--silent", "--filter", "@repo/server", "bundle"] },
      { name: "desktop build", command: ["pnpm", "--silent", "--filter", "@repo/desktop", "build"] },
    );
  }
  return steps;
}

export interface Done {
  step: Step;
  ok: boolean;
  seconds: number;
  output: string;
}

const CAN_RUN = `${join(ROOT, "node_modules/.bin")}${delimiter}${process.env.PATH ?? ""}`;

function runStep(step: Step): Promise<Done> {
  const began = performance.now();
  const [command, ...args] = step.command as [string, ...string[]];
  return new Promise((resolve) => {
    let output = "";
    const end = (ok: boolean) => resolve({ step, ok, seconds: (performance.now() - began) / 1000, output });
    const child = spawn(command === "node" ? process.execPath : command, args, {
      cwd: ROOT,
      env: { ...process.env, PATH: CAN_RUN, FORCE_COLOR: process.stdout.isTTY ? "1" : "0" },
      stdio: ["ignore", "pipe", "pipe"],
      // The tools are .cmd files on Windows, which only a shell starts.
      shell: process.platform === "win32" && command !== "node",
    });
    child.stdout.on("data", (data: Buffer) => (output += data.toString()));
    child.stderr.on("data", (data: Buffer) => (output += data.toString()));
    child.on("error", (error) => {
      output += error.message;
      end(false);
    });
    child.on("close", (code) => end(code === 0));
  });
}

/** Runs the steps all at once and prints each as it ends. Answers whether all passed. */
export async function runSteps(steps: Step[], print: (done: Done) => void): Promise<boolean> {
  const all = await Promise.all(
    steps.map(async (step) => {
      const done = await runStep(step);
      print(done);
      return done.ok;
    }),
  );
  return all.every(Boolean);
}
