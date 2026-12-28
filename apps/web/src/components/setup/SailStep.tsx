// The setup guide's Sail step: how much it does, how many agents at once, and what it still waits for.
import type { AutomationSetId } from "@repo/contracts";
import { TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useBoardAutomations } from "~/components/sail/AutomationRows";
import { pickedKeys } from "~/components/sail/turnOn.logic";
import { useTurnOn } from "~/components/sail/useTurnOn";
import { SettingsNote } from "~/components/settings/shell/settingsLayout";
import { CardGroup } from "~/components/shared/CardGroup";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Frame } from "./Frame";
import { useGuide } from "./guide";
import { SailSet } from "./SailSet";
import { anyOn, firstSet } from "./sailSet.logic";
import type { GuideStep } from "./setup.logic";

export function SailStep() {
  const { goOn } = useGuide();
  const { message, items } = useBoardAutomations();
  const turnOn = useTurnOn();
  const [picked, setPicked] = useState<AutomationSetId | null>(null);
  const set = picked ?? firstSet(items);
  const keys = pickedKeys(set, items);
  const chosen = items.flatMap(({ automation }) => (keys.includes(automation.key) ? [automation] : []));
  return (
    <Frame
      id="sail"
      title="How much may Sail do?"
      line="It never merges into your main branch unless you switch that on yourself."
      done={message === null && keys.length === 0}
      primary={{
        label: anyOn(items) ? "Save" : "Turn on Sail",
        busy: turnOn.applying !== null,
        disabled: message !== null || !turnOn.ready,
        onClick: () => turnOn.apply(chosen, "on", () => void goOn("sail")),
      }}
    >
      <SailWaitsFor />
      {message === null ? (
        <SailSet set={set} onSet={setPicked} items={items} />
      ) : (
        <CardGroup>
          <SettingsNote>{message}</SettingsNote>
        </CardGroup>
      )}
    </Frame>
  );
}

/** Sail can be switched on early, but says what it waits for. */
function SailWaitsFor() {
  const { status } = useGuide();
  const agent = status?.agents === "missing";
  const project = status?.projects === "missing";
  const github = status?.github === "missing";
  if (!agent && !project && !github) return null;
  return (
    <Alert variant="warning">
      <TriangleAlertIcon />
      <AlertDescription>
        <p>
          {agent || project ? (
            <>
              Sail starts nothing until it has {agent ? <ToStep step="agents">an agent</ToStep> : null}
              {agent && project ? " and " : null}
              {project ? <ToStep step="projects">a project</ToStep> : null}.{" "}
            </>
          ) : null}
          {github ? (
            <>
              {agent || project ? "It" : "Sail"} can&apos;t open pull requests until you{" "}
              <ToStep step="github">connect GitHub</ToStep>.
            </>
          ) : null}
        </p>
      </AlertDescription>
    </Alert>
  );
}

function ToStep({ step, children }: { step: GuideStep; children: ReactNode }) {
  const { openStep } = useGuide();
  return (
    <button
      type="button"
      className="cursor-pointer rounded-sm text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => openStep(step, "sail")}
    >
      {children}
    </button>
  );
}
