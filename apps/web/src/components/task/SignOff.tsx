import { requestText } from "@repo/contracts";

import { WarningLine } from "~/components/shared/OneRow";
import { Button } from "~/components/ui/button";
import { useReadOnly } from "~/state/connection";
import { useSignOff } from "~/state/mutations";

/** What PR reviewers ask the user to settle before Sail merges the task, and the button that settles it. */
export function SignOffLine({ taskId, requests }: { taskId: string; requests: string[] }) {
  const { mutate: signOff, isPending } = useSignOff(taskId);
  const readOnly = useReadOnly();
  return (
    <WarningLine>
      <span className="font-medium text-foreground/85">Waiting for your sign-off:</span>{" "}
      {requests.map(requestText).join("; ")}.
      <span className="my-1.5 block">
        <Button
          size="xs"
          variant="outline"
          disabled={readOnly || isPending}
          title="Settles what the reviewers asked. Anything they ask later waits for you again."
          onClick={() => signOff(requests)}
        >
          Sign off
        </Button>
      </span>
    </WarningLine>
  );
}
