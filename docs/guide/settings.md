# Settings

Settings opens in a large window over the board. Open it with the gear at the bottom of the sidebar, **Ctrl/Cmd ,**, or
**Settings: …** in the command palette, where a section's name (such as "Planning and review") goes straight to it. A
project's gear in the sidebar opens [that project's settings](#settings-for-one-project).

The list on the left has every page, one click away. **Esc**, the **×**, a click outside the window or **Ctrl/Cmd ,** again
closes Settings and leaves the board as it was. While you edit an automation or a recurring task, a click outside and
**Ctrl/Cmd ,** do nothing, so a half-filled form isn't lost by accident.

Each page has its own address, so Back, Forward and links to a setting work. Links from older versions still open the
right page.

**On a small screen.** In a narrow window the list is a strip of icons. On a phone, the page's name at the top opens the
list, with a search button beside it. A page with a list of things (projects, providers, machines) shows the list first: tap
one to open it, and the button above it leads back.

## The pages

| Heading | Page | What is on it |
| --- | --- | --- |
| **App** | **General** | The [setup guide](install.md#the-setup-guide), how the board opens a task, the pinned lane's height, [notifications](notifications.md), and [the desktop app](#updating-the-desktop-app) |
| | [**Appearance**](#appearance) | Themes, [what a task card shows](#what-a-task-card-shows), contrast, glass, motion and fonts |
| | **Keybindings** | Your [shortcuts](using-the-board.md#keyboard) |
| **Workflow** | [**Projects**](#settings-for-one-project) | Your projects, each with its own settings, and the archived ones |
| | **Tasks** | [Planning](using-the-board.md#planning-several-tasks-at-once), [local review](local-review.md) and recently deleted tasks |
| | [**Source control & issues**](#source-control-and-issues) | GitHub, your issue trackers, and [importing issues](importing-issues.md) |
| **Agents** | [**Providers**](#providers) | Which agents your machines use, and connecting them to the board |
| | [**Models**](#models) | What Light, Standard and Deep run on, and your custom models |
| | [**Skills**](#skills) | The skills every machine's agents get, and [suggested changes](#suggested-changes) |
| | **Custom hand-offs** | Your own prompts for the [hand-off menu](using-the-board.md#custom-hand-offs) |
| **Sail** | [**Automations**](sail.md) | What Sail does by itself, what needs you, and [your own automations](custom-automations.md). **Runs** has the [run history](sail.md#run-history) |
| | [**Agent controls**](sail.md#limits) | How many agents run at once, where, and for how long |
| **Server** | [**Cortex**](fleet.md) | Cortex and your machines, on a map or in a list, [new versions](hosting.md#upgrading), its [time zone](hosting.md#its-time-zone), and [moving the server](hosting.md#moving-your-server) |
| | [**Sign-in & devices**](hosting.md#your-devices) | How you sign in, where you're signed in, connected apps and command lines |
| | [**Boards**](boards.md) | Your boards, and board files |
| | [**Backups**](configuration.md#backup-and-restore) | Backing up every board, and restoring |

Settings are the same on [every board](boards.md#what-boards-share). Only projects, suggested changes and recently deleted
tasks belong to the open board.

You only see the pages that apply to you:

- **Models** and **Skills** show once a provider is switched on. Skills also shows when an agent has suggested a change.
- **Sign-in & devices** shows where people sign in, or once
  [other computers can reach the board on yours](fleet.md#when-the-board-is-on-your-own-computer).
- On a device that [can't manage Cortex](hosting.md#who-can-manage-cortex), **Server** is one page with a button that asks
  for it, and the Sail pages can only be read.

An orange dot marks a page with something **not set up yet**. The page says what is missing at its top: **Set up** goes
through it, and **Don't remind me** takes the mark away. On **Providers** it also marks an agent that needs you on one of
your machines that is online: it isn't signed in, doesn't work or has no board access. Point at the dot to read which.

A number marks a page where something **waits for you**: suggested changes on **Skills**, and devices that
[ask to manage Cortex](hosting.md#who-can-manage-cortex) on **Sign-in & devices**. Where the list is only icons, the
number is a blue dot.

## Finding a setting

Type in the box above the list, or press **/** or **Ctrl/Cmd F** to jump to it. It searches every setting by its name, by
other words people use for it ("dark mode", "agy", "parallel") and by its description. **↑ ↓** move through the results,
**Enter** opens one and **Esc** clears the box. The setting you open is marked for a moment.

**Ask: your question**, the first result, puts a question in plain words to one of your agents. It answers with links to the
settings it names. The question runs on a connected machine, and the row says which machine and model. **Change machine**
picks another. With no machine that can answer, the row says so.

## Settings for one project

**Projects** lists your projects, with the archived ones below. Pick one to change it; from nine projects the list has a
filter. A project's gear, or right-clicking it in the sidebar, opens it here.

- **Project**: its name, icon and repository, the [target branch](using-the-board.md#target-branch) its tasks go into, and its folder on your machine. For an icon of your own, choose
  **Image** and upload one.
- **Where it runs**, once you have a second machine: the machine its tasks run on, and its folder on each.
- **Planning and review**: its own planning skill, review skill and reviewer model. **Default** follows what **Tasks** says.
- **Checks**: what each machine needs before work on the project starts.
- **Archive or delete** it, or move it to [another board](boards.md).

A setting the project has changed says **Overridden for this project**, with a button that puts it back. On the **Tasks**
page the same setting says **Overridden in 1 project**, which opens that project.

Where Sail's automations run in each project is on the automation's own page, under **Where it runs**, or in the lane's Sail
pill.

## Source control and issues

One list has GitHub and your issue trackers. The dot beside GitHub is green when it works and amber when something needs
fixing.

### GitHub

It says which login the board uses: the `gh` on your own computer, or a [GitHub App](hosting.md#github). Two messages look
like a sign-in problem but aren't, and signing in again won't help:

- **Rate limited**: your account has used up GitHub's API limit, often through agents' own `gh` calls. The page says which
  limit it is and when it resets. Requests that need it wait until then; the rest carry on.
- **Can't reach github.com**: the network is down or still coming back. The board checks again within a minute.

### Issue trackers

**Add issue tracker** adds Jira, Linear or **Another one**. Then say:

- **Project keys**: the letters before the number, such as `SHOP, PAY`. Leave it empty for any.
- **Address of an issue**, with `{key}` where the key goes: `https://acme.atlassian.net/browse/{key}`.

Keys and addresses you paste as links then become links to the issue. **Link keys in titles** does it for the keys in a
task's title too. **Importing** is for [filling in tasks from issues](importing-issues.md). **Advanced** has the patterns the
board made from the keys and the address; if you write your own there, the board leaves it alone.

## Providers

**Providers** lists the agents your machines may use for the board's tasks: Claude Code, Codex, Antigravity and T3 Code.
Switch on the ones you use. Until one is on, Sail starts no task. Pick one to set it up:

- **Machines** (**Connection** with one machine): whether each machine has its CLI, which version, and whether it is signed
  in. You install the CLI and sign in on the machine itself. Type a **command** only when the machine should run another CLI
  than the one on its PATH. For T3 Code, paste a pairing link once per machine and choose **Connect** ([T3 Code](t3-code.md)).
- **Board access**: whether the agents you start yourself can read and update your tasks. Switching a provider on adds the
  board's **MCP server** on each machine that has it, and its [**skills**](#skills) on every machine, also on one that joins
  later. It first shows which files it changes, and on which machines, and asks.
  - A machine you add gets it for every provider that is on.
  - **Connect** does it where that hasn't happened: the provider was on before an update, or you took the board out by hand.
    The command it runs is under **Or run the command yourself**.
  - **Don't remind me** stops the orange dot for that problem with that agent on that machine, on the board you are on. It ends with **Connect** or **Remind me again**, or once that problem is gone. Another problem with the same agent still shows.
  - A board you switched off in the provider's own config doesn't count as connected; the page says how to switch it on again.
  - Switching the provider off takes out what the board put in, never your own entries.
  - A T3 Code thread uses the access of the agent it runs.
- **In the app**: whether the provider shows in the hand-off menus. T3 Code also has **Open thread links in** (the desktop app
  or the browser) and **Let agents start threads**, which lets an agent running an epic start its tasks in new threads or
  sessions on your machines, and message them.

With more than eight machines, the list has a search and the filters **All**, **Needs attention** and **Offline**. So has the
one on **Skills**.

**Rescan** asks every connected machine again. An offline machine shows its last report and how old it is, and one on an older
version says it needs an update.

Every provider you switch on runs every job it can. Where one keeps a safeguard only in part, its page says so. Codex can't
confine its file reads, so text anyone can write (an issue, a pull request's comments, a repository's files) could make it copy a local
file into what it returns.

## Models

A task suggests a tier: Light, Standard or Deep. **Models** says what each tier runs on. Pick a tier or a custom model to
edit it:

- **Tiers**: a description, then a model and effort for each provider you switched on. **Default model** leaves the choice to
  the provider. **Preferred provider** is the one that background runs try first; with **First that can**, the first one on the
  **Providers** page that can do the job runs it.
- **Custom models**: **Add model** adds one, with a name and the task labels that pick it whatever the task's tier.
- **Used by**: what runs on it, with links to where you change that.

An automation's model is on its own page ([Sail](sail.md#how-agents-run)). A project and a task can pick their own reviewer.

Every place you choose a model has the same picker: your providers down the side, a search, and the effort beside the list.
Its first tab has **Inherit** (where there is one), the tiers and your custom models, each with what it would run on. A
provider that can't do the job is greyed out; hover it to see why.

The models come from the CLIs on your connected machines. One that only some of them have says **Only on** and names them, and
you can type one that no machine has reported yet. **Rescan models** asks again, say after you update a CLI.

## Skills

**Skills** lists the skills the board installs on every machine, for each agent you switched on. Each is **Built in**,
**Yours**, or **From automations** (brought by an automation you imported or said yes to). **Add skill** takes a `SKILL.md` you
paste or pick.

- **Its switch** puts it on every machine or on none. A custom automation that names a skill that is off says so and doesn't
  run. Reviews, planning and Sail's own automations go on using the skill you chose for them.
- **Instructions** opens its text. A built-in one is read-only, since each update replaces it: **Duplicate** makes a copy
  that is yours to change.
- **Used by** says what uses it, with links.
- **Machines** says how each one stands. If one of your skills was changed by hand there, choose **Use the server's** to write
  over that copy, or **Keep that version** to have it on every machine. A built-in one is put right at the next sync.
- **Delete** is for your own and those from automations. It also takes the skill away on each machine, unless it was changed
  there by hand.

Machines get the skills when they connect and after any change; **Sync now** sends them at once. For agents that read no
skills, **Copy snippet** copies text for your `AGENTS.md`.

## Suggested changes

Agents can suggest changes to the prompts and skills the board runs them with: the review and planning skills you
chose (on the board or a project), the skills you chose in Sail's automations (Start planned's Implement skill, Review
PRs' and Fix PRs' skill), your custom automations' prompts, and the skills those automations name. Each
suggestion waits under **Settings → Skills → Suggested changes**, with a count beside **Skills** in the list and a
notification when a new one arrives. Nothing changes until you decide. The
[Dream](sail.md#dream) automation can make them every week.

Each one shows why the agent suggests it, the evidence (tasks open on the board, links open in a new tab), and the
change as a diff; **Show the whole proposed text** shows all of it. Read it before you accept: it is an agent's
text, and it will steer later agents.

- **Accept** writes the change: to the automation's prompt, or to the board's copy of the skill, which every machine
  gets with its next skill sync. A built-in skill changes with the app, so accepting a change to one keeps it as your
  own skill (**Settings → Skills**), named after the built-in with `-custom`, and switches the settings and
  automations that used the built-in to it.
- **Reject** drops it.
- If the text changed after the agent read it (you edited the skill, say), the suggestion can't be applied: it says
  so, and accepting marks it out of date. An agent can suggest it again on the new text.
- A new suggestion for the same prompt or skill replaces the open one.

Decided suggestions stay listed below the open ones.

## Appearance

The options match T3 Code's Appearance page, and its themes are here too, so the board and T3 Code can look the same
side by side. All of it is kept in this browser, not on the server: another browser (or the desktop app) has its own.

- **Colors & themes.** Pick **System** (follow your computer), **Light** or **Dark**, then a theme. The board's own
  come first: **Aboard** (the default), **Firefly** and **Tide**. Then **T3 Code**, **Grove**, **Ocean**, **Ember** and
  **Iris**, the same palettes as T3 Code, if you want the board to match it. If you used the board before it had its
  own themes and never picked one, you stay on T3 Code; if you had T3 Chat, which is gone, you're moved to Aboard.
  Click a card to use the theme for both light and dark; click one of its two circles to use it for that appearance only (a sun or
  moon badge marks which circle is in use), so you can have, say, Grove in light and Iris in dark. Label, epic and PR
  colours stay the same in every theme.
- **Create theme** opens a small editor in the corner that you can drag, resize and minimise; the whole board shows
  your colours while you edit, so you can open the board and look. Name the theme, pick Light or Dark, and choose a
  **Background** and an **Accent**: everything else is worked out from those two and kept readable. Turn on
  **Advanced** to set each colour yourself (text, borders, surfaces, the sidebar, error and warning…). **Inspect**
  lets you click anything on the board to jump to the colour that paints it, and clicking a colour's name lights up
  everywhere it's used. Cancel puts your theme back. Saving a theme under the name of one you already have adds it as
  that theme's other appearance, so a light and a dark theme become one.
- Every theme card has **Duplicate** (start a new theme from it). Your own themes also have **Edit**, **Export**
  (a `.json` file) and **Remove**.
- **Add theme** finds open-source themes on Open VSX (the VS Code extension registry) and installs them, all of an
  extension's variants on one card. You can also drop or choose theme files (several at once), or paste a theme's
  JSON. Files exported from T3 Code or the board import as they are, and VS Code colour themes are converted. If a
  theme is already installed you choose **Update existing** or **Keep both**.
- **Sidebar banner** picks the art behind the name in the top-left corner, or **Rotate daily** for a different one
  each day. **Firefly**, a firefly crossing a starry night sky, is one of them.
- **Contrast** (50–200 %) fades text and borders below 100 % and strengthens them above it.
- **Glass opacity** (40–100 %) sets how see-through menus, dialogs and popovers are; 100 % makes them solid.
- **Panel animations** (0–400 ms) sets how fast the sidebar and the task panel slide in and out, with the board moving
  over to make room; a slide takes three times the value. The preview beside it replays when clicked. The default is
  150 ms; 0 ms turns them off, and they stay off when your system asks for reduced motion.
- **Smooth board motion** moves the cards as one picture while the sidebar or the task panel slides, so it keeps up with a
  fast screen. Turn it off if the board looks wrong as it moves.
- **Zoom the task window from its card** makes the [task window](using-the-board.md#the-task-window) grow out of the
  task's card, or out of the side panel when that is open, and shrink back when it docks or closes. It takes twice the
  Panel animations value and is off whenever those are. Turn it off to have the window fade in place.
- **Interface font** and its size (12–20 px) change the text everywhere; the size scales the whole board. **Monospace
  font** is for code, ids and shortcuts and only takes monospaced fonts. Type a font installed on your computer and
  press Enter; a name the browser can't find is marked and not used. Leave it empty for the system font.
- A setting you've changed has a reset button beside its name.

### What a task card shows

Under **Cards**, click the picture of the card to open its editor. It shows an example card with everything on it, and a
few cards below that change as you go. Like the rest of the page, it's kept in this browser, and it counts for every board.

- **Move a part** by dragging it. A faded copy shows where it will land: on any line, or between two lines to give it one
  of its own.
- **Take a part off** by dragging it to the box under the card, or point at it and press **×** (on a phone, tap it, then
  **Take off**). Click it in the box to put it back where it was.
- **Add space** by dragging **Space** from the box onto the card, as often as you like. Click a space and it fills the rest
  of its line, which pushes what follows to the right edge; click it again and it's small.
- **Reset** brings the standard card back.
- **Back to Appearance**, at the top, or Escape leaves the editor. There is nothing to save first.

With the keyboard, Tab to a part, press Space to lift it, move it with the arrow keys, and press Space again to drop it or
Escape to put it back. Delete takes it off, and Enter makes a space fill its line.

Some things always stay on: the number and title, the marks for a task that needs you, waits for another one, is still being
imported or is archived, and **Merge** or **Fix in** on a pull request. Everything else shows only when it applies, so a task with no
due date has no gap for one. When a line is full, its last parts are left off and the card keeps its height; what always stays on may be
shortened to its mark. What you take
off is still in the card's [right-click menu](using-the-board.md#the-card-menu) or the task's panel. The one-line cards and the
[list view](using-the-board.md#the-board-as-a-list) don't change.

## Updating the desktop app

**General → Desktop app**, in the desktop app only, shows the app's version and whether a newer one is out.

- **Windows and the AppImage update themselves.** The app checks GitHub releases shortly after it starts and then
  every hour, downloads a new version in the background, and tells you once it's ready: a notification, a **Restart
  to update** pill in the title bar, and the same item in the tray menu. Nothing installs until you click it. The
  restart takes a few seconds; agents reconnect by themselves.
- **The Mac app and the .deb, .rpm, tarball and Arch packages** are only told: Settings and the tray (on a Mac, the menu
  bar) say "vX available" with a link to the release. On a Mac, download it there and [allow it](install.md#on-a-mac)
  again. Update the packages the way you installed them (`pacman -Syu` for the Arch repo, your AUR helper for the AUR package).
- **Check for updates automatically** (here or in the tray) stops the hourly check. **Check now** still works.
- The first release with updates can't update an older install: install it by hand once.
- **Get Insiders updates** also takes pre-releases (like `1.5.0-rc.1`), so you can try a version before everyone
  else. A pre-release runs on your real board, and a new version's changes to its data can't be undone: turning the
  switch off keeps you on the pre-release until a normal release passes it. With it on, the release notes list
  pre-releases too. On Arch the package decides, so the switch is read-only there:
  [install `aboard-insiders`](arch-linux.md#insiders) for pre-releases, or `aboard` for releases only, once its
  version has caught up with yours (switching sooner installs an older version).

### What's new after an update

The first time the app starts on a new version, it shows the **release notes** for every version since the one you
last saw: the new ones are marked with a dot and listed first, newest selected. Each version has its highlights,
and **Details** opens the full list of changes. **View on GitHub** opens the release page.

- Tick **Don't show after updates**, or turn off **Show release notes after updating** in General → Desktop app, and
  it won't open by itself again.
- **Release notes → View** in the same section opens them any time, for every version.
- The notes are read from GitHub. Offline, the dialog says so, with **Try again**, and opens again on the next
  launch.
- The first version with release notes starts counting from itself, so they open from the update after it.
