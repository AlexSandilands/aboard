import type { CommandRun, CommandText } from "@repo/contracts";
import { Fragment, useState } from "react";
import { Diff } from "~/components/settings/SuggestionsSection";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { useNow } from "~/hooks/useNow";
import { cn } from "~/lib/utils";
import { useAnswerCommand } from "~/state/commandAsks";
import { useOffline } from "~/state/connection";
import { useCommandAsks } from "~/state/queries";
import { useDialogs } from "~/state/ui";
import { askFacts, askNote, isWeighty } from "./commandAskDialog.logic";
import { askTitle } from "./commandAsks.logic";

/**
 * A command that waits for the owner's yes (useDialogs().openCommandAsk, ADR 0061): what it will do, what it is about,
 * who asks and what they typed, and the answer.
 */
export function CommandAskDialog() {
  const id = useDialogs((s) => s.commandAsk);
  const close = useDialogs((s) => s.closeCommandAsk);
  const waiting = useCommandAsks().find((ask) => ask.id === id);
  const answer = useAnswerCommand();
  const offline = useOffline();
  const now = useNow(10_000, id !== null);
  // Kept while its answer is on the way, once it is gone, and while the window animates out.
  const [shown, setShown] = useState<CommandRun | null>(null);
  if (waiting && waiting !== shown) setShown(waiting);

  const answering = answer.isPending ? answer.variables.yes : null;
  const ask = id === null || shown?.id === id ? shown : null;
  const gone = id !== null && !waiting && answering === null;
  const say = (yes: boolean) => ask && answer.mutate({ ask, yes }, { onSuccess: close });
  const held = offline || answering !== null;
  const texts = (!gone && ask?.question?.texts) || [];

  return (
    <Dialog open={id !== null} onOpenChange={(next) => !next && answering === null && close()}>
      <DialogPopup className={cn("max-w-lg", texts.length > 0 && "sm:max-w-3xl")}>
        <DialogHeader>
          <DialogTitle>{ask ? askTitle(ask) : "This request is gone"}</DialogTitle>
          <DialogDescription>
            {gone || !ask ? "It was answered, taken back or ran out. There is nothing left to do." : ask.question?.body}
          </DialogDescription>
        </DialogHeader>
        {ask && !gone ? (
          <DialogPanel className="space-y-3">
            <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-xl border border-border/60 bg-card-faint-40 px-3 py-2.5 text-sm">
              {askFacts(ask, now).map(({ label, value, code }, i) => (
                // oxlint-disable-next-line react/no-array-index-key -- two boards may have one name, and the facts keep their order
                <Fragment key={i}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="wrap-anywhere">
                    {code ? <code className="font-mono text-xs leading-5">{value}</code> : value}
                  </dd>
                </Fragment>
              ))}
            </dl>
            {texts.map((text) => (
              <AskText key={text.label} text={text} />
            ))}
            <p className="text-xs text-muted-foreground">{askNote(ask)}</p>
          </DialogPanel>
        ) : null}
        <DialogFooter>
          {ask && !gone ? (
            <>
              <Button variant="ghost" busy={answering === false} disabled={held} onClick={() => say(false)}>
                No
              </Button>
              <Button
                variant={isWeighty(ask) ? "destructive" : "default"}
                busy={answering === true}
                disabled={held}
                onClick={() => say(true)}
              >
                {ask.question?.yes ?? "Yes"}
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={close}>
              Close
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** A text the yes is for, in full: what changes in it, or all of a new one. */
function AskText({ text: { label, before, after } }: { text: CommandText }) {
  return (
    <section className="space-y-1.5">
      <h3 className="text-sm font-medium">{before === null ? label : `What changes in ${label}`}</h3>
      {before === null ? (
        <pre className="max-h-[32rem] overflow-auto rounded-lg border border-border/60 bg-muted/30 px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">
          {after}
        </pre>
      ) : (
        <Diff before={before} after={after} />
      )}
    </section>
  );
}
