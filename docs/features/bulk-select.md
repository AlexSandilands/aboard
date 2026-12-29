# Selecting several tasks

Board task: #582.

Several tasks can be picked on the board or in the list and then moved, labelled or archived together. The code calls it the
_pick_. It starts the same way in both views, and a bar over the bottom of the view says how many are picked and what to do
with them. The pick also decides what the [card menu](board-layout.md#the-card-menu) of a picked card is about and which tasks
[Plan tasks…](agent-handoff.md#plan-tasks-several-tasks-at-once) has ticked.

## How it works

### Picking

| What                             | Does                                                                       |
| -------------------------------- | -------------------------------------------------------------------------- |
| Ctrl/⌘+click                     | Adds or removes one                                                        |
| Shift+click                      | Picks everything from the last one picked to this one, instead of what was |
| Ctrl/⌘+Shift+click               | Adds that range to the pick                                                |
| A row's tick box                 | Adds or removes it, or with Shift adds the range                           |
| A section's tick box             | Adds or removes all of the section, also while it is folded                |
| Shift+↑ / ↓ on a row's title     | Moves on and takes the pick along                                          |
| Space on a row's title           | Adds or removes it                                                         |
| Ctrl/⌘+Enter on a card or title  | Adds or removes it                                                         |
| Long press in the phone's list   | Starts picking; then a tap adds or removes. A mouse opens the task there too, unless it clicks the tick |
| **Select** in a card's menu, on touch | The same, where a long press opens that menu                          |
| A plain click, Esc or **Clear**  | Drops the pick                                                             |

The range (`pickRange` in `boardSelection.logic.ts`) goes by the order on screen. It counts from the anchor: the last one picked by itself, which
stays while ranges grow, shrink and turn around it. When that one is taken out, it is the last one still picked. With nothing picked, a Shift+click counts from the open task. When the
anchor isn't among the ones shown, just the one clicked is picked.

In the list the range runs across the sections that aren't folded; on a phone it stays on the page. On the board it stays in
one column of one lane and one project (the priority lane mixes them), epic bands included. `shownAround` reads that order from the page when it is needed, by
`data-pickable`, `data-board-cell` (its status), `data-project-id` and the lane's id, so no row has to know its neighbours. An epic can't be
picked, nor can the tasks listed in a finished epic's card.

A press with Ctrl/⌘ or Shift starts no drag, and Shift selects no text. Holding Shift over a card also draws its whole
[chain of dependencies](relations.md); the two don't get in each other's way.

Esc drops the pick and leaves the open task alone; a second Esc closes that. In the task window it closes the window first, and in a
menu, a dialog, the command palette or a field it only does what it does there.

### What it looks like

Picked rows have one flat tint and no outline, so a run of them reads as one block (`PickBox.tsx` has the colours). A
picked card has the same tint, a thin border and a tick in its corner.

In the list a row's tick box takes the place of its status mark under the pointer, and in every row while something is picked. A section's
box, and the room its title makes for it, are there only while something is picked. On a phone a round tick takes the place of **⋯**
meanwhile.

`PickArea` puts `data-picking` on the element around the view, and rows and sections style themselves by it
(`group-data-picking/area:`). Each row reads only whether it is picked itself. So starting a pick, or growing it, redraws the
rows it changes and no others.

### The bar

`PickBar` floats over the bottom, and the view gets room to scroll its last row out from under it. It has **Move to**, **Labels**, **Priority**,
**Archive** and **More**, which is the whole bulk menu of the card menu (`BulkMenuItems`). All of them run the same bulk actions
(`useBulkActions`), so each applies to the picked tasks it fits and ends in one message. Where the bar has little room its words go
and the icons stay; on the narrowest phones Priority and Archive are only under More, and in a list the open task leaves a strip of, so are Labels and
Move to. It works from one picked task up, while the card menu turns into the bulk menu from two.

It counts the picked tasks that still exist, also ones a filter or a fold hides. Archived tasks leave the pick at once, so another can be
made while they save, and any the server refuses come back to it, with the
anchor unless another pick was made. The last of them going any other way drops the pick. While the board is read-only only **Clear** works.

## Decisions

- **A flat tint over a ring per row.** Rings on rows that touch made a stack of boxes. Three looks were tried in a mockup; the
  others were a rounded block and a tick column of its own.
- **The tick box in the status mark's place.** It costs no width. The price is that with a mouse the mark no longer opens the move
  menu: that is a right-click, or a tick and the bar. By keyboard and touch the mark still does.
- **Section boxes only while picking.** They would be one more thing to look at all the time.
- **A long press picks in the phone's list.** Phones couldn't pick at all before. The menu it used to open is under **⋯**, after the
  statuses. The board's cards have no ⋯, so there a long press still opens the menu, which has **Select**.

## Code map

All under `apps/web/src/`.

| File                                                 | What it does                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------- |
| `components/board/boardSelection.logic.ts`           | What a click does, ranges, a section's share (tested)                 |
| `state/ui.ts` (`useBoardPick`)                       | The pick and its anchor, not stored                                   |
| `components/board/pickPress.ts`                      | A click that picks, and the order on screen                           |
| `components/board/PickArea.tsx`, `usePickedTasks.ts` | The bar, and the tasks it is about                                    |
| `components/board/PickBox.tsx`                       | The tick box and the picked colours                                   |
| `components/board/useLongPress.ts`, `longPress.logic.ts` (tested) | A long press that doesn't open the menu                               |
| `components/board/BulkMenuItems.tsx`, `bulkActions.ts`, `bulkMenu.logic.ts` | The bulk actions, shared with the card menu    |
| `components/list/useTaskPress.ts`, `TaskRow.tsx`, `TaskTable.tsx` | Clicks and keys of a row, the rows' and sections' boxes  |
