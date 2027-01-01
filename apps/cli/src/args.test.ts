import { COMMANDS } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { argsOf, GLOBAL_FLAGS, parse } from "./args.ts";
import { commandHelp } from "./help.ts";

const read = (line: string) => {
  const parsed = parse(line.split(" "));
  if (parsed.kind !== "command") throw new Error(`${line} is no command`);
  return { command: parsed.command.name, args: parsed.args, globals: parsed.globals };
};

describe("the words typed", () => {
  it("name a command, its arguments by place or by flag, and flags for every command", () => {
    expect(read("boards rename home Work")).toMatchObject({
      command: "boards rename",
      args: { board: "home", name: "Work" },
    });
    expect(read("boards rename --name Work home").args).toEqual({ board: "home", name: "Work" });
    expect(read("--json logs -n 50 --search backup")).toMatchObject({
      command: "logs",
      args: { lines: 50, search: "backup" },
      globals: { json: true, wait: true },
    });
    expect(read("step 42 2.3 done --image a.png --image b.png --no-wait -b Home")).toMatchObject({
      args: { task: "42", step: "2.3", status: "done", images: ["a.png", "b.png"] },
      globals: { wait: false, board: "Home" },
    });
    // The command's own argument of that name, not the flag for every command.
    expect(read("boards show --board home")).toMatchObject({ args: { board: "home" }, globals: {} });
    expect(read("backup bring-back old older").args).toEqual({ boards: ["old", "older"] });
    expect(read("step 42 2.3 --notes=--dashes -- done").args).toMatchObject({ notes: "--dashes", status: "done" });
  });

  it.each([
    ["boards archive", /needs <board>/],
    ["boards archive my old board", /"old board" is too much/],
    ["boards archive x --yes", /no flag --yes/],
    ["logs -n many", /takes a number/],
    ["logs --search --json", /--search needs a value/],
    ["logs --search a --search b", /takes one value/],
    ["step 42 2.3 finished", /one of: todo, in_progress, done/],
  ])("are refused when they make no command: %s", (line, why) => {
    expect(() => read(line)).toThrow(why);
  });
});

describe("every command of the list", () => {
  const offered = COMMANDS.filter((c) => c.cli);

  it.each(offered.map((c) => [c.name, c] as const))("%s has flags that don't collide, and help", (_name, command) => {
    const args = argsOf(command);
    const flags = args.map((a) => a.flag);
    expect(new Set(flags).size).toBe(flags.length);
    const shorts = [...args, ...GLOBAL_FLAGS].flatMap((a) => (a.short ? [a.short] : []));
    expect(new Set(shorts).size).toBe(shorts.length);
    expect(args.filter((a) => !a.about && !a.choices).map((a) => a.key)).toEqual([]);
    for (const { run } of command.examples ?? []) {
      const words = [...run.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
      expect(parse(words)).toMatchObject({ kind: "command", command: { name: command.name } });
    }
    expect(commandHelp(command)).toContain(command.summary);
  });
});
