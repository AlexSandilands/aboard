// How much Sail does, for the setup guide: the two sets, how many agents at once, and the list behind a set.
import { AUTOMATION_SET_IDS, AUTOMATION_SETS, type AutomationSetId } from "@repo/contracts";
import { ChevronRightIcon } from "lucide-react";
import type { ListedAutomation } from "~/components/sail/AutomationsSplit";
import { AgentsAtOnce } from "~/components/sail/SailSettingsSection";
import { SettingsGroup } from "~/components/settings/shell/settingsLayout";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { cn } from "~/lib/utils";
import { useSailOverview } from "~/state/queries";
import { alsoOn } from "./sailSet.logic";

const SETS = [...AUTOMATION_SET_IDS].reverse();

export function SailSet({
  set,
  onSet,
  items,
}: {
  set: AutomationSetId;
  onSet: (next: AutomationSetId) => void;
  items: readonly ListedAutomation[];
}) {
  const engine = useSailOverview().data?.engine;
  const listed = AUTOMATION_SETS[set].items;
  const left = alsoOn(set, items);
  const titleOf = (key: string) => items.find((i) => i.automation.key === key)?.automation.title ?? key;
  return (
    <>
      <fieldset className="grid gap-2 sm:grid-cols-2">
        <legend className="sr-only">How much Sail does</legend>
        {SETS.map((id) => (
          <label
            key={id}
            className={cn(
              "grid cursor-pointer grid-cols-[auto_1fr] content-start gap-x-3 gap-y-1 rounded-lg border p-3 transition-colors has-focus-visible:ring-2 has-focus-visible:ring-ring",
              set === id ? "border-primary bg-primary/5" : "border-border/60 hover:border-border hover:bg-accent/30",
            )}
          >
            <input
              type="radio"
              name="sail-set"
              className="mt-0.5 size-4 shrink-0 accent-primary outline-none"
              checked={set === id}
              onChange={() => onSet(id)}
            />
            <span className="text-sm font-medium text-foreground">{AUTOMATION_SETS[id].label}</span>
            <span className="col-start-2 text-xs leading-snug text-muted-foreground">{AUTOMATION_SETS[id].blurb}</span>
          </label>
        ))}
      </fieldset>
      {left.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          Already on, and left on: {left.map((i) => i.automation.title).join(", ")}. Switch them off in Settings, under
          Automations.
        </p>
      ) : null}
      <SettingsGroup>
        {engine ? <AgentsAtOnce engine={engine} brief /> : null}
        <Collapsible>
          <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-2 px-3 text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4">
            <ChevronRightIcon
              aria-hidden
              className="size-3.5 transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none"
            />
            The {listed.length} automations this switches on
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ul className="space-y-2 px-3 pb-3 ps-8.5 sm:ps-9.5">
              {listed.map(({ automation, detail }) => (
                <li key={automation} className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground/90">{titleOf(automation)}.</span> {detail}
                </li>
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      </SettingsGroup>
    </>
  );
}
