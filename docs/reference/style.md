# Style reference — porting T3 Code's look

T3 Code (`C:\Code\t3code`, MIT, © 2026 T3 Tools Inc.) is the visual source of truth. **Read the
source files listed here directly** rather than re-deriving styles; copy class strings verbatim.
Keep the MIT notice in `NOTICE`. Never modify the t3code repo.

Paths below: `W/` = `C:\Code\t3code\apps\web\src\`.

## Text earns its place

The name and the control do the explaining. Any text beside them has to add something they don't already say.

**Settings in a group match.** If the rows around a setting have a line under the name, it gets one too: a single short
line that helps. Something that stands alone and is obvious, or shows a preview, gets none.

A line earns its place when it says:

- what happens that you can't see or undo: "Deleting removes it and all its tasks for good"
- a limit or exception that changes the choice: "Agents you start yourself don't count"
- what is true right now: "Only this computer can open it so far"
- why you're stuck and what to do: "Connect GitHub first"

It doesn't when it:

- says the name again: Review skill, "What the reviewer follows"
- describes what is in view: "Choose an icon, emoji, monogram, or image"
- says what doesn't change, or where else something shows: "The board doesn't change"
- explains the other side of a switch when it's obvious: "Off, you merge it in the task"
- explains how it works inside: "laying the board out once instead of every frame"

Before adding a line:

1. Cover it. If nobody would miss it, leave it out. In a group of settings with lines, write a better one.
2. If the name is unclear without it, fix the name.
3. If only some people need it, put it behind the info button (`InfoHover`). Never say the same thing in both places.
4. If it stays, keep the one fact that earned it, in about 12 words.

This covers headings, dialogs, empty states and page intros too. Errors and warnings always say what went wrong and what
to do. Screen readers keep a label for every control.

## 1. Stack parity

- Tailwind **v4**, CSS-first (`@import "tailwindcss"`, `@tailwindcss/vite`), no config file, no animation plugin.
- `@base-ui/react` ^1.5 (not Radix, not cmdk), `class-variance-authority` 0.7, `tailwind-merge` ^3.6, `lucide-react` 0.564.
- `@dnd-kit/core` ^6.3, `@dnd-kit/sortable` ^10, `@dnd-kit/modifiers` ^9, `@dnd-kit/utilities` ^3.2.
- `react-markdown` ^10 + `remark-gfm`, React 19.2, zustand 5, `@tanstack/react-router`.
- `cn` = `twMerge(cx(...))` with `extendTailwindMerge({ extend: { theme: { text: ["2xs","3xs","4xs","5xs"] } } })` — `W/lib/utils.ts`.
- Fonts: system stacks only. Sans `-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`; mono `"SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace`.

## 2. Tokens — `W/index.css`

Copy these blocks (line numbers approximate):

