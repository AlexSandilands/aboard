import { afterEach, describe, expect, it } from "vitest";
import { stopServers } from "../test/boards.ts";
import { commandLine, type CommandLine } from "../test/commandLine.ts";
import { ageLinks, ctxOf, seed, TIMEOUT } from "../test/projectMoves.ts";

// `boards move` and its preview (docs/features/project-moves.md): what the move itself does is projectMoves/*.test.ts'.

afterEach(stopServers);

async function boards() {
  const line = await commandLine();
  const { server } = line;
  const from = server.host.defaultId();
  const personal = await server.add("Personal");
  return { ...line, from, personal, here: ctxOf(server, from), there: ctxOf(server, personal.id) };
}

const facts = (asked: Awaited<ReturnType<CommandLine["own"]>>) =>
  asked.run!.question!.facts.map(({ label, value }) => `${label}: ${value}`);

describe("moving a project to another board from a terminal", TIMEOUT, () => {
  it("shows what it would do, moves it for the owner at once, and says where it is", async () => {
    const { own, here, there } = await boards();
    const { project } = seed(here);
    // A number that is taken there.
    there.services.tasks.create({
      projectId: there.services.projects.create({ title: "Mine" }).id,
      title: "First",
    });

    const args = { projectId: "App", to: "personal" };
    const shown = await own("boards move preview", args);
    expect(shown).toMatchObject({ state: "read", run: null });
    expect(shown.text).toMatch(/^Moves 2 tasks and 1 epic from .* to Personal\./);
    expect(shown.text).toMatch(/It gets a new number|1 of them gets a new number/);
    expect(here.services.projects.get(project.id).title).toBe("App");

    const moved = await own("boards move", args);
    expect(moved).toMatchObject({ state: "done", error: null });
    expect(moved.text).toMatch(/^Moved 3 tasks to “Personal”; 1 task got a new number\.\n(.*\n)*http.*\/b\/\w+/);
    expect(there.services.projects.get(project.id).title).toBe("App");
    expect(here.services.projects.list().map((p) => p.title)).not.toContain("App");
  });

  it("goes to a new board, and not to one whose name is taken", async () => {
    const { own, server, here } = await boards();
    seed(here);
    const taken = await own("boards move", { projectId: "App", newBoard: "personal" });
    expect(taken.error).toMatch(/There is a board called personal already/);
    expect((await own("boards move", { projectId: "App", newBoard: "Side" })).state).toBe("done");
    expect((await server.list()).map((b) => b.name)).toContain("Side");
  });

  it("waits for a yes when an agent asks, which is for what the owner was shown", async () => {
    const { agent, onMachine, answer, here, there } = await boards();
    const { project } = seed(here);
    for (const [asks, yes, ends] of [
      [agent, false, "refused"],
      [onMachine, true, "done"],
    ] as const) {
      expect((await asks("boards move preview", { projectId: "App", to: "Personal" })).state).toBe("read");
      const asked = await asks("boards move", { projectId: "App", to: "Personal" });
      expect(asked.run).toMatchObject({
        state: "waiting",
        question: { title: "Move the project “App” to “Personal”?" },
      });
      expect(facts(asked)).toEqual(expect.arrayContaining(["To: Personal", "Moves: 2 tasks and 1 epic"]));
      expect((await answer(asked, yes)).state).toBe(ends);
    }
    expect(there.services.projects.get(project.id).title).toBe("App");
  });

  it("says which project there is the same, puts its tasks into it with --into, and into no other", async () => {
    const { own, here, there } = await boards();
    const repository = "github.com/acme/app";
    here.services.projects.create({ title: "App", repository });
    const mine = there.services.projects.create({ title: "Mine", repository });
    there.services.projects.create({ title: "Another" });
    const args = { projectId: "App", to: "Personal" };
    expect((await own("boards move preview", args)).text).toMatch(/Mine there, which has the same repository/);
    expect((await own("boards move", { ...args, into: "Nope" })).error).toMatch(/No project "Nope"/);
    expect((await own("boards move", { ...args, into: "Another" })).error).toMatch(
      /only be put into the project on "Personal" that is this one/,
    );
    const moved = await own("boards move", { ...args, into: "Mine" });
    expect(moved).toMatchObject({ state: "done", data: { moved: { projectId: mine.id } } });
  });
});

describe("moving single tasks to another board from a terminal", TIMEOUT, () => {
  it("puts them into the project --into names, and refuses to guess one", async () => {
    const { own, agent, answer, here, there } = await boards();
    const { task, other, epic } = seed(here);
    ageLinks(here.db);
    const mine = there.services.projects.create({ title: "Mine" });
    const args = { tasks: [String(other.number)], to: "Personal" };

    const unplaced = await own("boards move preview", args);
    expect(unplaced.text).toMatch(/It can't move now:\nPersonal has no project that is the same.*\n(.*\n)* {2}Mine/);
    expect((await own("boards move", args)).error).toMatch(/Name one there with --into, for the tasks of App/);
    expect((await own("boards move", { tasks: [String(epic.number)], to: "Personal", into: "Mine" })).error).toMatch(
      /An epic moves only with its whole project/,
    );

    const asked = await agent("boards move", { ...args, into: "Mine" });
    expect(asked.run!.question!.title).toBe(`Move #${other.number} Second to “Personal”?`);
    expect(facts(asked).join("\n")).toMatch(/Project there: 1 of App goes into Mine there\.\nChanges: 1 link/);
    const moved = await answer(asked);
    expect(moved).toMatchObject({ state: "done", text: expect.stringMatching(/^#\d+ is .*“Personal” now/) });
    expect(there.services.tasks.summary(other.id).projectId).toBe(mine.id);
    expect(here.services.tasks.summary(task.id).title).toBe("Build it");
  });

  it("lists every task that goes in the question, however many", async () => {
    const { agent, here, there } = await boards();
    const project = here.services.projects.create({ title: "App" });
    there.services.projects.create({ title: "Mine" });
    const all = Array.from({ length: 60 }, (_, i) =>
      here.services.tasks.create({ projectId: project.id, title: `Task ${i}` }),
    );
    const args = { tasks: all.map((t) => String(t.number)), to: "Personal", into: "Mine" };
    const { question } = (await agent("boards move", args)).run!;
    expect(question!.facts.find((f) => f.label === "Tasks")!.value).toMatch(/ and 52 more$/);
    const list = question!.texts!.find((t) => t.label === "Tasks")!;
    expect(list.before).toBeNull();
    expect(list.after.split("\n")).toEqual(all.map((t) => `#${t.number} ${t.title}`));
  });

  it("refuses a move that doesn't say what goes, or where", async () => {
    const { own, here, server } = await boards();
    seed(here);
    const says = async (args: Record<string, unknown>) => (await own("boards move", args)).error;
    expect(await says({ projectId: "App", tasks: ["1"], to: "Personal" })).toMatch(/Say what moves/);
    expect(await says({ projectId: "App" })).toMatch(/Say where it goes/);
    expect(await says({ tasks: ["1"], newBoard: "Side" })).toMatch(/Tasks go into a project a board has/);
    expect(await says({ projectId: "App", to: "Nowhere" })).toMatch(/Nowhere/);
    const [home] = server.host.list();
    expect(await says({ projectId: "App", to: home!.name })).toMatch(/on this board already/);
  });
});
