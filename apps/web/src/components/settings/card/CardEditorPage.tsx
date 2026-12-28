import { ChevronLeftIcon, Undo2Icon } from "lucide-react";
import { useRef, useState } from "react";
import { DEFAULT_CARD_LAYOUT, sameCardLayout } from "~/components/board/cardLayout.logic";
import { SettingsScroller, SettingsTopBar } from "~/components/settings/shell/SettingsShell";
import { useLeaveEditor } from "~/components/settings/shell/settingsNavigation";
import { CardGroup, CardHeading } from "~/components/shared/CardGroup";
import { Button } from "~/components/ui/button";
import { useCardLayout } from "~/state/ui";
import { CardEditor } from "./CardEditor";
import { EXAMPLE_BOARD, ExampleCard } from "./exampleCard";

/** Route component for `/settings/appearance/card`: the task card's editor, opened from its row on Appearance. */
export function CardEditorPage() {
  const layout = useCardLayout((s) => s.layout);
  const save = useCardLayout((s) => s.setLayout);
  const leave = useLeaveEditor();
  const editorRef = useRef<HTMLDivElement>(null);
  const [wasReset, setWasReset] = useState(false);
  const reset = () => {
    save(DEFAULT_CARD_LAYOUT);
    setWasReset(true);
    // The button goes, and the focus with it.
    editorRef.current?.focus({ preventScroll: true });
  };
  return (
    <>
      <SettingsTopBar page="appearance" editor="Task card" />
      <SettingsScroller>
        <section className="space-y-2.5">
          <Button size="xs" variant="ghost-muted" className="ms-1 sm:ms-2" onClick={leave}>
            <ChevronLeftIcon />
            Back to Appearance
          </Button>
          <CardHeading
            title="Task card"
            headerAction={
              sameCardLayout(layout, DEFAULT_CARD_LAYOUT) ? null : (
                <Button size="xs" variant="ghost-muted" onClick={reset}>
                  <Undo2Icon />
                  Reset
                </Button>
              )
            }
          />
          <CardGroup className="p-3 sm:p-5">
            <div
              ref={editorRef}
              tabIndex={-1}
              role="group"
              aria-label="Example card"
              className="mx-auto max-w-xl outline-none"
            >
              <CardEditor
                layout={layout}
                setLayout={(changed) => {
                  save(changed);
                  setWasReset(false);
                }}
              />
            </div>
            <p className="sr-only" role="status">
              {wasReset ? "This is the standard card again" : ""}
            </p>
          </CardGroup>
        </section>
        <section className="space-y-2.5">
          <CardHeading title="On the board" />
          <div
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- it scrolls sideways on a phone
            tabIndex={0}
            role="region"
            aria-label="Example board"
            className="overflow-x-auto rounded-xl border border-border/60 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <div className="grid min-w-[46rem] grid-cols-3 gap-3 p-3">
              {EXAMPLE_BOARD.map(({ column, cards }) => (
                <div key={column} className="flex min-w-0 flex-col gap-2">
                  <h3 className="flex items-center gap-2 text-xs font-medium text-foreground/80">
                    {column}
                    <span className="text-muted-foreground tabular-nums">{cards.length}</span>
                  </h3>
                  {cards.map(({ note, task }) => (
                    <div key={task.number}>
                      <p className="px-1 pb-1 text-2xs text-muted-foreground">{note}</p>
                      <ExampleCard task={task} layout={layout} />
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
          <p className="px-3 text-xs text-muted-foreground sm:px-4">
            Changes are saved as you make them, on this device and for every board. When a line is full, the last parts
            that don&apos;t fit are left off. The one-line cards of the pinned priority lane and finished epics stay as
            they are.
          </p>
        </section>
      </SettingsScroller>
    </>
  );
}
