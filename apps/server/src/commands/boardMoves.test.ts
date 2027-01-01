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

describe("moving to another board from a terminal", TIMEOUT, () => {
  it("moves a project for the owner at once, and for an agent only after a yes to what it was shown", async () => {
    const { own, agent, onMachine, answer, server, here, there } = await boards();
    const { project } = seed(here);
    const args = { projectId: "App", to: "Personal" };
    for (const [asks, yes, ends] of [
      [agent, false, "refused"],
      [onMachine, true, "done"],
    ] as const) {
      const shown = await asks("boards move preview", args);
      expect(shown).toMatchObject({ state: "read", run: null });
      expect(shown.text).toMatch(/^Moves 2 tasks and 1 epic from .* to Personal\./);
      const asked = await asks("boards move", args);
      expect(asked.run).toMatchObject({
        state: "waiting",
        question: { title: "Move the project “App” to “Personal”?" },
      });
      expect(facts(asked)).toEqual(expect.arrayContaining(["To: Personal", "Moves: 2 tasks and 1 epic"]));
      expect(here.services.projects.get(project.id).title).toBe("App");
      expect((await answer(asked, yes)).state).toBe(ends);
    }
    expect(there.services.projects.get(project.id).title).toBe("App");
    expect(here.services.projects.list().map((p) => p.title)).not.toContain("App");

    const solo = here.services.projects.create({ title: "Solo" });
    here.services.tasks.create({ projectId: solo.id, title: "Alone" });
    const moved = await own("boards move", { projectId: "Solo", newBoard: "Side" });
    expect(moved).toMatchObject({ state: "done", error: null });
    expect(moved.text).toMatch(/^Moved 1 task to “Side”/);
    const side = (await server.list()).find((b) => b.name === "Side")!;
    expect(ctxOf(server, side.id).services.projects.get(solo.id).title).toBe("Solo");
  });

  it("moves the tasks named, all of them in the question, and guesses neither what goes nor where", async () => {
    const { own, agent, answer, server, here, there } = await boards();
    const { task, other, epic } = seed(here);
    ageLinks(here.db);
    const project = here.services.projects.create({ title: "Shop" });
    const mine = there.services.projects.create({ title: "Mine" });
    const all = Array.from({ length: 60 }, (_, i) =>
      here.services.tasks.create({ projectId: project.id, title: `Task ${i}` }),
    );
    const tasks = [other, ...all].map((t) => String(t.number));
    const to = "Personal";

    const says = async (args: Record<string, unknown>) => (await own("boards move", args)).error;
    expect(await says({ projectId: "App", tasks: ["1"], to })).toMatch(/Say what moves/);
    expect(await says({ projectId: "App" })).toMatch(/Say where it goes/);
    expect(await says({ tasks: ["1"], newBoard: "Side" })).toMatch(/Tasks go into a project a board has/);
    expect(await says({ projectId: "App", to: "Nowhere" })).toMatch(/Nowhere/);
    expect(await says({ projectId: "App", to: server.host.list()[0]!.name })).toMatch(/on this board already/);
    expect(await says({ tasks, to })).toMatch(/Name one there with --into, for the tasks of App/);
    expect(await says({ tasks: [String(epic.number)], to, into: "Mine" })).toMatch(
      /An epic moves only with its whole project/,
    );
    expect(there.services.tasks.summaries({})).toEqual([]);

    const asked = await agent("boards move", { tasks, to, into: "Mine" });
    expect(facts(asked).join("\n")).toMatch(/Project there: .*Mine there/);
    // The fact is cut short, so the whole list goes beside it: the yes is for each of them.
    const list = asked.run!.question!.texts!.find((t) => t.label === "Tasks")!;
    expect(list.after.split("\n")).toEqual([other, ...all].map((t) => `#${t.number} ${t.title}`));
    expect(there.services.tasks.summaries({})).toEqual([]);

    expect(await answer(asked)).toMatchObject({ state: "done", error: null });
    const moved = there.services.tasks.summaries({});
    expect(moved.map((t) => t.id).toSorted()).toEqual([other, ...all].map((t) => t.id).toSorted());
    expect(new Set(moved.map((t) => t.projectId))).toEqual(new Set([mine.id]));
    expect(here.services.tasks.summary(task.id).title).toBe("Build it");
  });
});
