import type { TaskSummary } from "@repo/contracts";
import { HandIcon, ScanSearchIcon } from "lucide-react";
import { Fragment } from "react";

import { SailIcon } from "~/components/sail/SailIcon";
import { CHECK_WITH_ME, CheckChoiceText } from "~/components/task/CheckWithMe";
import {
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "~/components/ui/menu";
import { useBoardContext } from "./BoardContext";
import { useBulkActions } from "./bulkActions";
import { bulkChecks, bulkSail, bulkAutoReview } from "./bulkMenu.logic";

/**
 * "Turn Sail / auto-review on / off" and Check with me, for one card or several picked ones. A switch's item applies to
 * the cards it would change and is left out when that is none, so a card shows only the item that does something and a
 * mixed pick shows both. Epics, manual and archived cards never match (see `automationEligible`), so the items
 * disappear for them. Labels follow the panel's Sail section.
 */
export function AutomationMenuItems({ tasks }: { tasks: readonly TaskSummary[] }) {
  const actions = useBulkActions();
  const globalReview = useBoardContext().settings?.autoReview ?? false;
  const rows = [
    {
      name: "Sail",
      icon: <SailIcon />,
      on: bulkSail(tasks, true),
      off: bulkSail(tasks, false),
      set: actions.setSail,
    },
    {
      name: "auto-review",
      icon: <ScanSearchIcon />,
      on: bulkAutoReview(tasks, true, globalReview),
      off: bulkAutoReview(tasks, false, globalReview),
      set: actions.setAutoReview,
    },
  ];
  return (
    <>
      {rows.map((row) => (
        <Fragment key={row.name}>
          {row.on.length ? (
            <MenuItem onClick={() => void row.set(row.on, true)}>
              {row.icon}
              Turn {row.name} on
            </MenuItem>
          ) : null}
          {row.off.length ? (
            <MenuItem onClick={() => void row.set(row.off, false)}>
              {row.icon}
              Turn {row.name} off
            </MenuItem>
          ) : null}
        </Fragment>
      ))}
      <CheckWithMeMenu tasks={tasks} />
    </>
  );
}

/** The choices of Check with me, the one that every picked card is on ticked. */
function CheckWithMeMenu({ tasks }: { tasks: readonly TaskSummary[] }) {
  const { setCheck } = useBulkActions();
  const checks = bulkChecks(tasks);
  if (checks.length === 0) return null;
  return (
    <MenuSub>
      <MenuSubTrigger>
        <HandIcon />
        {CHECK_WITH_ME}
      </MenuSubTrigger>
      <MenuSubPopup>
        <MenuRadioGroup
          value={checks.find((check) => check.chosen)?.choice ?? null}
          onValueChange={(choice) => {
            const check = checks.find((c) => c.choice === choice);
            if (check?.change.length) void setCheck(check);
          }}
        >
          {checks.map(({ choice, change, refused, chosen }) => (
            <MenuRadioItem key={choice} value={choice} closeOnClick disabled={!chosen && change.length === 0}>
              <span className="flex items-center gap-3">
                <CheckChoiceText choice={choice} />
                {refused.length ? (
                  <span className="ms-auto shrink-0 text-xs text-muted-foreground">{refused.length} can&apos;t</span>
                ) : null}
                <MenuRadioItemIndicator className="ms-auto" />
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
}
