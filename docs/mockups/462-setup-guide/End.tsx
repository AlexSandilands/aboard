// The end: the first thing to do, and what was skipped.
import { ArrowRightIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { CommandSnippet, SettingsGroup, SettingsRow, StatusDot } from "~/components/settings/shell/settingsLayout";
import { Button } from "~/components/ui/button";
import { repositoryOf } from "./boards";
import { missing, type Mock, openStep, setMock, stepsOf, useMock } from "./state";
import { AGENTS, STEPS } from "./steps";

/** What to paste first. Only Hands-off starts work, so only there is a flag any use. */
const starts = ({ autos }: Mock) => autos.includes("Start planned tasks");

/** A first project without git: Sail works in the folder itself, one task at a time, and there is no pull request. */
const plain = ({ projects: [first] }: Mock) => first !== undefined && !repositoryOf(first);

export const firstPrompt = (mock: Mock) =>
  mock.path !== "sail"
    ? "Add what we're working on to the board, with a plan, and keep it up to date as you go."
    : starts(mock)
      ? "Plan a task on the board with me: … Once I'm happy with the plan, flag it for Sail."
      : `Plan a task on the board with me, then build it${plain(mock) ? "" : " and open a pull request"}: …`;

export function End() {
  const mock = useMock();
  const { path, marks, connected: agents, atOnce, projects, paused, boards, autos } = mock;
  const project = projects[0];
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  const skipped = stepsOf(mock).filter((id) => marks[id] !== "done");
  const connected = marks.agents === "done";
  const agent = AGENTS.find(({ id }) => agents[id])?.name ?? "your agent";
  const close = () => setMock({ guide: null, settings: null, back: [] });
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-6 pb-6 sm:px-8 sm:pt-7">
        <h2
          ref={heading}
          tabIndex={-1}
          className="text-xl font-semibold text-foreground outline-none"
        >
          {skipped.length === 0 ? "You're ready" : connected ? "That's enough to start" : "Connect an agent first"}
        </h2>
        <p className="mt-1.5 max-w-xl text-sm leading-relaxed text-muted-foreground">
          {!connected
            ? `${boards.length > 0 ? "None can see the board yet." : "The board stays empty until one can see it."} Once it can, paste this to it:`
            : path === "sail"
            ? `Now start your first task. Paste this to ${agent}${project ? ` in ${project}` : ""}:`
            : `Now give the board its first task. Paste this to ${agent} in ${project ?? "any project"}:`}
        </p>
        <div className="mt-4 space-y-5">
          <CommandSnippet command={firstPrompt(mock)} wrap />
          <ul className="space-y-2 text-sm text-muted-foreground">
            {path === "sail" ? (
              <>
                <Next>The task appears on the board, with its plan.</Next>
                <Next>
                  {paused && autos.length > 0 ? (
                    <>
                      Sail is paused while you look over the boards that came back.{" "}
                      <button
                        type="button"
                        className="cursor-pointer rounded-sm text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => setMock({ paused: false })}
                      >
                        Resume it
                      </button>
                      {!project
                        ? " once you've added a project."
                        : starts(mock)
                          ? plain(mock)
                            ? `, and it does one task at a time in ${project}.`
                            : `, and up to ${atOnce} ${atOnce === 1 ? "agent works" : "agents work"} at once.`
                          : "."}
                    </>
                  ) : starts(mock) ? (
                    project ? (
                      plain(mock)
                        ? `Sail starts it within a minute. It does one task at a time in ${project}, as that has no git repository.`
                        : `Sail starts it within a minute. It has up to ${atOnce} ${atOnce === 1 ? "agent" : "agents"} going at once.`
                    ) : (
                      "Sail starts it once you've added its project."
                    )
                  ) : autos.includes("Review PRs") && !plain(mock) ? (
                    `Your agent does the work, and Sail reviews its pull request${autos.includes("Fix PRs") ? " and fixes what it finds" : ""}.`
                  ) : (
                    "Your agent does the work itself, until Sail may start tasks."
                  )}
                </Next>
              </>
            ) : (
              <>
                <Next>The task appears on the board by itself, in {project ? `${project}'s lane` : "a lane for that project"}.</Next>
                <Next>Its steps tick off as the agent works.</Next>
              </>
            )}
          </ul>
          {skipped.length > 0 ? (
            <section className="space-y-2">
              <h3 className="text-xs font-medium text-foreground/80">Not set up yet</h3>
              <SettingsGroup>
                {skipped.map((id) => (
                  <SettingsRow
                    key={id}
                    title={
                      <span className="flex items-center gap-2">
                        <StatusDot tone="warning" label="Not set up yet" />
                        {STEPS[id].name}
                      </span>
                    }
                    description={STEPS[id].without(mock)}
                    control={
                      <Button size="sm" variant="outline" onClick={() => openStep(id, "end")}>
                        Set up
                      </Button>
                    }
                  />
                ))}
              </SettingsGroup>
              <p className="text-xs text-muted-foreground">{skipped.length === 1 ? "It is marked in Settings until you do it." : "These are marked in Settings until you do them."}</p>
            </section>
          ) : null}
        </div>
      </div>
      <footer
        className="flex shrink-0 items-center justify-between gap-3 border-t border-border/60 px-5 py-3.5 sm:px-8"
      >
        <span className="min-w-0 text-xs text-muted-foreground">
          {missing(mock).length === 0 ? "This guide is in Settings if you need it again." : ""}
        </span>
        <Button onClick={close}>Go to the board</Button>
      </footer>
    </>
  );
}

const Next = ({ children }: { children: ReactNode }) => (
  <li className="flex gap-2.5">
    <ArrowRightIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground/60" />
    <span>{children}</span>
  </li>
);
