import { COMMANDS } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { argsOf, findCommand, GLOBAL_FLAGS, parse } from "./args.ts";
import { commandHelp, help } from "./help.ts";
import { OWN } from "./onThisComputer.ts";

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

  it("may be the ones other command lines use", () => {
    expect(findCommand(["board", "ls"])?.command.name).toBe("boards list");
    expect(findCommand(["task", "get", "42"])).toMatchObject({ command: { name: "tasks show" }, length: 2 });
    expect(findCommand(["profile", "rm"])?.command.name).toBe("profile remove");
    expect(parse(["boards"])).toMatchObject({ kind: "group", noun: "boards" });
  });

  it.each([
    ["bords list", /Did you mean `boards list`\?/],
    ["boards archive", /needs <board>/],
    ["boards archive my old board", /"old board" is too much.*quotes/],
    ["boards archive x --yes", /no flag --yes/],
    ["logs --serch x", /Did you mean `--search`\?/],
    ["logs -n many", /takes a number/],
    ["logs --search --json", /--search needs a value/],
    ["logs --search a --search b", /takes one value/],
    ["step 42 2.3 finished", /one of: todo, in_progress, done/],
    ["whoami now", /takes no words/],
    ["--frob status", /no flag --frob before a command/],
  ])("%s is refused with what is wrong", (line, why) => {
    expect(() => parse(line.split(" "))).toThrow(why);
  });
});

describe("every command of the list", () => {
  const offered = COMMANDS.filter((c) => c.cli);

  it("is run here when the list says so, and by Cortex otherwise", () => {
    expect(Object.keys(OWN).toSorted()).toEqual(
      offered
        .filter((c) => c.runs === "cli")
        .map((c) => c.name)
        .toSorted(),
    );
  });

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

describe("help", () => {
  it("explains a command, lists a group, and finds one by what it does", () => {
    expect(help(["backup", "restore"]).text).toMatch(/Usage: \S+ backup restore <board> \[flags\]/);
    expect(help(["boards"]).commands.map((c) => c.name)).toContain("boards delete");
    const found = help(["get back a deleted board"]).commands.map((c) => c.name);
    expect(found.slice(0, 3)).toContain("backup bring-back");
    expect(help(["stop", "sail"]).commands[0]?.name).toBe("sail pause");
    expect(help(["xyzzy"]).found).toBe(false);
  });
});
