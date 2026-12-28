// The setup guide's end: the first thing to do, and what was skipped.
import { PROVIDERS } from "@repo/contracts";
import { ArrowRightIcon } from "lucide-react";
import { useBoardAutomations } from "~/components/sail/AutomationRows";
import { AGENT_APPS } from "~/components/settings/agents/connectAgents.logic";
import { useStandings } from "~/components/settings/agents/useStandings";
import { CommandSnippet, SettingsRow, StatusDot } from "~/components/settings/shell/settingsLayout";
import { CardGroup } from "~/components/shared/CardGroup";
import { Button } from "~/components/ui/button";
import { useSetSailPaused } from "~/state/mutations";
import { useBoard, useLetInLocally, useMachineFsBrowse, useSailOverview, useSailStatus } from "~/state/queries";
import { agentsTrust, endWords, folderToAsk } from "./end.logic";
import { ScreenTitle } from "./Frame";
import { useGuide } from "./guide";
import { allDone, notSetUp, SETUP_ITEMS } from "./setup.logic";

export function End() {
  const { path, status, steps, openStep, leave } = useGuide();
  const board = useBoard().data;
  const overview = useSailOverview().data;
  const paused = useSailStatus()?.paused ?? false;
  const setPaused = useSetSailPaused();
  const { items } = useBoardAutomations();
  const standings = useStandings();
  const local = useLetInLocally() === true;
  const on = AGENT_APPS.map((id) => ({
    id,
    machines: standings.of(id).flatMap((s) => (s.access?.state === "connected" ? [s.machine.id] : [])),
  }));
  const agent = on.find((a) => a.machines.length > 0)?.id;
  const skipped = status ? notSetUp(steps, status) : [];
  const projects = board?.projects.filter((p) => p.id !== board.generalProjectId) ?? [];
  // Only Sail's end speaks of it.
  const asked = path === "sail" ? folderToAsk(projects)?.onMachine : null;
  const folder = useMachineFsBrowse(asked?.machineId ?? null, asked?.folder ?? "", Boolean(asked)).data;
  const words = endWords({
    path,
    ready: allDone(steps, status),
    agents: status?.agents ?? "unknown",
    github: status?.github ?? "unknown",
    agent: agent ? PROVIDERS[agent].label : null,
    trust: agentsTrust(
      standings.machines.map((m) => ({ trust: m.trust, connected: on.some((a) => a.machines.includes(m.id)) })),
      status?.agents ?? "unknown",
      local,
    ),
    projects,
    folderInGit: folder?.git ?? null,
    on: items.flatMap(({ automation, entry }) => (entry.mode === "on" ? [automation.key] : [])),
    atOnce: overview?.engine.maxConcurrent ?? 1,
    paused,
  });
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-3 pb-6 sm:px-8 sm:pt-4">
        <ScreenTitle>{words.title}</ScreenTitle>
        <p className="mt-1.5 max-w-xl text-sm leading-relaxed text-muted-foreground">{words.line}</p>
        <div className="mt-4 space-y-5">
          <CommandSnippet command={words.prompt} wrap />
          <ul className="space-y-2 text-sm text-muted-foreground">
            {words.next.map((line) => (
              <li key={line} className="flex gap-2.5">
                <ArrowRightIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground/60" />
                <span>{line}</span>
              </li>
            ))}
          </ul>
          {words.paused ? (
            <Button size="sm" variant="outline" busy={setPaused.isPending} onClick={() => setPaused.mutate(false)}>
              Resume Sail
            </Button>
          ) : null}
          {skipped.length > 0 ? (
            <section className="space-y-2">
              <h3 className="text-xs font-medium text-foreground/80">Not set up yet</h3>
              <CardGroup>
                {skipped.map((step) => (
                  <SettingsRow
                    key={step}
                    title={
                      <span className="flex items-center gap-2">
                        <StatusDot tone="warning" label="Not set up yet" />
                        {SETUP_ITEMS[step].name}
                      </span>
                    }
                    description={SETUP_ITEMS[step].without(path)}
                    beside
                    control={
                      <Button size="sm" variant="outline" onClick={() => openStep(step, "end")}>
                        Set up
                      </Button>
                    }
                  />
                ))}
              </CardGroup>
              <p className="text-xs text-muted-foreground">
                {skipped.length === 1
                  ? "It is marked in Settings until you do it."
                  : "These are marked in Settings until you do them."}
              </p>
            </section>
          ) : null}
        </div>
      </div>
      <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border/60 px-5 py-3.5 sm:px-8">
        <span className="min-w-0 text-xs text-muted-foreground">
          {skipped.length === 0 ? "This guide is in Settings if you need it again." : ""}
        </span>
        <Button onClick={leave}>Go to the board</Button>
      </footer>
    </>
  );
}
