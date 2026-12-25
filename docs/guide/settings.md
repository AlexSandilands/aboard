# Settings

Settings opens in a large window over the board. Each page has its own address, so the browser's Back and Forward
and links to a setting work. Open it with the gear at the bottom of the sidebar, **Ctrl/Cmd ,**, or
**Settings: …** in the command palette (type a section's name, such as "Settings: Review", to go straight to it).
A project's gear in the sidebar, or right-clicking the project, opens Settings on **Projects** for that project (see
[Settings for one project](#settings-for-one-project)).

The left side of the window lists every page under five headings; Settings opens on **General**. Click a page to open
it. The **×** at the top right, **Esc**, a click outside
the window or **Ctrl/Cmd ,** again closes it and returns to the board as you left it. While an editor is open (an
automation, a recurring rule) a click outside and **Ctrl/Cmd ,** do nothing, so a half-filled form isn't
lost by accident. On a narrow window the list
is a strip of icons, one per page; its search button shows the full list. On a phone the page's name at the top opens the
list, with a search button beside it.

## Finding a setting

The box above the list searches every setting. A page whose name matches comes first. Press **/** or **Ctrl/Cmd F** to jump to it while the list is showing
(on a narrow window, open the list first), then type: the results take the list's place, each with the page and section it is in beneath its name.
It matches names first, then other names people know a setting by ("dark mode", "agy", "parallel") and its
description, and every word you type has to match. **↑ ↓** move through the results, **Enter** opens one, and
**Esc** clears the box. Opening a result goes to its page, opens the folded section it is in (one automation under
Sail, say), scrolls to it and marks it for a moment. A setting that only shows in some states (the
Models section before a provider is switched on) lands on the part of the page that does.

### Asking in plain words

The first row of the results is **Ask: your question**, which puts your question about the settings to one of your
agents and shows its answer with links to the settings it names. Cortex runs no agent itself, so the question goes to
a connected machine, this computer first when it is one, and the row says which machine and model will answer. With
more than one connected, **Change machine** in the row picks another, also when the one picked lacks the CLI or
doesn't answer. With no machine connected, or none with the CLI the Ask runs on, the row says so; search by the words
above instead.

## The pages

| Heading      | Page                                          | What is on it                                                                                                                                                                                                                                                        |
| ------------ | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **App**      | **General**                                   | Scroll to a task, the pinned priority lane's height, [notifications](notifications.md), and the [desktop app](#updating-the-desktop-app) when you use it                                                                                                                                                                  |
|              | **Appearance**                                | [Colors & themes](#appearance), contrast, glass, sidebar banner, panel and window animations, fonts                                                                    |
|              | **Keybindings**                               | [Shortcuts](using-the-board.md#keyboard) by group (General, Navigation, Layout, Tasks)                                                                                                                                                            |
| **Workflow** | **Projects**                                  | Your projects in a list, with the archived ones below. For the one you pick: its name, icon, repository, where it runs, its planning and review, its checks, and archive, move or delete                                                                         |
|              | **Tasks**                                     | The [planning skill](using-the-board.md#planning-several-tasks-at-once), [local review](local-review.md) and its models, recently deleted tasks and how long they are kept                                                                              |
|              | **Source control & issues**                   | [GitHub](hosting.md#github) and your [issue trackers](#issue-trackers) in one list, and [importing issues](importing-issues.md)                                                                                                                                                                                     |
| **Agents**   | [**Providers**](#providers)                   | Which agents your machines use, and connecting them to the board                                                                                                                                                                                                                                       |
|              | [**Models**](#models)                         | The Light, Standard and Deep tiers with what runs on each, and custom models picked by a task label                                                                                                                              |
|              | [**Skills**](#skills)                         | The skills every machine's agents get, and [suggested changes](#suggested-changes)                                                                                                                                                                                   |
|              | **Custom hand-offs**                          | Your own saved prompts for the hand-off menu ([using the board](using-the-board.md#custom-hand-offs))                                                                                                                                                                |
| **Sail**     | [**Automations**](sail.md)                    | Status, Needs you, and every automation and [your own](custom-automations.md) in one list; **Runs** opens the [run history](sail.md#run-history)                                                                                                               |
|              | [**Agent controls**](sail.md#limits)          | How many agents run at once, where they run, their time limit and T3 Code access                                                                                                                                                                                                                     |
| **Server**   | [**Cortex**](fleet.md)                        | Cortex and its machines on a map or in a list, each machine's settings, its [time zone](hosting.md#its-time-zone), and [moving the server](hosting.md#moving-your-server)                                                                                                                                      |
|              | [**Sign-in & devices**](hosting.md#your-devices) | How you sign in, where you're signed in, and the apps you connected                                                                                                                                                                                         |
|              | [**Boards**](boards.md)                       | Your boards, and board files                                                                                                                                                                                                                                         |
|              | [**Backups**](configuration.md#backup-and-restore) | Backing up every board to GitHub, how the bucket is doing, restoring                                                                                                                                                                                                                    |

Settings are the same on [every board](boards.md#what-boards-share) of the server. **Projects**,
suggestions and recently deleted tasks are the open board's.

- On a device that [can't manage Cortex](hosting.md#who-can-manage-cortex) yet, **Server** is one page with a button that asks
  for it, and the Sail pages can only be read.
- **Sign-in & devices** only shows on a server people sign in to, or on your own computer once
  [other computers can reach it](fleet.md#when-the-board-is-on-your-own-computer). **Models** and **Skills** show once a
  provider is switched on; **Skills** also shows when an agent has suggested a change.
- Some sections need a computer of yours, which Cortex isn't, and only say so for now: **Source control & issues → Issue
  import** (pasted GitHub issues still import, as written: [importing issues](importing-issues.md)) and **Tasks →
  Review** ([local review](local-review.md)). The settings those sections had aren't available on Cortex yet. A
  terminal session starts on the task's machine ([Terminal sessions](hosting.md#terminal-sessions)).
- **Projects → Choose icon → Image** takes an image you upload. Cortex has no project folders, so it finds
  none in the project for you.
- GitHub has a dot by its name: green when working, amber when something needs fixing.
- **Source control & issues → GitHub** says which login the board uses: the `gh` on your own computer, or a GitHub App
  ([GitHub](hosting.md#github)).
- When your GitHub account's API limit runs out (often because agents' own `gh` calls used it), GitHub shows the host
  as still signed in, with **Rate limited**, which limit it is (REST or GraphQL) and the time it resets. Signing in
  again won't help. Only the requests that use that limit wait until the reset, then carry on by themselves: GitHub
  counts REST and GraphQL separately, so posting reviews and merging still work while the REST limit is used up.
- When the board can't reach GitHub to check your sign-in (the network is still coming back after the computer wakes
  from sleep, say), GitHub shows the host as still signed in, with **Can't reach github.com**. Signing in again won't
  help: the board checks again within a minute, and the badge goes once the network is back.
- A session runs in tmux on its machine, so its menus copy the command that attaches to it there rather than open a
  terminal here.
- On the Automations page each automation is a row with its switch; clicking it shows what it does, its Off / Preview /
  On mode and its settings. Only a project's or epic's switch has Inherit.

## Settings for one project

The **Projects** page lists your projects on the left; pick one to see and change its settings on the right (on a phone the list comes
first, and **All projects** leads back to it). A project's gear or right-click in the sidebar opens it with that project
already picked. From nine projects the list has a filter. For the project it shows:

- **Project**: its name, icon and repository, and its folder on your machine.
- **Where it runs**, once you have connected a second machine: **Runs on**, the machine its tasks run on, and its folder on each. With one
  machine they run there.
- **Planning and review**: its own planning skill, review skill and reviewer model. **Default** goes back to what **Tasks** says. One the project has changed is marked **Overridden for this project**, with a
  button that puts it back to the board's.
- **Checks**: what each machine needs before work on it starts.
- **Archive or delete**, or move it to another board. Archived projects are under the list, with **Restore**.

Every other page shows the settings that all projects use. A row some projects override says **Overridden in 1 project** (or **in
N projects**, a menu of them); click it to open that project's own. A few things on the Automations page have
their own project menu instead:

- **Recurring tasks**: pick a project to see only its rules, with example rules to add.
- **Runs**: the run history's own **Project** filter.

Where each automation runs in each project is its **Where it runs** table, or the lane's Sail pill.

## Issue trackers

**Source control & issues → Add issue tracker** adds Jira, Linear or **Another one**. Then say:

- **Project keys**: the letters before the number, such as `SHOP, PAY`. Leave it empty for any.
- **Address of an issue**, with `{key}` where the key goes: `https://acme.atlassian.net/browse/{key}`.

Keys and addresses you paste as links then become links to the issue. **Link keys in titles** does it for the keys in a task's title too. **Importing** is
for [filling in tasks from issues](importing-issues.md). Under **Advanced** are the patterns the board made from the keys and the address; if you write
your own there, the board leaves it alone.

## Updating the desktop app

**General → Desktop app** shows the app's version and whether a newer one is out. It only appears in the desktop app.

- **Windows and the AppImage update themselves.** The app checks GitHub releases shortly after it starts and then
  every hour, downloads a new version in the background, and tells you once it's ready: a notification, a **Restart
  to update** pill in the title bar, and the same item in the tray menu. Nothing installs until you click it. The
  restart takes a few seconds; agents reconnect by themselves.
- **The .deb, .rpm, tarball and Arch packages** are only told: Settings and the tray say "vX available" with a link
  to the release notes. Update them the way you installed them (`pacman -Syu` for the Arch repo, your AUR helper for the AUR package).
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

## Models

Every place you choose a model uses the same picker: the providers you switched on down the side, a search over their
models, and the effort beside the list. Its first tab holds **Inherit** (where there is one, with what it comes down
to), the three tiers and your custom models, each saying what it would run on. A provider that can't do what the job
needs is greyed out; hover it to see why. The models come from the CLIs on your connected machines: a model only some
of them offer says **Only on** and names them, and one no machine has reported yet can still be typed in the search.
**Rescan models** at the top of **Models** asks every connected machine again (a CLI you just updated, say).

On **Models** the tiers and your custom models are listed on the left, each with its description or the
models it runs; pick one to edit it on the right.

- **Tiers**: a description (named in copied prompts), then one row per provider you switched on with the
  model and effort a session starts on when a task suggests that tier (**Default model** leaves the provider's
  default). **Preferred provider** is the one headless runs on that tier try first; with **First that can**, or when it
  can't do the job, the first able one on the **Providers** page runs it.
- **Custom models**: **Add model** adds one: a name, the task labels that pick it whatever the task's tier, and the
  same per-provider rows.
- **Used by**, under each tier, says what runs on it, each with a link to where that is picked: an automation, local review,
  issue import, a project's reviewers, a custom hand-off. An automation's model is on its own page ([Sail](sail.md#how-agents-run)); a project (under
  **Projects**) and a task can still pick their own reviewer.

## Providers

**Providers** lists the agents your machines may use for the board's tasks: Claude Code, Codex, Antigravity and T3 Code, each
with a switch, its version and how it stands. Until one is on, Sail starts no task, and **Models** stays hidden. Pick one to set
it up on the right:

- **Machines** (**Connection** with one machine): whether the machine has its CLI, which version, and whether it is signed in
  there. A CLI is installed and signed in on the machine itself. Type a **command** or path only when the
  machine should run another than the one on its PATH. For T3 Code, paste a pairing link once per machine and choose **Connect**
  ([T3 Code](t3-code.md)).
- **Board access**: whether the agents you start yourself, and T3 Code threads that run on it, can read and update your tasks.
  Switching a provider on adds the board's **MCP server** and its [**skills**](#skills) on each machine that has it, one that
  joins later too. **Connect** does it where that hasn't happened: on a provider that was on before an update, or where you took
  the board out by hand. It runs the provider's own command, which is under **Or run the command yourself**. A board you switched off in the
  provider's own config doesn't count as connected; the page says how to switch it on again. Switching the
  provider off takes out again what the board put in, never an entry of your own or your other MCP servers. T3 Code has no
  access of its own: a thread uses that of the agent it runs.
- **In the app**: **Show in hand-off menus**, whether its "New … session" (or "New T3 Code thread") is offered on tasks and
  lanes. For T3 Code also **Open thread links in**, the desktop app or the browser, and **Let agents start threads**: whether an
  agent orchestrating an epic may start its tasks in new T3 threads or CLI sessions on your machines, and message those threads.

**Rescan** asks every connected machine again. A machine that is offline shows its last report with how old it is, and one that
runs an older version says it needs an update.

Every provider you switch on runs every job it can, with nothing to accept. Where one keeps a safeguard only in part, its page
says so. Codex's: it can't confine its file reads, so text anyone can write (a pull request, an issue, a repository's files)
could make it copy a local file into what it returns, such as a review the board posts.

Editing a custom automation or a recurring rule opens it as a page of its own; the top bar shows where
you are (**Sail / Automations / Recurring task: Dependency bumps**), and **Esc** or **Cancel** goes back to the list.

## Skills

**Skills** lists the skills the board installs on every machine, in the skills folder of each agent you switched on. The icon's
colour says where one came from: **Built in** (the workflow, writing automations, planning and review), **Yours**, or **From
automations** (the skill an automation you imported or said yes to brought). **Add skill** takes a `SKILL.md` you paste or
pick.

- **Its switch** has it on every machine or on none. A custom automation that names one that is off says so and doesn't run
  until you switch it on again. Reviews, planning and Sail's own automations go on using the skill you chose for them.
- **Instructions** opens its text in the code editor. A built-in one is read-only, since each update replaces it: **Duplicate**
  makes a copy that is yours to change.
- **Used by** says what names it, with links.
- **Machines** says how each one stands. A built-in skill changed by hand on a machine is put right at the next sync. For one of
  yours you choose: **Use the server's** writes over that copy, and **Keep that version** makes it the skill on every machine.
  Changed in two agents on one machine, such as Claude Code and Codex, it has a **Keep** for each.
- **Delete** is for your own and those from automations. A deleted skill is taken away on each machine unless it was changed
  there by hand.

**Sync now** sends the skills at once; otherwise a machine gets them when it connects and after any change. For agents that read
no skills, **Copy snippet** copies the `AGENTS.md` snippet.

## Appearance

The options match T3 Code's Appearance page, and its themes are here too, so the board and T3 Code can look the same
side by side. All of it is
kept in this browser, not on the server: another browser (or the desktop app) has its own.

- **Colors & themes.** Pick **System** (follow your computer), **Light** or **Dark**, then a theme. The board's own
  come first: **Aboard** (the default), **Firefly** and **Tide**. Then **T3 Code**, **Grove**, **Ocean**, **Ember** and
  **Iris**, the same palettes as T3 Code, if you want the board to match it. If you used the board before it had its
  own themes and never picked one, you stay on T3 Code; if you had T3 Chat, which is gone, you're moved to Aboard.
  Click a card to
  use the theme for both light and dark; click one of its two circles to use it for that appearance only (a sun or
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
- **Open the task's side nav on hover** opens the [section icons](using-the-board.md#jumping-between-sections) beside a
  task into a list with names when you point at them. Turn it off to have a tooltip on each icon instead.
- **Panel animations** (0–400 ms) sets how fast the sidebar and the task panel slide in and out, with the board moving
  over to make room; a slide takes three times the value. The preview beside it replays when clicked. The default is
  150 ms; 0 ms turns them off, and they stay off when your system asks for reduced
  motion.
- **Zoom windows from their source** makes the [task window](using-the-board.md#the-task-window) grow out of the
  task's card, or out of the side panel when that is open, and shrink back when it docks or closes. It takes twice the
  Panel animations value and is off whenever those are. Turn it off to have the window fade in place.
- **Interface font** and its size (12–20 px) change the text everywhere; the size scales the whole board. **Monospace
  font** is for code, ids and shortcuts and only takes monospaced fonts. Type a font installed on your computer and
  press Enter; a name the browser can't find is marked and not used. Leave it empty for the system font.
- A setting you've changed has a reset button beside its name.

## Suggested changes

Agents can suggest changes to the prompts and skills the board runs them with: the review and planning skills you
chose (on the board or a project), the skills you chose in Sail's automations (Start planned's Implement skill, Review
PRs' and Fix PRs' skill), your custom automations' prompts, and the skills those automations name. Each
suggestion waits under **Settings → Skills → Suggestions**, with a count beside **Skills** in the list and a
notification when a new one arrives. Nothing changes until you decide. The
[Improve automations](sail.md#improve-automations) automation can make them every week.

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
