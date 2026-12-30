import { requestText, type SignOffAsk } from "@repo/contracts";

import { WarningLine } from "~/components/shared/OneRow";
import { Button } from "~/components/ui/button";
import { useReadOnly } from "~/state/connection";
import { useSignOff } from "~/state/mutations";

/**
 * What PR reviewers ask the user to settle on one pull request before Sail merges it, and the button that settles it.
 * `named` says which pull request, where the line isn't in its own row.
 */
export function SignOffLine({ taskId, ask, named = false }: { taskId: string; ask: SignOffAsk; named?: boolean }) {
  const { linkId, pr, requests } = ask;
  const { mutate: signOff, isPending } = useSignOff(taskId);
  const readOnly = useReadOnly();
  return (
    <WarningLine>
      <span className="font-medium text-foreground/85">Waiting for your sign-off{named && pr ? ` on ${pr}` : ""}:</span>{" "}
      {requests.map(requestText).join("; ")}.
      <span className="my-1.5 block">
        <Button
          size="xs"
          variant="outline"
          disabled={readOnly || isPending}
          title="Settles what the reviewers asked. Anything they ask later waits for you again."
          aria-label={named && pr ? `Sign off on ${pr}` : undefined}
          onClick={() => signOff(requests.map((request) => ({ linkId, request })))}
        >
          Sign off
        </Button>
      </span>
    </WarningLine>
  );
}