| Block | Lines | Notes |
|---|---|---|
| `@custom-variant dark/light/any-hover` | top | `dark` = `.dark` class on `<html>` |
| `:root` layout vars (`--control-radius`, `--glass-*`, `--workspace-topbar-height: 52px`, scrollbar vars, sidebar insets, `--command-*-inset`) | 89–149 | |
| `@theme inline` color + radius mapping, `--text-2xs/3xs`, `--color-zinc-25`, inset shadows, `--ease-drawer` | 172–282 | Foregrounds and borders map to `--contrast-*` (the Contrast setting, [appearance.md](../features/appearance.md)) |
| `@utility` glass: `surface-glass`, `dropdown-glass`, `dialog-glass`, `dialog-backdrop` | ~395–436 | |
| `@layer base` | 638–708 | `* { border-border outline-ring/50 }`, body bg `--app-chrome-background` |
| `:root` color tokens + `@variant dark` | 1087–1196 | The default T3 Code look (it's the *unthemed* set) |
| `[data-app-sidebar]` scope overrides | 1201–1243 | Dark sidebar is pure `#000` with 8/11/7% row mixes |
| Grain: `--surface-grain` + `@utility surface-grain` | 1683–1700 | Baked into each surface, not an overlay. T3 Code's SVG noise, drawn once to PNG tiles ([appearance.md](../features/appearance.md#grain)) |
| Scrollbars | 1750–1766 | 6px, `rgb(255 255 255 / 8%)` thumb in dark |
| `.chat-markdown*` prose CSS | 1766–1900 | For description/plan-context/notes markdown |
| Keyframes `skeleton`, `status-pulse` (stepped), `.no-transitions` | search | No continuous smooth animations |
| `sidebar-stage-backdrop` utility + `--stage-night-*` vars | search | For `SidebarStageBackdrop.tsx` |

Resolved defaults (dark): background `#0a0a0a`, card/popover `#111111`, text `#f5f5f5`, muted text `#818181`,
border `rgb(255 255 255/6%)`, input `/8%`, primary `oklch(0.571 0.21 264)`,
radius `0.625rem`. Semantic: success = emerald-500, info = blue-500, warning = amber-500, error = red-500;
`-foreground` variants are -400. Light is ours: [below](#light-themes). Full table: `C:\Code\t3code\packages\shared\src\themePalettes.ts`
(`T3_CODE_LIGHT_THEME_COLORS` / `T3_CODE_DARK_THEME_COLORS`).

Radius scale: sm = r-4px, md = r-2px, lg = r, xl = r+4, 2xl = r+8, 3xl = r+12.

### Light themes

Ours, not T3's. Every light theme follows these rules (`theme/lightRules.ts`), so none is too white and all read well.
**Steps come from brightness, not shadows, and colour comes from the theme's hue.** From light to dark: card, page,
column, sidebar.

| What | OKLCH lightness / chroma, in the theme's hue |
|---|---|
| Card, menu, field | .992 / .003, always opaque |
| Page | .955 / .009 |
| Muted fill, raised fill and code | .942 / .011, .935 / .013 |
| Column (`bg-lane`) | .922 / .017 |
| Sidebar | .912 / .020; hover +.03, the selected row is a card |
| Line | .75 / .032 as `border`, drawn at 50 to 70%, which over a card is about .85 |
| Text | .24 / .035 |
| Selection | .915 / up to .045, in the accent's hue |

These are solved to a contrast on the darkest surface they can sit on: quiet text 5:1, muted icons 4.5:1, the edge of a
field and an off switch 3.1:1, focus 3.2:1, status text 4.8:1 (also on its own tint), status dots and icons 3.1:1. The
accent and action colours stay as given where they are dark enough.

**A new light theme** is a hue, an accent and an action colour passed to `lightThemeColors`, as in
`theme/aboardPalettes.ts`; add it to `builtInThemes.ts` and the tests cover it. Don't tune single colours by hand: if
one looks wrong, change the rule for all of them.

**In components:**

- Fade quiet text and cards with `text-faint-70`, `text-sidebar-faint-70`, `text-label-faint-90` and `bg-card-faint-40`,
  never `text-muted-foreground/70` or `bg-card/40`: they keep the whole colour in light. A lint rule checks (`repo/faded-classes`).
- Set a whole element back (archived, off, not in use) with `dim-60`, never `opacity-60`: it fades in dark, and goes grey
  in light, where fading takes its text under 4.5:1. Plain opacity is for icons, disabled controls and dragging.
- A grey dot or bar that says something (quiet, offline, skipped) is `bg-mark-faint-40`, which reaches 3:1 in light. The
  empty part of a progress bar is a track, at 42% in light; the count beside the bar says the same.
- A picked card or row is opaque in light, between the card and the selection colour (`PickBox.tsx`). A tint over the
  column takes quiet text under 4.5:1.
- The pressed segment of a switch has an edge in the muted icon colour, 3:1 against the track and its own fill: the card
  and the track alone are too close to show which one is on.
- A filled button gets darker under the pointer in light, not see-through, so its white text keeps its contrast.
- `text-warning`, `text-destructive` and the like are for icons. For words in light, use the `-foreground` colour.
- Words in the action colour take `light:text-update-foreground`, which is dark enough on a selected row;
  `text-primary` alone is for icons and for links on a card.
- No fixed Tailwind colours for a state in light: use the status colours, with `dark:` for dark's own shade.
- A change for light only takes the `light:` variant, so dark stays T3 Code's. It outranks a plain class whatever the order:
  replacing the colour of something that has a `light:` one (a field, a pressed toggle) needs a `light:` class too.

### Markdown prose (`.markdown`, ours, not T3's)

- **GitHub alerts.** `> [!NOTE]` (and `TIP`, `IMPORTANT`, `WARNING`, `CAUTION`, the marker alone on the quote's first
  line) renders as a callout: `remarkAlerts` (`components/markdown/alerts.logic.ts`) turns the quote into
  `<aside data-alert>`, and `MarkdownAlert` adds the icon and title. `.markdown-alert` is a 3px rule and a title in the
  type's `-foreground` colour (info, success, `--important-foreground` violet, warning, destructive); the body keeps
  the prose colour. Any other marker stays a plain quote, as on GitHub.
- **Code blocks.** `CodeBlock` wraps the `pre` in `.markdown-code-container`, which takes the block's margin and holds
  a copy button over the top right corner (outside the `pre`, so it stays put while long lines scroll). The button
  shows on hover or keyboard focus, always on touch, and turns into a tick for a moment after copying (`useCopy`).
- **Tables** are as wide as their content, up to the column, and wrap at word boundaries, headers included, so a
  column is as narrow as its longest word. A table that still can't fit scrolls inside `.markdown-table-container`, never the panel or window; `MarkdownTable` sets `data-more` to the
  edges with more content, which a `mask-image` fades (a mask, so it works on glass and any theme).

## 3. Primitives — `W/components/ui/`

Copy, trimming app-specific imports: `button.tsx`, `badge.tsx`, `input.tsx`, `textarea.tsx`, `dialog.tsx`
+ `dialog-styles.ts`, `sheet.tsx`, `popover.tsx`, `menu.tsx`, `tooltip.tsx`, `select.tsx`, `combobox.tsx`,
`autocomplete.tsx`, `command.tsx`, `kbd.tsx`, `scroll-area.tsx`, `separator.tsx`, `switch.tsx`, `toggle.tsx`,
`toggle-group.tsx`, `collapsible.tsx`, `skeleton.tsx`, `spinner.tsx`, `empty.tsx`, `toast.tsx` (+ helpers),
`alert.tsx`, `sidebar.tsx` (simplify). No Card/Tabs/Avatar primitives exist in T3 — cards are ad hoc; ours are
`CardGroup` ([shared parts](#shared-parts)).

Also in `components/ui`, for what the list above doesn't cover:

| Part | Use it for |
|---|---|
| `group.tsx` | Buttons or fields joined into one control |
| `input-group.tsx` | A field with something inside it: a unit, an icon, a button |
| `label.tsx` | A form field's label. A setting's name is `SettingRow`'s or `SettingsRow`'s, not this |
| `slider.tsx` | A number picked by dragging, with its value beside it (Settings → Appearance) |
| `color-picker.tsx` | Ours: a colour by hue, saturation and brightness, or as text (the theme editor) |
| `context-menu.tsx` | A right-click menu. Its items are `menu.tsx`'s, so one list serves both (the card menu) |
| `toolbar.tsx` | A row or column of buttons the arrow keys move along; it has no look of its own (the model picker's providers) |

Rules carried over (from `C:\Code\t3code\docs\internals\web-ui.md` + AGENTS.md "Taste"):
- `components/ui` exports own their look: choose `variant`/`size`; `className` only for layout. Add a variant when a generic look is missing.
- Compose with slot objects (see `W/components/chat/ComposerBanner.tsx`), every part has `data-slot`.
- Density flips at `sm:` (`h-9 sm:h-8`), focus `ring-2 ring-inset ring-ring`, disabled `opacity-64`, press `scale-[0.97]`.
- **Focus shows only after the keyboard**, except in text fields, which always show it. The browser's `:focus-visible` also matches when a menu
  opened by mouse is closed with Esc, so `lib/lastInput.ts` marks the focused element `data-pointer-focus` when a pointer was used last, and
  `index.css` replaces Tailwind's `focus-visible` variant with one that leaves such an element out. Tab, arrows, Home, End, Page Up, Page Down, Enter and Space count as the keyboard (and Option+Tab on a Mac), as does focus tabbed in from the browser's own controls; Esc,
  shortcuts and writing in a field change nothing. So:
  - Write `focus-visible:`, `has-focus-visible:` or `group-has-focus-visible:`, and `@variant focus-visible` in CSS, never a raw `:focus-visible`. Inside a
    bracketed selector list, where a variant can't go: `:focus-visible:not([data-pointer-focus])`.
  - What a row shows on hover it shows for the keyboard with `group-has-focus-visible/…`, not `group-focus-within/…`: a click leaves focus inside.
  - What opens on focus asks `isKeyboardFocus(element)`. `Tooltip` already does the same.
- Popups enter/exit via `data-starting-style:`/`data-ending-style:` `scale-98 opacity-0`.
- Theme-only rules use `@variant dark/light`, never `.dark` selectors in CSS.
- **No control waits in silence** ([live-sync](../features/live-sync.md#mutations)). A `Switch`, `Select` or number shows its new value at once and is
  never disabled because it is saving. A `Button` that starts or deletes something takes `busy`: a spinner stands in for its icon and it can't be
  pressed again, with `aria-busy` for screen readers. `ConfirmDialog` does it by itself when `onConfirm` returns a promise: it stays open and busy
  until that is done, and open to try again when it fails.
- **No continuously repainting animations.** Spinners use `motion-safe:visible-animate-spin`; pulses are `steps()`.
  There are three exceptions, all deliberate product choices. One is the Sail pill (`.sail-pill` in `index.css`): a conic-gradient arc circles its border
  and a glow breathes while a run is going, so it reads as alive. It runs only while
  a run is active, and is off under `prefers-reduced-motion`.
  The other is the map on the Cortex page: Cortex, and the light on the lines to working machines, move on one canvas.
  It draws only while the map is in sight, and stands still under `prefers-reduced-motion`.
  The third is the mark of an agent or Sail at work, on cards and epic headers (`.working-tile`, [board-layout](../features/board-layout.md#a-card-an-agent-works-on)).
  It only turns a layer painted once; it pauses off screen, and stays, still, under `prefers-reduced-motion`.

## 4. Pattern sources for our components

| Our component | T3 source to imitate |
|---|---|
| App shell, resizable sidebar, rail | `W/components/AppSidebarLayout.tsx`, `W/components/ui/sidebar.tsx`, `W/hooks/useResizeDrag.ts`, `W/components/threadSidebarWidth.ts` (default 256px, min 208) |
| `size-7` icon buttons beside the sidebar's Projects heading | `W/components/sidebar/SidebarThreadHeader.tsx` |
| Sidebar footer (settings + utility icon row) | `SidebarChromeFooter` / `SidebarUtilityMenu` in `W/components/sidebar/SidebarChrome.tsx` |
| The Stats window's project picker | `W/components/Sidebar.tsx` ~5060–5190, `W/components/ui/combobox.tsx` |
| Attention rows / compact task rows | `SidebarThreadRow` in `W/components/Sidebar.tsx` ~1112 & ~1959–2225; status text map ~1301 |
| Section headers ("Needs attention", "Projects") | `W/components/ui/collapsible-section-header.tsx` |
| Project icon / monogram / colours / identity | `W/components/ProjectFavicon.tsx`, `W/components/ProjectMonogram.tsx`, `W/projectIconColors.ts`, `W/projectIdentity.ts`, `C:\Code\t3code\packages\contracts\src\project.ts` (schema) |
| Route window (Settings, Stats): `layout/AppRouteModal.tsx`, settings rail and header | `W/components/AppRouteModal.tsx`, `W/routes/_chat.tsx`, `W/routes/_chat.settings.tsx`, `W/components/settings/SettingsSidebarNav.tsx` |
| Icon picker dialog | `W/components/settings/ProjectIconPickerDialog.tsx`, `W/projectIconOptions.ts` |
| Command palette, view stack, Kbd footer, folder browse | `W/components/CommandPalette.tsx`, `CommandPalette.logic.ts`, `CommandPaletteContent.tsx`, `CommandPaletteResults.tsx` |
| "Setup Required" badge | `Button variant="warning-outline" size="micro"` (CommandPalette ~1540) |
| Detail panel frame + resize handle | `W/components/preview/PreviewPanelShell.tsx`, `RightPanelResizeHandle.tsx`, `W/hooks/useResizableWidth.ts` |
| The task panel's rows and sections | ours ([the task panel](#6-the-task-panel)); folding from `W/components/chat/ThreadDetailsSection.tsx` |
| Grouped card and its heading (`shared/CardGroup.tsx`) | `W/components/settings/SettingsGroup.tsx`, `settingsLayout.tsx` |
| Long list in a window: its count, folded, then a scrolling box (`settings/shell/FoldedList.tsx`) | ours, on `W/components/ui/collapsible.tsx` and `scroll-area.tsx` |
| Plan step icons/colours, segmented progress | `W/components/chat/ComposerTasksBadge.tsx` (`TaskSegments`) |
| Logbook lines      | `W/components/chat/WorkLog.tsx` |
| Rich Markdown editor (`components/editor/`) | `W/components/ComposerPromptEditorTiptap.tsx`, `W/composer-rich-text-doc.ts`, `W/composer-rich-text.ts`, `C:\Code\t3code\docs\internals\composer-editors.md` |
| Plan card look | `W/components/chat/ProposedPlanCard.tsx` |
| PR state icons/colours | `W/components/pullRequest/pullRequestIcons.tsx`, `PullRequestRow.tsx` |
| Status colour semantics | `resolveThreadStatusPill` in `W/components/Sidebar.logic.ts` ~1179 |
| Relative time ("23h") | `W/timestampFormat.ts` (`formatRelativeTime*`, `formatElapsedDurationLabel`) |
| dnd-kit usage | `W/components/LegacySidebar.tsx` ~2925–3470, `W/components/settings/EnvironmentRoutesList.tsx` |
| Empty states | `W/components/ui/empty.tsx`, `NoProjectsHero.tsx` |
| Theme boot (no flash) | `C:\Code\t3code\apps\web\index.html`, `W/hooks/useTheme.ts` |
| Themes, palettes, `html[data-theme-id]` mapping | `C:\Code\t3code\packages\shared\src\themePalettes.ts`, `W/themePalette.ts`, `W/index.css` ~1252–1317 |
| Appearance settings (theme cards, sliders, fonts) | `W/components/settings/ThemeSettings.tsx`, `ThemePreviewCircles.tsx`, `ThemeWireframe.tsx`, `SettingsPanels.tsx` ~1066–1432 |
| Sidebar night-sky art | `W/components/SidebarStageBackdrop.tsx` |

Not from T3 Code: the black hole and stars of the Cortex map. A page the web app doesn't draw (sign-in, the desktop app's
own) uses them through `@repo/contracts/cortex-look`, with the logo and name from `brandLine`, never a drawing or a colour of its own
([the Cortex look](../features/appearance.md#the-cortex-look)).

### Shared parts

Look here before drawing a row, a card or a warning. Paths are under `apps/web/src/components/`. A part stays in the
folder that uses it until another area needs it, and then moves to `shared/`.

| Part | Use it for |
|---|---|
| `CardGroup`, `CardHeading` (`shared/CardGroup.tsx`) | A card of rows with hairlines between them, and the muted heading over it, with its action on the right |
| `InfoHover` (`shared/InfoHover.tsx`) | What a setting does, behind an info button beside its name |
| `DragKeys` (`shared/DragKeys.tsx`) | Inside every `DndContext` that can be in a dialog or menu, so a drag there hears Escape and the arrow keys |
| `OneRow` (`shared/OneRow.tsx`) | [The task panel's row](#6-the-task-panel): a link, a session, a run, a finding |
| `SettingRow` (same file) | A setting on a task: name, info button, control on the right edge |
| `WarningLine` (same file) | Something in the way, as a line: a yellow sign, the words in grey |
| `PartHeading` (same file) | A heading inside an open section, which can fold what is under it |
| `StateWord` (same file) | A row's state in a word, after a dot in its colour |
| `SplitCard` (`settings/agents/SplitCard.tsx`) | A list beside the picked item's detail (Providers, Models, Skills, Automations). Under 48rem it shows one half at a time, with `SplitBack` |
| `ListRows`, `ListRow` (`settings/shell/listRows.tsx`) | A list of things in Settings (boards, devices, backups): one obvious button each, the rest in a menu |
| `ListTile` (same file) | The icon tile at the start of a `ListRow` |
| `LineCard` (same file) | A line above a page's sections, only while there is something to do |
| `PageLine` (`settings/cortex/PageLine.tsx`) | A line about the whole page inside the Cortex card, with one action |
| `Callout` (`settings/fleet/parts.tsx`) | A tinted box for how something went (success, error, warning) inside a settings card or dialog |
| `Hint` (same file) | A 12px muted paragraph under a control, only for what the control doesn't say ([Text earns its place](#text-earns-its-place)) |
| `FoldedSettingsSection` (`settings/shell/settingsLayout.tsx`) | A settings section that starts closed, with one line that sums it up |
| `StatusDot` (same file) | An integration's state as a coloured dot, with a label screen readers get |
| `SettingsLink` (same file) | A link in a sentence to another setting |
| `CopyButton`, `CommandSnippet` (same file) | A button that copies and shows a tick; a command with one |
| `BlurInput` (`settings/shell/BlurInput.tsx`) | A text setting that saves on blur or Enter, and goes back to the saved value when that fails |
| `SourceTile` (`settings/trackers/marks.tsx`) | The mark of GitHub or an issue tracker |
| `MachineTile` (`settings/cortex/look.tsx`) | A machine's kind on a tile, `large` in its detail |

## 5. Key class strings (quick copy)

- Spelling: a single-line `Input` isn't spell-checked unless it says `spellCheck`, as most hold a name, an address or a search. Say it where people write sentences (a title, a plan step, a note). A `Textarea` and the Markdown editor are checked; give a `Textarea` for code, paths or tool names `spellCheck={false}`, and a Sail text field for them `code: true`.
- Settings row: title, a short `description` line that adds something the title doesn't, in every row of the group or in none ([Text earns its place](#text-earns-its-place)), optional `info` (`InfoHover`: `InfoIcon` in a hover popover beside the title, for detail that would crowd the row) and `status` (`StatusLine`: badge + detail on one compact line under the description). The page column is `max-w-4xl`.
- Settings controls share one right edge and three widths (`settingsLayout.tsx`): `SETTINGS_NUMBER_WIDTH` for numbers, times and anything with a unit, `SETTINGS_TEXT_WIDTH` for free text and selects, `SETTINGS_PICKER_WIDTH` for model pickers (a catalog name plus its effort needs the extra room). A number's unit is a trailing addon inside the field (`UnitInput`, an `InputGroup`: `[ 30 | minutes ]`), never text beside it. Sail's number fields also pass `stepper`, small up and down arrows after the unit (the arrow keys do the same); they step within the field's range and save once the clicking stops. A multiline field passes no `control` and puts its textarea in the row's children, full width under the title; a reset goes beside the title (`SettingResetButton` in `resetAction`). Section-heading actions are `size="xs"` buttons; loading and error text is `SettingsNote`.
- Card surface: `CardGroup`, never these classes by hand.
- Sidebar row surface: `group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring` + idle `hover:bg-sidebar-row-hover`, selected `bg-sidebar-row-selected`.
- Step icons: done `text-success`, in progress `text-primary`, pending `text-faint-40`; text (`STEP_TITLE_TONE`) done `text-muted-foreground`, active and blocked `text-foreground`, pending `text-foreground/85`.
- Segments: wrapper `flex w-10 shrink-0 items-center gap-0.5`, segment `h-[3px] min-w-0 flex-1 rounded-full` + `bg-success | bg-primary | bg-muted-foreground/25 light:bg-muted-foreground/42`.
- Soft status chip: `bg-{tone}/8 text-{tone}-foreground dark:bg-{tone}/16` (Badge success/warning/error/info).
- Connected machine: `machineTone(hue)` in `components/sessions/machineTone.ts` turns [the machine's colour](../features/fleet.md#a-machines-colour) into an outline, a fill, an ink and an ink for where a task ran (faded in dark), shared by a card's machine number and the "on Engine" `MachineLabel`. Only the hue varies; lightness and chroma are fixed per theme, and the 12 swatches must keep 4.5:1 on every built-in theme (3:1 for the faded letter in dark). Violet (`violet-500/14`, `violet-700`, `dark:violet-300`) for a machine the board no longer has; the secondary fill and ink while its colour can't be told.
- PR states: open `text-success-foreground dark:text-emerald-300/90`, draft `text-muted-foreground dark:text-zinc-400/80`, closed `text-error-foreground dark:text-red-300/90`, merged `text-important-foreground dark:text-violet-300/90`.
- Kbd: `pointer-events-none inline-flex h-5 min-w-5 select-none items-center justify-center gap-1 rounded bg-muted px-1 font-medium font-sans text-muted-foreground text-xs`.

## 6. The task panel

A task is one page of cards ([the task's page](../features/board-layout.md#the-tasks-page)). Its rules, which the
parts in `shared/OneRow.tsx` and `task/TaskSection.tsx` already follow:

- **One row shape.** Icon, name, then its state, value or control on the right edge, and one small line below. A
  link, a session, a run, a finding, a step and a setting all have it.
- **Two left edges and one right edge.** The icon is under the section's chevron and the name under the section's title.
  Whatever isn't a row starts at one of the two (`IN_LINE`), and every value and control ends on the right edge.
- **Two sizes.** 14px (`text-sm`) for what you read: names, messages, the description, notes. 12px (`text-xs`) for what
  is about it: the small line, times, states, values. The exceptions are the task's title, the total in Usage, and the
  description at 15px in the large window.
- **Bold means heading.** An open section's title is semibold; section names and the rows in Now are medium. In
  running text only the first words of a warning are ("Not merging yet:").
- **Colour means it needs you.** Yellow for in the way or waiting for you, red for failed. Green means done, and blue is
  going on now. The rest is grey, so a pull request that is fine has no colour but its icon's. The exception is the
  Logbook, whose icons are coloured by what happened.
- **A warning has a coloured sign, not a tint.** `WarningLine` in a row, a row with a yellow or red icon in Now. No tinted
  boxes.
- **The small line says something true of this task**: where it runs, what is in the way, what it inherits
  ([Text earns its place](#text-earns-its-place)).
- **Quiet values.** A select has no box until you point at it or tab to it (`QUIET_CONTROL`). A value set on the task is
  bright; one it inherits, or doesn't have, is grey (`valueInk`).
- **Actions that are always there are quiet.** A row's menu shows on hover and focus, and always on touch
  (`OneRow`'s `menu`). Buttons you need to get on with the task (Mark fixed, Merge, Retry) always show.
- **An open section's header stays in view** while you read it: tinted, sticky and opaque.
- **An empty section is one line**, in grey, not a drawing.
