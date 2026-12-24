import { awaitsFirstYes, type CustomAutomation } from "@repo/contracts";
import { useNavigate } from "@tanstack/react-router";
import { BotIcon } from "lucide-react";
import { FROM_SETTINGS_LIST } from "~/components/settings/shell/settingsNavigation";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { approvalLine } from "./automationRequest.logic";

/** On an automation's detail: what an agent asks for on it, or the last yes the owner gave, with how and when. */
export function RequestNotice({ custom }: { custom: CustomAutomation }) {
  const navigate = useNavigate();
  const { proposal, approval } = custom;
  if (proposal) {
    const first = awaitsFirstYes(custom);
    return (
      <Alert variant="info">
        <BotIcon />
        <AlertTitle>{first ? "An agent wrote this automation" : "An agent asks to change this automation"}</AlertTitle>
        <AlertDescription>
          {proposal.by.name ?? "An agent"}, {formatRelativeTimeLabel(proposal.at)}.{" "}
          {first ? "It is off and runs nothing until you say yes to it." : "It goes on as it is until you say yes."}
        </AlertDescription>
        <AlertAction>
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              void navigate({
                to: "/settings/automations/custom/$customId/review",
                params: { customId: custom.id },
                state: FROM_SETTINGS_LIST,
              })
            }
          >
            Review
          </Button>
        </AlertAction>
      </Alert>
    );
  }
  if (!approval) return null;
  return (
    <p className="text-xs text-muted-foreground">
      {approvalLine(approval)}, {formatRelativeTimeLabel(approval.at)}.
    </p>
  );
}
