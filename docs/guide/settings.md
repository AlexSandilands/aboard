# Settings

Settings opens in a large window over the board. Each page has its own address, so the browser's Back and Forward
and links to a setting work. Open it with the gear at the bottom of the sidebar, **Ctrl/Cmd ,**, or
**Settings: …** in the command palette (type a section's name, such as "Settings: Review", to go straight to it).
A project's gear in the sidebar, or right-clicking the project, opens Settings on **Projects** for that project (see
[Settings for one project](#settings-for-one-project)).

The left side of the window lists every page with its sections beneath. Click a page to open it and a section
to scroll to it; the section you are reading is highlighted. The **×** at the top right, **Esc**, a click outside
the window or **Ctrl/Cmd ,** again closes it and returns to the board as you left it. While an editor is open (a
template, an automation, a recurring rule) a click outside and **Ctrl/Cmd ,** do nothing, so a half-filled form isn't
lost by accident. On a narrow window the list
is a strip of icons, one per page; its search button shows the full list.

## Finding a setting

The box above the list searches every setting. Press **/** or **Ctrl/Cmd F** to jump to it while the list is showing
(on a narrow window, open the list first), then type: the results take the list's place, each with the page and section it is in beneath its name.
It matches names first, then other names people know a setting by ("dark mode", "agy", "budget") and its
description, and every word you type has to match. **↑ ↓** move through the results, **Enter** opens one, and
**Esc** clears the box. Opening a result goes to its page, opens the folded section it is in (one automation under
Autopilot, say), scrolls to it and marks it for a moment. A setting that only shows in some states (the issue import's model while
import is off) lands on the part of the page that does.

### Asking in plain words

If you don't know what a setting is called, ask. The first row of the results is **Ask: your question**; it starts
selected when what you typed reads as a question ("How do I stop agents running at night?"), so Enter asks it. Claude
Code answers in a sentence or two and names the setting, and **Go there** (or Enter) opens it and marks it, like a
result. If no one setting fits, you get the answer without a button. It uses the Claude Code CLI under
Agents › Providers › Claude Code, on a small model (Haiku) with no tools and a few cents of budget per question, so
nothing but the question and the list of settings is sent. Without Claude Code added, or when its CLI can't be found, the row says so and **Set up
Claude Code** takes you to its setting; if it can't answer (not signed in, over budget, too slow) the row shows why,
and a click tries again.

## The pages

| Page             | Sections                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Board**        | [Appearance](#appearance) (colors & themes, contrast, glass, sidebar banner, priority lane and its pinned height, scroll to a task, the Autopilot countdown on lanes, panel animations, fonts), Notifications, [Desktop app](#updating-the-desktop-app) (desktop app only), Data (backup to git, archived projects, recently deleted tasks and how long they are kept)                                                          |
| **Keybindings**  | [Shortcuts](using-the-board.md#keyboard) by group (General, Navigation, Layout, Tasks), with a search box                                                                                                                                                                                                                                                                                                                       |
| **Tasks**        | New tasks ([templates](templates.md), [issue import](importing-issues.md)), [Planning](using-the-board.md#planning-several-tasks-at-once) (planning skill), [Review](local-review.md), [Suggestions](#suggested-changes)                                                                                                                                                                                                        |
| **Agents**       | [Providers](#providers) (T3 Code, Claude Code, Codex and Antigravity, once you add them: [connecting agents](connect-agents.md), [T3 Code](t3-code.md)), [Models](#models) (the Light, Standard and Deep tiers and custom models picked by a task label), Custom hand-offs (your own saved prompts for the hand-off menu: [using the board](using-the-board.md#custom-hand-offs)), Operations (the model each kind of run uses) |
| **Autopilot**    | [Automations](autopilot.md#switching-automations-on) (status, Needs you, every automation and [your own](custom-automations.md) in one list), [Runs](autopilot.md#run-history), [Limits & safety](autopilot.md#limits) (caps, quiet hours, Preview everything, variables)                                                                                                                                                       |
| **Integrations** | GitHub, Ticket systems, Terminal, [Machines](remote-machines.md), Model prices                                                                                                                                                                                                                                                                                                                                                  |
| **Projects**     | General (name, icon, folder), This project's overrides, Danger zone, for the project chosen at the top                                                                                                                                                                                                                                                                                                                          |

- **Projects → General → Choose icon → Image** lists the images already in the project's folder under **Found in
  project**: PNG, JPEG, WebP, GIF, SVG and ICO files under 2 MB, up to 60, with names like `favicon` and `logo` first,
  then the shallower paths. In a git folder the list comes from git, so ignored files (`node_modules`, build output)
  are left out; any other folder is searched four levels deep. Click one to preview it, then **Save icon**: it is
  resized to a small square like an uploaded image, so the file itself isn't kept or linked. The list is empty for
  General and for a project with no folder.
- GitHub, Ticket systems and Terminal each have a dot by their name: green when working, amber when something needs
  fixing.
- When your GitHub account's API limit runs out (often because agents' own `gh` calls used it), GitHub shows the host
  as still signed in, with **Rate limited**, which limit it is (REST or GraphQL) and the time it resets. Signing in
  again won't help. Only the requests that use that limit wait until the reset, then carry on by themselves: GitHub
  counts REST and GraphQL separately, so posting reviews and merging still work while the REST limit is used up.
- A session whose CLI isn't available here has no **Open in terminal** or **Fork in terminal** in its menus, only
  the copy commands.
- On the Autopilot page each automation is a row with its switch; clicking it shows what it does, its Off / Preview /
  On mode and its settings. Only a project's or epic's switch has Inherit.

## Settings for one project

The **Projects** page starts with **Settings for [All projects ▾]**: pick a project there to see and change it. With
All projects chosen it asks you to pick one. A project's gear or right-click in the sidebar opens it with that project
already chosen. With more than six projects the menu has a search
box. For the project it shows:

- **General**: its name, icon, folder and linked T3 project.
- **This project's overrides**: its own **Planning skill**, **Review skill** and **Reviewer model** (for the reviewer
  subagent and the board reviewer; a task can still pick its own in its panel). Its folder's skills are listed first;
  **Board's** goes back to the board's. One the project has changed is marked **Overridden for this project**, with a
  button that puts it back to the board's.
- **Danger zone**: archive or delete it.

Every other page shows the board's settings. A row some projects override says **Overridden in 1 project** (or **in
N projects**, a menu of them); click it to open that project's overrides. A few things on the Autopilot page have
their own project menu instead:

- **Limits & safety › Variables**: pick a project to edit its variables, with the board's shown beneath.
- **Recurring tasks**: pick a project to see only its rules, with example rules to add.
- **Runs**: the run history's own **Project** filter.

Where each automation runs in each project is its **Where it runs** table, or the lane's Autopilot pill.

## Updating the desktop app

**Board → Desktop app** shows the app's version and whether a newer one is out. It only appears in the desktop app.

- **Windows and the AppImage update themselves.** The app checks GitHub releases shortly after it starts and then
  every hour, downloads a new version in the background, and tells you once it's ready: a notification, a **Restart
  to update** pill in the title bar, and the same item in the tray menu. Nothing installs until you click it. The
  restart takes a few seconds; agents reconnect by themselves.
- **The .deb, .rpm, tarball and Arch packages** are only told: Settings and the tray say "vX available" with a link
  to the release notes. Update them the way you installed them (`pacman -Syu` for the Arch repo, your AUR helper for the AUR package).
- **Check for updates automatically** (here or in the tray) stops the hourly check. **Check now** still works.
- The first release with updates can't update an older install: install it by hand once.

### What's new after an update

The first time the app starts on a new version, it shows the **release notes** for every version since the one you
last saw: the new ones are marked with a dot and listed first, newest selected. Each version has its highlights,
and **Details** opens the full list of changes. **View on GitHub** opens the release page.

- Tick **Don't show after updates**, or turn off **Show release notes after updating** in Board → Desktop app, and
  it won't open by itself again.
- **Release notes → View** in the same section opens them any time, for every version.
- The notes are read from GitHub. Offline, the dialog says so, with **Try again**, and opens again on the next
  launch.
- The first version with release notes starts counting from itself, so they open from the update after it.

## Models

Every place you choose a model uses the same picker: the providers you added down the side, a search over their
models, and the effort beside the list. Its first tab holds **Inherit** (where there is one, with what it comes down
to), the three tiers and your custom models, each saying what it would run on. A provider that can't do what the job
needs is greyed out; hover it to see why. Claude Code, Codex and Antigravity list the models their CLI offers (Codex
also says which one it runs by default, and at which effort); a model a provider doesn't list can be typed in the
search and used.

On **Agents › Models** the tiers and your custom models are listed on the left, like the providers above them, each
with its description or the models it runs; pick one to edit it on the right. **Rescan models** asks the CLIs again.

- **Tiers**: a description (named in copied prompts), then one row per provider you added and switched on with the
  model and effort a session starts on when a task suggests that tier (**Default model** leaves the provider's
  default). **Preferred provider** is the one headless runs on that tier try first; with **First that can**, or when it
  can't do the job, the first able provider in your Providers list runs it.
- **Custom models**: **Add model** adds one: a name, the task labels that pick it whatever the task's tier, and the
  same per-provider rows.
- **Operations**: the model for each kind of run, in three groups: Review (the reviewer subagent, the board reviewer,
  PR review and fixes), Autopilot (task runs, Orchestrate, the digest, custom automations) and Board tools (new
  sessions, issue import, Ask). **Default** keeps the built-in choice. Under each row is what it resolves to right now,
  on which provider and why, or why nothing can run it. Until a Claude Code, Codex or Antigravity provider is added
  and switched on, nothing here can run, so the rows are greyed out under one note saying so. A project (under **Projects**)
  and a task can still pick their own reviewer, and
  each automation its own Model.

## Providers

The board only offers the tools you add here. On a new install **Agents** shows only an empty Providers card:
**Add provider** lists T3 Code,
Claude Code, Codex and Antigravity with what this machine has (installed and its version, running, or not found),
and picking one adds it and opens it. GitHub Copilot isn't offered until it has been tested end to end: one you added
before is kept, switched off, and doesn't show. Until you add a provider it appears nowhere else: not in the hand-off menus,
the launch and planning dialogs, or Models, Custom hand-offs and Operations, which appear once you add one. An upgraded board starts with the
providers you were already using.

The list on the left shows each provider you added with a dot, its version (or T3 Code's name) and an on/off switch;
the selected one's settings are on the right, and its name is in the address (`?provider=claude-code`), so a link or a
reload opens it. On a narrow window the two stack. Each provider's settings come in the same parts:

- **Status**: whether the CLI runs, its version and path, and how many models it lists; **Re-check** runs every check
  again (the board remembers an answer for a minute). For T3 Code, whether the app is running.
- **Connection**: the CLI path the board runs (empty uses the name on your PATH), or T3 Code's pairing link, where its
  links open and whether agents may start threads.
- **MCP & skill**: the command that registers the board's MCP server, whether it is registered, and **Board skills**.
- **Hand-off menu**: **Show in hand-off menus**, to stop offering a new thread or session in that tool while keeping it
  added.

Every provider you add runs every job it can, with nothing to accept. Where one keeps a safeguard only in part, a note
under its name says so. Codex's: it can't confine its file reads, so text anyone can write (a pull request, an issue, a
repository's files) could make it copy a local file into what it returns, such as a review the board posts. It still
runs PR review, issue import and project checklists, and the note is repeated on each such run. Which provider a job
falls back to follows the order of this list.

**Your own MCP servers**, under the list, picks the provider that runs work needing an MCP server you set up yourself:
ticket imports (a Jira server, say) and custom automations whose tools name a server. Set the server up in that one
CLI (`claude mcp add --scope user`, `codex mcp add` or `agy mcp add`); the board never installs, copies or writes a
server, so a server you keep in one provider stays out of the others. Left on **Not chosen**, the only provider
switched on runs them; with several on, such runs refuse until you choose. A ticket system or an automation can pick
another provider for itself. The row shows which servers that provider's CLI lists, and the ticket system and
automation editors warn when a server their tools name isn't among them.

The dot is green when the CLI runs and the board's MCP server is registered with it (the board finds the server by its
address, so it doesn't matter what you named it; `localhost` and `127.0.0.1` count as the same), or for T3 Code once a
saved token connects. Amber says what to fix (hover it); grey means switched off or not set up.

**Switch off** keeps a provider's settings and hides it everywhere; **Remove** also forgets its CLI path. Both say what
stops working first. Sessions and threads already linked to a task still open either way. Old links to
**Integrations → Claude Code**, **Providers** and **Models** (the pages before Agents) open the same setting here.

Editing a template, a custom automation or a recurring rule opens it as a page of its own; the top bar shows where
you are (**Settings / Tasks / Template: Bug**), and **Esc** or **Cancel** goes back to the list.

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
chose (on the board or a project), your custom automations' prompts, and the skills those automations name. Each
suggestion waits under **Settings → Tasks → Suggestions**, with a count beside the section in the list and a
notification when a new one arrives. Nothing changes until you decide. The
[Improve automations](autopilot.md#improve-automations) automation can make them every week.

Each one shows why the agent suggests it, the evidence (tasks open on the board, links open in a new tab), and the
change as a diff; **Show the whole proposed text** shows all of it. Read it before you accept: it is an agent's
text, and it will steer later agents.

- **Accept** writes the change: the skill's `SKILL.md`, or the automation's prompt. A skill in a project's folder is
  a file in that repository, so commit the change there.
- A **built-in** skill can't be edited. **Save as my own skill** saves the changed text as a skill of your own
  (in a `-custom` folder under `~/.claude/skills`) and switches Settings to it.
- **Reject** drops it.
- If the text changed after the agent read it (you edited the file, say), the suggestion can't be applied: it says
  so, and accepting marks it out of date. An agent can suggest it again on the new text.
- A new suggestion for the same prompt or skill replaces the open one.

Decided suggestions stay listed below the open ones.
