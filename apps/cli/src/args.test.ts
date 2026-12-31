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

  it("take a text from a file or the standard input, JSON, and `none` for what can be cleared", () => {
    const parsed = (line: string) => parse(line.split(" ")) as Extract<ReturnType<typeof parse>, { kind: "command" }>;
    expect(parsed("plan set 42 --file plan.md --tier deep")).toMatchObject({
      args: { task: "42", tier: "deep" },
      texts: [{ key: "markdown", path: "plan.md" }],
    });
    expect(parsed("tasks note 42 -")).toMatchObject({ args: { task: "42" }, texts: [{ key: "text", path: null }] });
    expect(parsed("tasks note 42 --file -").texts).toEqual([{ key: "text", path: null }]);
    expect(read('plan edit 42 --steps [{"step":"1.1","status":"done"}]').args).toEqual({
      task: "42",
      steps: [{ step: "1.1", status: "done" }],
    });
    expect(read("tasks edit 42 --due none --epic 7 --machine None").args).toEqual({
      task: "42",
      dueDate: null,
      epic: "7",
      machine: null,
    });
    expect(read("tasks approve 42 43").args).toEqual({ tasks: ["42", "43"] });
  });

  it("switch what follows the board on, off, and back to following it", () => {
    expect(read("tasks edit 42 --label none --tier none").args).toEqual({ task: "42", labels: null, tier: null });
    expect(read("tasks edit 42 --label none --label ui").args).toEqual({ task: "42", labels: ["none", "ui"] });
    const review = (flag: string) => read(`tasks edit ${flag} 42`).args;
    expect(review("--auto-review")).toEqual({ task: "42", autoReview: true });
    expect(review("--auto-review=true")).toEqual({ task: "42", autoReview: true });
    expect(review("--auto-review=false")).toEqual({ task: "42", autoReview: false });
    for (const none of ["--auto-review none", "--auto-review=none", "--auto-review None"]) {
      expect(review(none)).toEqual({ task: "42", autoReview: null });
    }
    // One that can't be cleared takes no value, and the next word isn't its.
    expect(() => read("tasks edit 42 --priority=none")).toThrow(/--priority takes no value$/);
    expect(() => read("tasks edit 42 --auto-review=maybe")).toThrow(/no value but `none`/);
  });

  it("may be the ones other command lines use", () => {
    expect(findCommand(["board", "ls"])?.command.name).toBe("boards list");
    expect(findCommand(["task", "get", "42"])).toMatchObject({ command: { name: "tasks show" }, length: 2 });
    expect(findCommand(["epic", "list"])?.command.name).toBe("epics list");
    expect(findCommand(["tasks", "create"])?.command.name).toBe("tasks create");
    expect(findCommand(["project", "new"])?.command.name).toBe("projects add");
    expect(findCommand(["profile", "rm"])?.command.name).toBe("profile remove");
    expect(parse(["boards"])).toMatchObject({ kind: "group", words: ["boards"] });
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
    ["tasks note 42", /needs <text>, or --file <path>/],
    ["tasks note 42 hello --file note.md", /Give <text> or --file, not both/],
    ["plan set 42 --plan - --context -", /Only one text/],
    ["plan edit 42 --steps {", /--steps takes JSON/],
    ["plan edit 42 --steps [{}]", /--steps \(0\.step\)/],
    ["tasks add x --repository github.com/o/r", /no flag --repository/],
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
