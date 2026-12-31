# Desktop app

An Electron shell for Windows, Macs with Apple silicon and Linux. It runs this computer's server in the background and keeps it in the tray (a Mac's menu bar), so
the board and the MCP endpoint are up without a terminal: this computer's [Cortex](cortex.md), or only its runner when
Cortex is elsewhere. The main process only manages the window, the tray
and the server's lifecycle; the board itself is the same web app and server as in the browser.

## How it works

### Where the server runs

The first time it starts, the app asks where the server runs (the `first-run` [page](#the-apps-own-pages)), and keeps
the answer in `prefs.json` as `setup` ([ADR 0041](../decisions/0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md);
the user's side is the [install guide](../guide/install.md)). Each answer is one server the app manages
(`managedServer` in `localServer.logic.ts`) and one Cortex it shows. A `setup` it doesn't know, such as the `board` of
versions before Cortex was the only server, reads as no choice, so the first run shows again:

| `setup`         | Server the app runs or attaches to                                                                                                                         | Board on screen                                                     |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `this-computer` | This computer's Cortex (`localCortexEnv`: role `cortex`, `local` sign-in, the runner inside it on the runner's home and port), on 4319 in `~/.<id>-cortex` | It, at `http://127.0.0.1:4319` (`localCortexUrl`)                   |
| `elsewhere`     | The runner alone (`--runner`, `~/.<id>-runner` on 4318), joined to the Cortex chosen                                                                       | That Cortex, signed in [through the browser](#signing-in-to-cortex) |

- **This computer** needs no question after the choice: the app shows Starting the server from the click on, saves
  its Cortex's address as `cortexUrl`, starts it and opens the board, and Cortex joins its own runner in-process
  ([Cortex](cortex.md#this-computers-runner)). There is no sign-in: `local` sign-in lets the app's window in from
  loopback. If this computer's runner works for another server, the app asks before taking it back
  (`takeoverDialog`); Cancel returns to the first run as it was, and a runner that won't stop returns to it saying why.
- **Somewhere else**, in the cloud or on another machine, asks for the address on a page with a form (the only one with a form: it submits to
  `https://app.invalid/connect?address=`, which `form-action` in its CSP allows and nothing else). For who
  has no server yet, the page links to the [hosting guide](../guide/hosting.md) (`HOSTING_GUIDE_URL`, from the repository in `package.json`). The address is
  checked as Settings checks one (`checkCortexAddress`); this computer's own Cortex is refused, as that is the first
  choice. The app then starts the runner, and the usual sign-in page follows.
- **The runner joins the Cortex by itself** (`ownRunner.ts`). Once signed in, the app makes a join code on that Cortex
  with its own session (`POST /api/fleet/join-codes`, with the Cortex's Origin, which owner-only calls need), and an app that can't
  [manage Cortex](cortex.md#who-can-manage-cortex) yet tries again every half minute until it is allowed, past a try that finds no network too (`triesJoiningAgain`). With the code it runs
  `<id>-server connect <url> <code>` from its bundle (`runBundleCommand`) on the runner's home. It reads
  `GET /api/connection` first: already that Cortex's, nothing to do; still connected to this computer's own Cortex, it
  runs `connect stop` first; working for another remote Cortex, it leaves it alone and logs why, as a machine works for
  one board. Use this computer on that Cortex's page goes through the same code, so its dialog says to stop by removing
  the machine on Cortex.
- **The choice is one form.** The two places are radio cards (This computer chosen and marked Recommended) and
  **Continue**, which submits `place` (and `bring`) to `https://app.invalid/choose` (`shellFormChoice`), as the
  address page submits to `connect`. One picture beside the cards (`firstRunPicture.logic.ts`) shows the black hole of
  the [Cortex look](appearance.md#the-cortex-look) and this computer: in the same box for This computer, joined to
  one up in a cloud for Somewhere else. It goes to the card under the
  pointer, else the one with the keyboard's focus, else the chosen one, and shows whether the old boards come in. The page
  runs no script, so CSS does it: `:has()` rules set a few variables in that order (`firstRunPictureCss`) and the
  picture's parts read them, gliding over unless motion is reduced. It is hidden from screen readers, as each card's line
  says the same. Under 44rem it goes under the form.
- **Boards from before Cortex.** When this computer's old board server left its data (`data.sqlite` in
  `brandEnv("HOME")` or `~/.<id>`, `findOldBoard`), This computer's card has a **Bring in my old boards** box, ticked
  at first, and its line says which way it goes: ticked, the boards come in once the owner confirms in Settings;
  not, an empty board and the old folder left as it is. Either way this computer's Cortex starts with that folder as its
  `BOARD_HOME` (`localCortexEnv`); ticked, it then opens Settings › Boards with the window that brings them in, marked as the
  first run's (`OLD_BOARDS_FIRST_RUN_PATH` in contracts: `?from=first-run`), only once that choice has taken this
  computer: every choice clears it first, so a cancelled one doesn't carry over. The owner's click there brings them in
  ([Migrating into Cortex](board-moves.md#migrating-into-cortex)), and, marked, takes the place of the starter board
  while nothing was done on it ([A first run's bring](board-moves.md#a-first-runs-bring)). Bringing boards in is for the
  owner at a page (`ownerOnlyTo`), so the app doesn't ask for it itself.
  **Export the old boards to a file…**, a link in the Somewhere else card, is for a Cortex there: it
  asks where to save, runs `old-boards export` from the bundle (`runBundleCommand`), which reads the folder and changes
  nothing, and shows the file on a page of its own with **Show the file**. The app never runs the old board server.
- **Windows** has no background service, so the first run says this computer's server runs while the app is open. On Linux and a Mac the owner can
  have it [go on without the app](#when-the-app-is-closed), in Settings.
- **The background service.** Where it is installed (Linux, macOS), the choice is handed to it rather than run beside it, as
  two servers on the runner's home would leave Cortex without a runner (`serviceHandover`): This computer runs
  `service cortex on`, and Somewhere else, when the service runs this computer's Cortex, `service cortex off` and
  `service runner on`. The app then attaches to the service's server. A server that [moved here](#switching-from-a-page) is
  the exception: the app shows it at its own address and leaves the service alone.
- **A runner that works for another server.** Before This computer starts anything, the app asks where the runner
  connects (`ownRunner.worksElsewhere`: its API, or `connect status` while it is down). If that is a server other than
  this computer's own Cortex or the Cortex elsewhere being left (a runner joined with `connect` before this version,
  say), Cortex here would start no runner beside it. So a dialog asks first: **Stop and run the server here** runs
  `connect stop` and goes on; **Cancel** changes nothing, as `setup this-machine` refuses then.
- **Changing it.** The tray's **Where the server runs…** shows the first run again, with **Back** to leave it as it
  was; so do **Change…** on the Address row of Settings › Cortex ([below](#switching-from-a-page)) and **Choose where
  the server runs** on Can't reach the server and on the sign-in pages (`showServerChoice`). A new choice first takes
  the runner off the Cortex elsewhere the user leaves (`connect stop`, only when its connection names that Cortex), then
  stops the server the app started, signs the app out of the Cortex it leaves, and starts the new one. The same choice
  again keeps the server running, and the app's handle on it.
- **In dev** (`pnpm desktop`, the sandbox's shell) the setup is always `this-computer`, and the app only attaches
  (`attachOnly`) to the Cortex `pnpm dev` or the sandbox runs, loading its pages from Vite (`brandEnv("DEV_URL")`) for
  hot reload. It never asks where the server runs (`canChoose` is false): **Where the server runs…** is off, the app's
  pages have no **Choose where the server runs**, Settings › Cortex has no **Change…**, and a profile's saved choice is set to that Cortex at start.

When the Cortex the app runs on this computer [moves away](server-moves.md), it stops and tells the app its new
address (`server-moved` from the server's process, `onServerMoved` in `server.ts`). The app checks that address as it
checks one typed in, then switches to it as **Somewhere else** and opens it; an address that doesn't answer shows the
Cortex address page with the error. The service keeps this computer's runner, connected to the new host.

When the background service runs that Cortex, the app is attached to it and isn't the process it would tell. The
service leaves the new address in `server-moved.json` in the runner's data dir (`SERVER_MOVED_FILE`) as it stops
that Cortex. The app looks for it every five seconds while attached, and before it starts this computer's Cortex,
so one closed at the time doesn't start a Cortex of its own on the copy the server left. It follows it as above, then
removes it (`followServiceMove` in `main.ts`).

### Switching from a page

An app that shows a Cortex on another computer isn't told when that one moves, and a link to the new address opens the
browser. So the pages offer two things of the app's own, in place of nothing or of that link:

| Where                                                                        | Button                    | Shown when                                                       |
| ---------------------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------- |
| Settings › Cortex, the Address row                                           | **Change…**               | The app can choose (`canChoose`)                                 |
| The banner over a moved board, in the Settings window too                    | **Switch this app to it** | The app can follow (`canFollow`), and the whole server has moved |

- **Three optional methods of the bridge**, `getServerChoice`, `chooseServer` and `followMovedServer`, which answer only the
  board on screen. A browser and an app from before them keep the link and show no Change…
  (`serverSwitch.logic.ts`), and so does a development shell, whose `getServerChoice` offers neither.
- **The app asks first**, in a dialog of its own that names both addresses, Cancel the default (`moveFollower.ts`). The
  address comes from a page, and it decides which Cortex this computer runs tasks for too. An address that isn't a bare https
  one, a loopback one or the one on screen is refused without a question. One dialog shows at a time, and a
  second click changes nothing.
- **On yes it does what following a move does** (`followMovedServer` in `main.ts`): checks the address, switches as **Somewhere
  else**, and shows the new Cortex's sign-in. An address that doesn't answer shows the Cortex address page with the
  error, and nothing has changed. A runner the move pointed at the new Cortex already stays joined, as a switch takes it only off
  the Cortex being left.
- **Not while the app runs the server itself** (`this-computer`). Leaving would stop that server before its owner finished
  the move or rolled it back, and the app follows it by itself once it is finished.
- **A server that moved to this very computer** runs in its background service, at the address its sign-in was set up for and never on
  loopback. The app reads that address (`serviceCortexUrl`, from `cortex-sign-in.json`) and shows the server as one elsewhere:
  from the button, typed in, or by choosing **This computer**. The switch then leaves the service and the runner inside that
  Cortex as they are, and the app uses that runner (`serviceHolds`). If that server moves away again, the app doesn't follow
  by itself, as it does from This computer: the user types the new address in.
- **Not away from a server this computer runs in the background.** Choosing Somewhere else switches the service's Cortex off, so
  while it runs one that moved here, or one switched on beside a choice of Somewhere else, the app refuses any other address
  and says to move that server or switch it off first (`ownServerProblem`).
- **The whole server, once its move is finished.** `serverMovedTo` in the boards' list, which everyone gets, names the new
  address from **Finish the move** on, while no board runs here (`followAddress`). Before that the owner can still roll back, and
  **Check and finish…** is on the old server, so the link stays. It stays too for a board an older version moved alone, also when the
  server went elsewhere later: the open board's own move must name the same address. The address in the banner's
  words is a link in every case, which opens the browser.
- **Not to a server moved back to a computer's own address** (`local` sign-in, `http://127.0.0.1:<port>`). That address is another
  server on every computer, and the app can't tell whether it is on the right one. So the banner says the address works
  only on that computer, and the app adds to choose **This computer** there, under the tray's **Where the server runs…**: a device
  that may not manage the server has no **Change…** (`backHereHint`).

### Attach or spawn

On start (`apps/desktop/src/server.ts`, `connectServer`) the shell probes the server of the [setup](#where-the-server-runs),
`http://127.0.0.1:<port>/api/health` (4319 for Cortex, 4318 for the runner):

| Answer                                                                                                                                                                                    | Shell does                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Our server's health in the role it wants (`id` matches `BRAND.id`, `role` is that role)                                                                                                   | Attaches. It never stops a server it didn't start                                                                                                                  |
| An older version's board server (`role` `board`, or none)                                                                                                                                 | Fails: the port is in use by an older version of the product's server                                                                                              |
| Something else, our server in the other role included                                                                                                                                     | Fails: the port is used by another application                                                                                                                     |
| Nothing, in dev (`brandEnv("DEV_URL")` set)                                                                                                                                               | Fails: no Cortex answers, and the app only attaches in development; start it with `pnpm desktop` or `pnpm sandbox --desktop`                                       |
| Nothing, with the machine's [background service](fleet.md#the-service) running that part (Linux and macOS: `cortex`, or the runner on its own, as a unit from before the service held both runs it) | Starts the service if it is stopped, waits for its server and attaches. If it doesn't answer, the app says so and how to switch it off, and starts none of its own |
| Nothing                                                                                                                                                                                   | Spawns the server                                                                                                                                                  |

Spawning forks the bundled server (`apps/server/dist/server.mjs`, from `pnpm --filter @repo/server bundle`)
in an Electron `utilityProcess`: for Cortex with `localCortexEnv`'s variables, for the runner with `--runner`. Its
environment is the app's with the setup's variables over it, and a variable the setup leaves unset removed (`withEnv`):
for Cortex, `TOKEN`, and the plain `HOME` and `BIND` unless `CORTEX_HOME` and `CORTEX_BIND` name them. The same bundle,
on a Node of its own, is the headless server for remote machines ([Fleet](fleet.md)). It gets the port through env vars
(and, when packaged, the bundled web dist), plus `NODE_NO_WARNINGS`. Its output goes to `server.log` in the app's logs
folder, each line stamped with the time in ISO UTC by the server (the runner inside Cortex marks its lines `[runner]`;
[logs](fleet.md#logs)). A start that fails keeps the last 40 lines as the reason, which the app's page for this
computer's Cortex shows.

Starts go one at a time (`startLocal` keeps the one under way in `starting`): a second waits for the first, and a switch
of where the server runs, an update install and a quit wait for it too, so two never start on one port and data dir. A
start that finishes after a quit began stops what it started.

A quit that has something to wait for hides the window, waits, then quits with code 0 (`quitAfter` in `main.ts`).
`systemctl stop` and a session's end signal every process of the app, Chromium's GPU process included, and Chromium
restarts that one while the app waits: from a zygote that is gone too, until it gives up and aborts the app. So a quit
first appends `no-zygote`, and `disable-gpu-process-crash-limit` in case the restart still fails. They are set only then,
so a graphics failure while the app runs still ends it. `pnpm --filter @repo/desktop quit-check` (Linux, after
`pnpm desktop:build`) runs the app with a Cortex of its own on a throwaway home, stops it by SIGTERM to its main process,
SIGTERM to all its processes and an ordinary quit, and checks that it and its server end with code 0. It runs with no
display, so the tray and the window's own buttons are left out.

### The server's side

`apps/server/src/run.ts` talks to the shell over `process.parentPort`:

- it posts `{type: "ready", url}` once listening (the shell waits up to 30 seconds), and `{type: "server-moved", url}`
  when a [server move](server-moves.md) took Cortex elsewhere;
- on the message `"shutdown"` it closes the server and database and exits. The shell sends it on quit and
  kills the process after 5 seconds. A clean stop checkpoints the SQLite WAL, which a kill skips on
  Windows.

The one-shot commands the app runs from the bundle (`runBundleCommand`: `connect`, `service …`, `old-boards export`)
are utility processes too, and the parent port would keep each one alive after it finished, until the app's timeout
killed it. So `main.ts` ends every command through `endCommand` (`cli/endCommand.ts`): with a parent port it waits for
stdout and stderr to flush, as the app parses what they print and pipes are asynchronous on Windows, then exits with
the command's code. From a terminal it only sets the exit code, as before. The app's timeouts stay, as a safety net.

An unexpected exit after startup doesn't quit the app. For this computer's Cortex its page says the server stopped, with
**Start it again**; for a runner alone the tray's tooltip says so. Either way the tray's **Restart server** becomes
**Start server (not running)**.

This computer's runner is the one inside its Cortex, or the one the app or the background service runs for a Cortex
elsewhere ([Where the server runs](#where-the-server-runs)).

### Window and tray

- Closing the window hides it to the tray, so agents keep their MCP endpoint. On a Mac a window in full screen leaves that
  first (`hideWindow.ts`), as hiding it there would leave its space behind, black. **Quit** in the tray stops
  an owned server first. The page stays loaded, as pop-ups, the badge and text not yet saved are in it, but
  does [next to nothing](live-sync.md#hidden-pages) until it is shown. That goes for a window that starts in the tray too:
  `paintWhenInitiallyHidden` is off for it, as its page would otherwise count as visible until it had been shown and
  closed once (`ready-to-show` never comes for such a window). What is left is memory: about 300 of the 350 MB is
  what Electron takes for a blank page.
- The tray menu: Open, the board on screen ([Boards on a Cortex](#boards-on-a-cortex)), **Copy MCP URL** (this computer's
  runner's `/mcp`, `http://127.0.0.1:<runner port>/mcp`, whenever one runs here: agents on this computer register it as
  `cortex`, and it passes every call on to Cortex with what only this computer knows, a folder, a session to link or an
  image's path. With no runner here the item reads **Copy the server's MCP URL** and copies Cortex's own `/mcp`, which serves
  all its boards but refuses those. Neither carries a token: an agent of a Cortex elsewhere needs a credential of its
  own; `trayMcpItem` in `shell.logic.ts`), **Where the server runs…** ([the first run](#where-the-server-runs); off in dev), **Tray icon**, **Start at login**
  (packaged only; starts hidden), **Check for updates automatically**, the update item ([updates](#updates)),
  **Restart server**, Quit. Every item has an icon. On Linux Start at login is a
  plain item whose icon is a ticked or empty square, because Qt menus put a real checkbox in a column left of the
  icons; elsewhere it is a checkbox.
  Electron's login items only exist on Windows and macOS, so on Linux the item writes
  (or removes) a desktop entry in the XDG autostart folder, `~/.config/autostart/<id>.desktop`
  (`apps/desktop/src/loginItem.ts`). It runs the AppImage file itself when started from one.
- **Menu icons** are Lucide outlines, inlined in `scripts/build.ts` and rendered to `dist/icons/menu/` in a
  light set (dark ink) and a dark set. `buildTrayMenu` picks the set from `nativeTheme.shouldUseDarkColors`
  (on Windows, `shouldUseDarkColorsForSystemIntegratedUI`) and rebuilds the menu on `nativeTheme` "updated".
  On Linux they travel over dbusmenu: KDE shows them, but a GNOME AppIndicator extension may not, and the
  items work without them. On Linux the set follows the board's light/dark choice too, since that sets
  `themeSource`, so it can differ from the panel's.
- **On a Mac** the icon is a template image (`trayTemplate*.png`, and `trayUnreadTemplate*.png` with a dot cut free of the
  glyph): macOS colours it for its menu bar, and the menu's icons too, so there is no **Tray icon** submenu and
  `app tray` refuses. A click only opens the menu, and the Dock icon opens the window. Electron passes no arguments to a
  Mac's login item, so the app stays hidden when macOS says the item opened it (`wasOpenedAtLogin`, `startupWindow.ts`). The tick of Start at login is read back
  after a click, as macOS may refuse it. Texts of the app and the page that name the tray say "menu bar" there.
- **Tray icon** is a radio submenu: Colour (the default, the app icon), White and Black (the "A" and card bar
  as one solid glyph, `apps/desktop/assets/a-card-mono.svg`, recoloured at build time), so the icon can match
  a panel that draws monochrome icons, like KDE's. There is no "Auto": a shell can't tell what the panel
  looks like. The choice applies at once and is kept in `prefs.json` in the shell's `userData` folder
  (`desktopPrefs.ts`), not in the board's settings. A missing or corrupt file means Colour.
- **Restart server** stops the server the shell runs, starts it again and reloads the window. It is disabled
  when the shell only attached to one it didn't start (`pnpm dev`'s, the background service's, or a sandbox's). While
  it runs the item reads "Restarting server…" and is disabled. If the new server doesn't start, the item becomes
  **Start server (not running)**, which tries again; in dev that attaches again to the Cortex `pnpm dev` or the sandbox
  runs. Quitting mid-restart waits for it, then stops what it started.
- A single-instance lock brings the existing window forward. The dev app is named `<Name> Dev`, so its
  data folders and lock never clash with an installed copy.
- Navigation: URLs on the origin of the server on screen load in the window; `http`, `https`, `mailto` and `t3code` links open in
  the system; anything else is blocked (`decideNavigation` in `shell.logic.ts`). One page of the server's opens in the
  system too: [connecting its GitHub App](cortex.md#with-a-github-app), whose button posts a form to GitHub, which this
  window would turn into a plain link and lose. A server's redirect, which
  will-navigate never sees, is held to the same rule, and a sub-frame's to its srcdoc (`decideRedirect`): a board on
  another computer can't send the window elsewhere.
- A `t3code` link in the board opens as a new window here, and in place in a browser (`linkProps` and `openHref` in
  `apps/web/src/lib/t3Links.ts`). `setWindowOpenHandler` hands it to the system without the page navigating. In place it
  starts a navigation that `will-navigate` has to cancel, which is thought to be what made the page's zoom jump. Use those
  two for any link that may be an app's.

### Right-click menu and spelling

- Electron has no right-click menu of its own, so the window's `context-menu` event opens one (`contextMenuItems` in
  `contextMenu.logic.ts`): on a misspelled word up to five suggestions, or **No suggestions**, and **Add to
  dictionary**; in any text field Undo, Redo, Cut, Copy, Paste and Select all; **Copy** on selected text; **Copy link**
  on a link. Anywhere else there is no menu. In a browser the browser's own menu does all this.
- The board's own menus win: a card, a project or a plan step prevents the browser's menu, and Chromium then sends no
  event. A text field inside one of them must not prevent it (`PlanStepRow.tsx`).
- Chromium does the checking, with a dictionary it downloads from Google's server the first time a language is needed and
  keeps in the profile. Without a connection then, words just aren't marked. The words themselves are checked on this
  computer.
- **Languages** come from the system's (`spellCheckLanguages.logic.ts`), each start, as Electron itself goes by the app's
  locale and may give American English. English of a region with no dictionary is checked as British, as for New
  Zealand, or as American where it is spelled that way, as in the Philippines. Electron keeps the list in the profile, so
  the app notes in `prefs.json` what it left there: a list it didn't leave, and that Electron doesn't start with, is left
  alone. A Mac picks its own.
- Which fields are checked is the page's side ([style reference](../reference/style.md#5-key-class-strings-quick-copy)).
- In the rich editor the menu's **Redo** is always grey, as the editor keeps its own history; Ctrl+Y works, and so does the
  menu's Undo.

### When the window crashes

The page runs in a process of its own, so it can die while the app goes on, which would leave a blank window
(`windowRecovery.ts`, its rules in `windowRecovery.logic.ts`).

- **A crash reloads the window** to what it showed: the board at the same address, or the app's own page. Text that
  wasn't saved is lost. A clean exit, and anything while the app quits, is ignored.
- **At most twice in 60 seconds**, so a page that crashes as it loads doesn't reload forever. The next crash asks in a
  native dialog instead: **Reload**, which starts the count again, or **Open log folder**, after which it asks again, as
  the window is still blank. In the tray it waits until the window is opened. A page loaded some other way
  (Restart server, say) drops the question.
- **A window that stops responding** asks **Wait** (the default) or **Reload**, and the question goes when the page
  recovers. Chromium reports it once input has gone unanswered for 15 seconds, and the app then asks at once. One that
  was hidden meanwhile gets 10 seconds after it is shown. After Wait it asks again in a minute. Reload kills the page's process,
  as `forcefullyCrashRenderer` left a looping page running for many seconds on Linux; that doesn't count as a crash.
- **`window.log`**, in the app's logs folder beside `server.log`, gets a line for each: the time, the reason, the exit
  code and the page's origin, never its whole address (`windowLog.ts`). Past 1 MB the older half goes.

### How long a start takes

Each start of the app adds one line to **`start.log`**, beside `window.log`: when each stage was reached, in milliseconds
since the app's process began (`startLog.logic.ts`). It holds times only, no address, name or token.

```text
start: server answered 926 ms, signed in 934 ms, page loaded 1311 ms, boards 1397 ms, tasks 1669 ms, first cards 2454 ms
```

- The app itself knows the first two. The page reports the rest through the bridge (`reportStart`, `lib/startReport.ts`)
  two seconds after its first cards are drawn. `boards` and `tasks` are when those answers had arrived, in whichever order.
  `first cards` is left out when the window drew no frame within ten seconds, as one hidden meanwhile doesn't.
- A start that was quit before its board showed, or whose board couldn't be read, leaves no line.
- A start that ends on one of the app's own pages says so instead: it couldn't reach the server, asked to sign in, or the
  server didn't start.
- **Few requests in a row.** `askCortex` (`boardServers.ts`) asks `GET /api/session`, whose answer also says the server is
  up. Only when that isn't a clear yes does it ask `/api/health`, to tell a server that can't be reached, or isn't a
  Cortex, from one that wants a sign-in. The page then asks for its tasks before its script has loaded
  ([live sync](live-sync.md#the-first-load)).
- `Server-Timing` on `/api/board` and `/api/boards` says how long the server took to read them, in the browser's
  network tools.

`pnpm --filter @repo/desktop start-timing` measures it, with what it showed in
[architecture](../architecture.md#starting-the-app).

### Notifications and badges

Only the board on screen is heard: a switch clears the badge and closes the last board's pop-ups (`forgetBoardSignals`),
and a message from any other page is ignored, also while the window is hidden in the tray. The page asks the shell,
through `window.desktopBridge`, to show an OS notification (`notify`) and to show the
unread count (`setBadge`); clicks come back through `onNotificationClick`. The main process checks the
sender's origin and validates both payloads (`parseDesktopNotification`, `parseDesktopBadge`) before acting.
On Windows the taskbar count is an overlay image the page draws; elsewhere it is `app.setBadgeCount`. The tray
icon swaps to a red-dot variant of the chosen style while anything is unread (on a Mac, to the one with a dot). What produces notifications and when they pop up is
in [notifications](notifications.md).

### Title bar

The window is frameless with the native controls painted over the page (`titleBarOverlay`, 40px,
`titleBar.ts`): at the end of the top bar on Windows and Linux, and on a Mac the traffic lights, at its start.

- The web app detects it with `navigator.windowControlsOverlay` and sets a `.wco` class on `<html>`
  (`apps/web/src/lib/windowControlsOverlay.ts`). CSS uses it to size the top bars and keep content clear of
  the controls (`--workspace-native-controls-inset`).
- The app may be newer than the Cortex it shows, whose page then knows nothing of controls at the start. The web app's HTML says
  that it does (`WINDOW_CONTROLS_META`); on a Mac, over a page without it the shell reserves a strip above the web app itself, with
  a style of its own (`titleBarStrip.ts`).
- With the controls at the window's start, as on a Mac, `<html>` also gets `.wco-start`, and the inset is for what stands
  at the start: the sidebar's name and button, or the top bar when the sidebar is hidden or a sheet. The sidebar shrunk to
  icons is as wide as the lights there, with its button below them. A Mac's full screen has no lights, so neither class is set.
- Top bars carry `.drag-region`; buttons and inputs inside them opt out of dragging. Popups portalled out of a
  top bar miss that rule, and drag hit-testing ignores z-index, so a popup overlapping a bar must opt out itself
  with `[-webkit-app-region:no-drag]` (the menu and popover primitives do).
- A press on a drag region goes to the window manager and never reaches the page, so it can't close anything. The board's
  bar is therefore none while its filter field is open (`BoardHeader`): a press beside the field closes it, and the bar
  drags the window again after that. Browser checks can't show this; it takes real pointer input on the shell.
- The Settings and Stats windows (`AppRouteModal`) are not drag regions. Their viewport starts below the title bar
  overlay, so the window's close button stays clear of the native controls, and full screen (below `sm`) their
  header pads past them instead. So do the offline and archived banners (`BANNER_ROOM`), which stand above the top bar.
- The web app reports its theme through `window.desktopBridge.setTheme` (`DesktopBridge` in
  `packages/contracts/src/desktop.ts`, exposed by `preload.ts`). The main process checks the sender's
  origin, sets `nativeTheme` and recolours the overlay. It also sends the theme's background as `#rrggbb` through
  `setBackgroundColor` (optional on the bridge, as older shells lack it), which the shell paints the window and the
  overlay with instead of its default ([appearance.md](appearance.md)). In a plain browser `desktopBridge` is absent.

### Boards on a Cortex

The app shows one board at a time, of the one [Cortex](cortex.md) it runs or was given: this computer's, or one
elsewhere. The choice is in the tray, in a submenu named after the board on screen (Settings had it too, until the board switcher
in the sidebar did the same). It lists Cortex's boards from its `GET /api/boards` (`readBoards` in `boardServers.ts`),
archived ones left out but for the one on screen. When it can't list them a line says why: Not connected (no address
yet), Not signed in (in the tray, **Sign in to the server…**), or Can't be reached. **Look again** reads the list again,
and the app reads it every two minutes by itself.

- **The address.** One Cortex, saved in `prefs.json` as an origin (`cortexUrl`) by the first run: this computer's
  (`localCortexUrl`), or the address given for one elsewhere once `/api/health` said it is a Cortex
  (`checkCortexAddress`, `healthVerdict` in `boards.logic.ts`). `parseCortexAddress` (contracts) takes `https`, and
  plain `http` only on this computer, for a sandbox. A hand-edited address that it wouldn't give is dropped at start.
  Only the first run changes it, or a yes to the app's own dialog when a page says
  [the server moved](#switching-from-a-page). Settings' **Cortex** row shows Signed in / Not signed in / Can't be
  reached and signs in; it is hidden while there is no address.
- **What is remembered.** The board on screen (`shown`: `{board}`, null for Cortex's default board) is kept in
  `prefs.json` and opened again at start. A choice saved by an older version, with `server: "local"`, reads as the
  default board.
- **Which board a page is.** Its address has the board's [name](boards.md#addresses), and the app goes by the id, so the page
  says it as it loads (`boardShown`), and `choiceOfUrl` keeps to that until another page loads, also when a rename changes the name in the open page's
  address. Until then, or with an
  older server's page, an id in the address is taken as it is. For an app from before `boardShown`, which reads the address
  alone, the page puts the id back in it (`idStaysInAddress` in `boardAddress.ts`).
- **The bridge follows the switch.** Every IPC message is checked against the board on screen
  (`fromBoardOnScreen`: the top frame, Cortex's origin, not one of the app's own pages), and navigation against
  its origin.
- **The runner's token never leaves this computer.** It is sent only to this computer's runner (`localFetch`); Cortex
  is called with the app's session cookie (`cortexFetch`) or nothing.
- **Another version.** A Cortex page may be newer or older than the app. The new bridge methods are optional, the web
  app shows the board rows only when the shell has all of them (`boardsBridgeOf`), and `DesktopBoards` drops what a
  newer shell adds.
- **No copy of a Cortex board is kept.** When it can't be reached the app shows [Can't reach the server](#the-apps-own-pages);
  a board already open stays on screen, read only, as a board does when its server goes away.

### Signing in to Cortex

The app signs in through the system browser, where passkeys work, rather than in its own window, where they aren't
reliable on Linux ([ADR 0036](../decisions/0036-the-desktop-app-signs-in-through-the-browser.md); Cortex's side is in
[Cortex](cortex.md#the-desktop-app)).

1. `cortexSignIn.ts` makes a secret and a state, listens on `127.0.0.1` on a free port, and opens the browser at
   Cortex's `/auth/app` with the secret's hash, the state, the port and the computer's name.
2. The browser signs in as usual if it isn't, then asks **Let the desktop app on this computer sign in?**
3. On yes, Cortex sends the browser to `http://127.0.0.1:<port>/` with a code good for a minute, once. The listener
   checks the state, answers the browser with a page saying it can close, and trades the code and the secret at
   `/auth/app/token` for a session cookie, which it sets in the app's own window (`session.cookies.set`). It trades one code
   at a time: a second answer meanwhile (a reload, a second tab) gets a page saying it is signing in already.

While it waits the app shows its own page, Continue in your browser, with Open the browser again and Cancel; it
gives up after ten minutes (The sign-in took too long). Cancelled in the browser, it says so. The session is a device
of its own on Cortex ("<app> app on <computer>"), good for 90 days and signed out like any other on the Sign-in & devices page; signing out
in the app revokes it there. Cortex's own sign-in pages never load in the app's window: `cortexAuthPage` catches them
and shows the app's sign-in page instead.

### The app's own pages

Pages the app shows instead of a board (`shellPage.logic.ts`): the first run's Where should the server run? (a form of
three radio cards of one short line each, This computer chosen and marked Recommended, with its picture; with old
boards, This computer's Bring in my old boards box and **Export the old boards to a file…** in the other two; wider
than the other pages, which keep one narrow card) and its
address page (which says "After sign-in, this computer will run tasks for this server. If another device manages it, allow this app there
first.", since connecting joins this
computer's runner to it), Starting the server, The server on this computer isn't running (**Start it again**, **Choose where the
server runs**, **Open log folder**), Can't reach the server (**Try again**, **Choose where the server runs**, and the
error), the old boards' export, and the sign-in pages above (Sign in to `<host>`). They say "the server", never Cortex,
as the first run does, and an empty line is left out. **Choose where the server runs** is left out in dev
(`canChoose`). They are `data:` URLs without script: each button is a link to
`https://app.invalid/<action>`, which the window catches while one of these pages is on screen (`shellActionOf`) and
nowhere else. A Cortex page that fails to load shows Can't reach the server too. They take the default theme's colours from
`STANDALONE_PAGE_TOKENS_CSS` in contracts and have the [Cortex look](appearance.md#the-cortex-look), as the server's
sign-in pages do: the logo and the product's name (`brandLine`), the stars, and the black hole above the card, except on
the first run, whose picture has it. The page the app answers the browser with after a sign-in (`answerPage` in
`cortexSignIn.ts`) looks the same. Filled buttons and tags take the message
action pair, which stays readable in dark, where white on the accent doesn't.

### Use this computer

[The Cortex page](fleet.md#the-cortex-page) has a line above its map and list, **Run agents on this computer too?** with
**Use this computer** (`fleet/thisComputer.tsx`), only in a desktop app new enough to have its two bridge methods. It makes this computer a runner of that Cortex in one click:

1. The page makes a join code on Cortex ([Fleet](fleet.md#joining-with-a-code)) and hands it to the app
   (`useThisComputer`). The app accepts it only from the Cortex page on screen.
2. The app asks in a native dialog that names the Cortex ("Let cortex.example.com run tasks on this computer?"), Cancel
   the default. A page can't answer it, and one dialog shows at a time.
3. On yes, it joins this computer's runner (`ownRunner.ts`) to the app's saved Cortex address (never one the page
   gives) with the code.

The line says where this computer stands (`thisComputerView`): not one of Cortex's machines yet; joining, until Cortex
lists it; running agents for another Cortex, which it names, with the command that ends that, as a machine serves one; or
its runner isn't running, with **Look again**. It goes once this computer is one of the machines, which carries the badge
**This computer**. A code the user declined or
that failed is cancelled at once. The join survives a restart: it is the runner's `connection.json` and the runner
setting left on.

### When the app is closed

Quitting the app stops the server it started, so the computer is offline and, when it runs Cortex, so is the board. **Keep this
computer connected when the app is closed** hands that server to the
[background service](fleet.md#the-service), and back
([ADR 0058](../decisions/0058-one-switch-moves-this-computer-between-the-app-and-the-service.md)). It is a section of its own,
**This computer**, on this computer's page among the machines (`KeepConnectedSection.tsx`). The first run doesn't ask for it: where the server
runs, and what becomes of the old boards, is enough for one page. It isn't
one of the machine's settings, which are the board's: the app answers it, also while Cortex restarts.

- **The same machine.** The app and the service run on the same folders, ports and settings, and the machine's id, credential,
  folders and tasks are in there. Nothing joins or is copied, and the machine is listed once.
- **The same programs.** An app opened from Finder or at login has only macOS's own folders on its PATH. A server it starts on a Mac
  therefore takes that of the user's terminal first (`takeUserPath`), and switching on writes the same one into the service
  (`userPath`). It is what an interactive login shell has, as for the [install script](fleet.md#installing-a-runner), so `.zprofile` and
  `.zshrc` count. Both find the same agent CLIs and `gh`.
- **Where it is offered** (`keepConnectedDeps.offered` in `main.ts`): Linux with systemd and a Mac, in a packaged release for a
  processor that has a server release. Anywhere else the page has no section.
- **On is what the service does.** There is no setting: it is on when the installed service runs the part the app would
  (`serviceRuns`), whoever installed it.

Turning it on asks once, in a dialog of the app's own (`askInDialog`), as the page may be a Cortex elsewhere. Then the page shows
the stage (`DesktopKeepConnected.change`):

| Stage         | On                                                                                                  | Off                                                    |
| ------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `downloading` | Puts the server release of the app's version in place, unless that or a newer one is there already  | -                                                      |
| `waiting`     | Holds new work off this computer's runner and waits until nothing runs, with how much and **Cancel** | The same                                               |
| `switching`   | Stops the app's server, starts the service with that part and attaches to it                        | Stops the service and, once it is gone, starts the app's |

- **Waiting** asks the runner every 2 seconds with [`PUT /api/hold`](fleet.md#holding-new-work), and, where Cortex is here, Cortex
  itself with `GET /api/cortex-busy`: `work`, what an update of Cortex waits for, as Cortex merges and looks after pull requests by itself
  and work may be on its way to the runner; and `busy` (`CortexUpdater.busy`), such as boards being brought in. A server move, which its
  owner has to finish, and an update of Cortex aren't waited for (`passes: false`): the switch fails with the reason, before the download
  and with nothing held. Nor is an update of the runner by itself (`updating` in the runner's answer). It goes on after two looks in a row that find nothing, and looks once
  more when it has its turn, right before anything stops (`keepConnected.ts`). Another choice of where the server runs, an update
  of the app and a quit cancel it too; once servers are being stopped, a quit waits for the end.
- **A failure puts back what was.** The app's own server starts again, or the service does, and the page says why (`failed`)
  until the next try. When what ran before doesn't start again either (`failed.stopped`), the page says that this computer's server
  isn't running, with both reasons, and to open the app again. A pop-up says it when that happens, or when the window is hidden.
- **A refusal** (`refusal`) switches the switch off to clicks, with the reason: a service for another folder, which is another
  machine, or another Cortex, whichever way it is switched; one whose runner listens on another port than the app asks, as the app couldn't tell what runs there; one that runs another part; an update of Cortex under way; data that a newer version used, as the service updates itself
  and may be ahead of the app; or a server on the port that neither the app nor the service started.
- **The app's own server refuses newer data** too (`refuseNewerData`), for an app opened after the service was removed by hand.
- **Logging out.** systemd ends a user's services when they log out unless linger is on. The service turns it on where that needs
  no password (`loginctl --no-ask-password`, so the system shows no dialog of its own). Else the switch works, and the page says it stays connected until you log out, with the command to run
  (`lingerCommand`). On a Mac the service always stops at logout and starts at the next login: the page and the dialog say so
  (`untilLogout`), and there is no command.
- **Switched off outside the app**, with `<id>-server service … off` say: the app, attached to it, looks every 5 seconds
  (`createServiceWatch`) and starts its own server once the service's no longer answers.

What is done to the service, and how it is undone, is the bundle's `keep-connected` command
([fleet.md](fleet.md#the-apps-switch)); the app only says when. The page reaches the app through three optional methods of the bridge,
`getKeepConnected`, `setKeepConnected` and `cancelKeepConnected`, which answer only the board on screen. It asks once a second while
something changes and every 3 seconds otherwise.

**Trying the page.** A sandbox has no service and may not touch this computer's, so its shell shows no switch unless
`brandEnv("KEEP_CONNECTED_DEMO")` is set: then it is the real switch over a made-up computer (`keepConnectedDemo.ts`), as in
`<PREFIX>_KEEP_CONNECTED_DEMO=1 pnpm sandbox --desktop`. Instead of `1`, a comma-separated list says what goes otherwise: `busy`
(the two tasks never finish), `bringing` (nor does Cortex bringing boards in), `fails`, `stopped` (fails, and no server starts again), `refused`, `until-logout`, `elsewhere` (Cortex isn't here) and `asks` (shows the dialog).

### Commands from a terminal

The `app` commands of [the command line](cli.md#the-desktop-app) control the app that runs on the same computer. They come in
over a Unix socket, `app.sock` in `~/.<id>-app`, or a named pipe on Windows, whose name is in `~/.<id>-app/pipe`. Why it is safe and
what it may never take is in [ADR 0062](../decisions/0062-the-desktop-app-takes-commands-on-a-socket-of-the-user.md).

| Shell | Folder |
| --- | --- |
| The installed app | `~/.<id>-app` |
| `pnpm desktop` | `~/.<id>-app-dev` |
| A sandbox's | `<sandbox home>/app` |

- **The way in** (`controlSocket.ts`): the app makes the folder with mode 0700, or closes one that is open to others. A folder that is a link or
  another user's, or a socket on which another app answers, means no commands: a line in the log says why, and the app runs on. A socket nothing
  answers on was left by a crash and is replaced. A caller has 5 seconds to send its one line, and 16 can be connected at once.
- **What is asked** is checked with `AppRequest` (contracts) before anything else sees it.
- **What is done** (`appCommands.ts`) is what the tray and Settings do, through the same functions.
- **`app show`** reads the boards again first, with the app's own session, so it needs the app to be signed in. It doesn't load a board that is on
  screen already, which would close what is open there. For another board it asks the page whether something there isn't saved, and refuses if so,
  or if the page doesn't answer (a server from before that question never does). Then it loads the board at once and waits up to 20 seconds
  for that load (`pageLoad.ts`): one that fails, is replaced by another or takes longer is a refusal that says so. One whose page hasn't come
  by then is called off, and the window stays on the page it had.
- **While the next board loads** the page that said it can go takes no input (`blockInput.ts`), so nothing is typed that would go with it. The app
  tells it to `stay` when the board doesn't come, and it goes on by itself after 30 seconds without a word (`leaving.logic.ts`).
- **On screen** is only a board whose page has loaded (`onPage` in `main.ts`), not the one that was last asked for (`shown`, which Retry
  opens). A second `app show` of a board that is still loading waits for the same load, and one of another board is refused until it is there.
- **While the server is being chosen** (the first run, its address form, a choice under way) `app show` is refused, as it would take that page and
  what is typed there away.
- **What isn't saved** is known by `apps/web/src/lib/drafts.ts`. Every dialog counts while it is open, as do the theme editor and the editors in
  Settings. Any other field that keeps text until it is saved says so with `useHoldsDraft`, which a new one has to do too. What outlives
  the field it was typed in, such as a new step that waits to be sent or was refused, is held by its store (`holdDraftsOf`). A save on its way counts too: a mutation
  by itself, any other one with `holdDraftUntil`.
- **`app update`** checks and waits up to 25 seconds for the answer. Once an update is ready it shows the window and asks in a native
  dialog, one at a time, and answers the command without waiting for it. Only a yes there installs, and only the version it named.
- **The theme and the look** are in the page's `localStorage`, so the app asks its page over the bridge (`pageAsk.ts`, `onAppearanceAsk`), which
  has 5 seconds. An ask for a page that is still loading
  waits in the preload (`appearanceAsks.logic.ts`), one that went to the page before it is sent again, and either is dropped once that time is over, so nothing changes after the command
  said that nothing did. The page (`appearanceAsk.ts`) checks a change as Settings does, saves it with the same functions, and
  answers how things are now. Which side is on screen is the app's to say (`nativeTheme`): the page still sees the side it had forced for a
  moment after it goes back to the system's. One part of a change that is refused leaves all of it undone.
- **With a page of the app's own on screen** (the first run, signing in, a server that can't be reached) there is no look to change, and the
  command says so.

To try them on a sandbox's app, set `brandEnv("APP_HOME")` to `<sandbox home>/app`:
`<PREFIX>_APP_HOME=/tmp/<id>-sandbox-<checkout>/app pnpm --filter @repo/cli start app status`.

### Updates

The packaged app updates itself from the project's GitHub releases (`apps/desktop/src/updater.ts`). It checks, downloads
in the background, and installs only when you click **Restart to update**. The Cortex it runs is updated with it, so that
one never asks for new versions: its page in Settings shows the app's check instead ([Cortex](cortex.md#new-versions)).

- **Modes** (`updateMode` in `shell.logic.ts`). The Windows installer and the AppImage **self-update** with
  electron-updater (`NsisUpdater` / `AppImageUpdater`, built explicitly: electron-updater's own pick would use the
  pkexec-based .deb/.rpm/pacman updaters). The .deb, .rpm, tarball, the Arch packages and the Mac app are **notice-only**: the
  shell reads the latest release's `latest-linux.yml`, on a Mac `latest-mac.yml` (`noticeFeedFile`; where `resources/app-update.yml` points, `noticeFeedUrl`), compares its version with `BRAND.version` and says a newer
  one is out, with "update with pacman -Syu" for the Arch packages (running from `/opt/<id>/` with pacman installed and no `resources/package-type`, or the Insiders package's `pacman-insiders` one) and "download it from the release page" for the rest. Nothing writes over a package manager's files, and macOS lets only an app
  signed with a certificate replace itself.
  Updates are **disabled** in dev builds, the sandbox shell and builds from source (the committed version, `0.0.0`, or
  anything that isn't `MAJOR.MINOR.PATCH` or `MAJOR.MINOR.PATCH-rc.N`), and nothing touches the network then.
  Versions compare as semver (`isNewerVersion`): `1.5.0-rc.2` after `-rc.1`, `1.5.0` after both.
- **Feed.** `package.ts` gives electron-builder a `github` publish config with the owner and repo from the root
  `package.json` `repository` (`BRAND_REPOSITORY`), so it writes `resources/app-update.yml` and the `latest*.yml`
  feed; it never publishes. CI uploads the feed last ([releases](releases.md#the-workflow)).
- **When.** 15 seconds after start, then hourly, while **Check for updates automatically** is on (`autoCheckUpdates`
  in `prefs.json`, default on). **Check now** works either way. `autoDownload` is on and `autoInstallOnAppQuit` off,
  so a quit (Windows shutting down, say) never starts an installer. A check that fails is quiet: a 404 (the release's
  files still uploading) or no network reads "Couldn't reach GitHub…" in Settings and is tried again within the hour.
- **State.** One `DesktopUpdateState` (contracts): `mode`, `status` (`idle`, `checking`, `up-to-date`, `downloading`
  with `percent`, `ready`, `installing`, `available`, `error`), the new `version`, `checkedAt`, `error`. `reduceUpdate`
  moves it; a ready update survives later checks and errors, and so does a version a notice-only install knows of.
- **Installing** (`installUpdate` in `main.ts`). The state goes to `installing`, the shell waits for a server restart
  in flight, stops the server it owns (gracefully: the WAL checkpoint) and calls `quitAndInstall(true, true)`: the
  per-user NSIS installer runs silently with no admin prompt and starts the new version; the AppImage replaces its
  file (named for the new version) and relaunches; Start at login is pointed at the new file when the app starts. A quit while the server stops for an install waits for it. An attached server isn't ours and stays up, and the app keeps it. A start under way finishes first. If the installer can't start, the state goes back
  to `ready` with the error, the server starts again and the window reloads. **Restart server** is disabled meanwhile.
- **Where it shows.** The **tray** has **Check for updates automatically** (under Start at login, a square icon on
  Linux) and one update item that follows the state (`updateMenuItem`): Check for updates, Checking…, Downloading vX…
  n%, Restart to update to vX, vX available: release notes, or a disabled "Updates off in dev builds". An **OS
  notification** says once per version (`notifiedUpdate` in `prefs.json`) that an update is ready, or available on a
  notice-only install; clicking it opens Settings → General → **Desktop app** through `onNotificationClick` with
  `settingsTarget`. That **Settings** section shows the version, the status and the matching button, and the same
  auto-check switch ([board layout](board-layout.md#the-settings-page)). While an update is ready, a **Restart to
  update** pill sits in the title bar just left of the native controls (`components/desktop/UpdatePill.tsx`, mounted
  once in `AppShell`); it sets `--title-bar-pill-space`, which `--workspace-native-controls-inset` adds, so whichever
  top bar is at the right edge makes room.
- **Bridge.** `getUpdateState`, `onUpdateState`, `checkForUpdates`, `installUpdate`, `setAutoCheckUpdates`,
  `setInsiders`, `openReleaseNotes`, all optional on `DesktopBridge` (a page can be newer than its shell). The main process checks
  the sender like every other channel; the page reads state through `useDesktopUpdate`, which validates it.
- **Trying it.** `pnpm desktop:package AppImage tar.gz` with the root `package.json` version set to a release date
  builds an app that checks; `brandEnv("UPDATE_FEED_URL")` set to a URL while packaging (test builds only, see
  `package.ts`) points it at a `generic` feed you serve yourself, with a newer build's AppImage and `latest-linux.yml`.

### Insiders

**Get Insiders updates** in Settings → General → Desktop app (`insiders` in `prefs.json`, default off) makes the app take
[Insiders pre-releases](releases.md#insiders-pre-releases) (`v1.5.0-rc.1`) as well as releases. Off, nothing
differs from the above.

- **Finding the release.** `releases/latest` and electron-updater's GitHub feed never name a pre-release, and with
  `allowPrerelease` the GitHub feed won't move an `-rc.N` install on to the release that follows it (`rc` isn't a
  channel it knows, so it waits for another rc). So `allowPrerelease` stays off, and with Insiders on each check first
  lists the repo's releases (`fetchGitHubReleases`, 30 of them) and takes the newest, pre-releases included
  (`parseGitHubReleases(…, true)[0]`, drafts never). A self-updating install points electron-updater at that
  release's folder as a `generic` feed (`setFeedURL`, `releaseDownloadUrl`, `useMultipleRangeRequest: false` as the
  GitHub provider sets), and back at `app-update.yml`'s GitHub feed once Insiders is turned off (`Updater.pointEngine`).
  A notice-only install reads that release's `latest-linux.yml` (`latest-mac.yml`) instead of the latest one's. A test build with its own
  `generic` feed (`appUpdateRepo` null) is left on it.
- **Switching.** `setInsiders` saves the pref and checks again. Turning it off drops a pre-release that is on offer,
  downloading or downloaded (`reduceUpdate`), so it never installs, and the reducer ignores a pre-release found or
  downloaded while it's off. It never goes back a version (`allowDowngrade` is off): an install on an rc stays there
  until a normal release passes it. The switch's text says so, and that a pre-release runs on the real board's data.
- **pacman decides on Arch.** pacman serves whichever package is installed, so on a pacman install
  (`noticeVia` = pacman) the package decides (`insidersChoice`): `aboard-insiders` marks itself with
  `resources/package-type` = `pacman-insiders` (`INSIDERS_PACKAGE_TYPE`) and reads as on, `aboard` as off, whatever
  the pref. The state says so (`insidersFrom: "package"`), and Settings shows the switch read-only with the
  `sudo pacman -S` line for the other package ([releases](releases.md#the-pacman-repo)).
- **Release notes** list pre-releases only while Insiders is on: `ReleaseFeed` keeps GitHub's answer and filters it
  on every list, so switching needs no new request.
- **Where it shows.** The Settings row, and a **Pre-release** badge beside a pre-release version. Not in the tray: a
  rare, deliberate choice belongs next to the text that explains what it risks.

### The cache after an update

Every version is served from the same URL, so a cached `index.html` from the old version would load the old bundles
until Ctrl+R. The server sends `no-cache` on its pages ([architecture](../architecture.md)), but a release from
before that left copies with no `Cache-Control`, which Chromium reuses for hours without asking. So on the first
start of any other version (`shouldClearCache` in `shell.logic.ts`: a fresh profile, an update or a downgrade, in every
build, dev and sandbox too) `main.ts` clears the session's HTTP cache before it connects to the server, since a window
can open as soon as it has, then records the version as `cacheVersion` in `prefs.json`. It is kept apart from
`lastSeenVersion`, which only builds with updates record. A failed clear is logged, startup goes on, and the next start
tries again.

### Release notes

After an update, the first launch on the new version opens a **release notes dialog** with every release since the
version last seen. The same dialog opens any time from Settings → General → Desktop app → **Release notes** as the whole history.

- **When it opens** (`pendingWhatsNew` in `shell.logic.ts`, at start in `main.ts`). The shell keeps `lastSeenVersion`
  in `prefs.json`. On the first launch of a newer version, with `showReleaseNotes` on (default), the releases after
  `lastSeenVersion` up to the running one are new, on every desktop install, self-updating or not. A fresh install
  (no `lastSeenVersion`, which includes an install from before release notes), a downgrade, or an update with the
  notes off only records the running version and shows nothing. Builds whose updates are off (dev, sandbox, from
  source) neither show nor record. Closing the dialog (`dismissWhatsNew`) sets `lastSeenVersion` to the running
  version (`dismissedPrefs`); its **Don't show after updates** box also turns `showReleaseNotes` off, as does the **Show release notes
  after updating** switch in Settings.
- **Where the notes come from** (`apps/desktop/src/releases.ts`). The shell reads
  `api.github.com/repos/<owner>/<repo>/releases` (`BRAND_REPOSITORY`) with `net.fetch` and a 20-second timeout, the
  first time the page asks, and keeps the list for the run; a failure isn't kept, so opening the dialog again retries.
  `parseGitHubReleases` (contracts, `releases.ts`, which Cortex's own check shares) checks each entry (`GitHubApiRelease` in contracts) and drops drafts, the `pacman` release,
  any tag that isn't `vX.Y.Z` or `vX.Y.Z-rc.N`, and pre-releases unless [Insiders](#insiders) is on; releases newer
  than the running version are left out. Each body is
  split with `splitReleaseNotes` (contracts) at `## Details`, or `## What's Changed` in releases from before the format
  ([releases](releases.md#release-notes)). Unauthenticated, GitHub allows 60 requests an hour per address; one per
  run is far below that, and a 403 says so.
- **The dialog** (`components/desktop/ReleaseNotesDialog.tsx`, mounted once in `AppShell` by `ReleaseNotesHost`,
  driven by `useDialogs().releaseNotes`). Versions on the left, the selected release on the right: its Highlights
  through `Markdown` (images off), split at their `###` headings (`highlightSections`) so New, Improved and Fixed
  show as green, blue and amber pills (other headings stay plain), then a folded **Details** with the generated list. After an update the list puts
  "New since vX" (each with a dot) above "Earlier" and opens on the newest; from Settings it opens on the running
  version. A release with no Highlights says so and opens its Details. Below `sm` the list is a strip above the notes.
  If GitHub can't be reached the dialog says why, offers **Try again**, and **View on GitHub** opens the releases page
  instead; closing it then leaves the version unseen (`closeAction`), so the notes open again on the next launch.
- **Bridge.** `getWhatsNew` (`DesktopWhatsNew`: the running version, `since`, `showReleaseNotes`), `listReleases`
  (`DesktopReleaseList`), `dismissWhatsNew(stopShowing)` and `setShowReleaseNotes`, all optional, so the page shows
  neither the dialog nor its Settings rows in a shell from before them. `useReleaseNotes` asks once per page load and
  validates what comes back. The tray's "vX available: release notes" item and the notice-only **Release notes**
  button still open the GitHub page (`openReleaseNotes`).
- **Trying it.** A sandbox shell honours `brandEnv("WHATS_NEW_SINCE")`: `<PREFIX>_WHATS_NEW_SINCE=0.9.0 pnpm sandbox
--desktop` opens the dialog as if updated from v0.9.0, with the real releases from GitHub. It is read only when
  the shell is a sandbox shell.

### Building and packaging

- `scripts/build.ts`: esbuild bundles `src/main.ts` (ESM) and `src/preload.ts` (CJS, since the preload is
  sandboxed), and rasterises the favicon into window and tray icons, the mono logo into the white and black ones and a Mac's template images, and the menu icons. The Mac app's own icon
  (`icon-mac.png`) has the margins macOS wants.
- `scripts/launch.ts`: builds, then runs Electron. `--dev` points the window at Vite (5317).
- `scripts/package.ts`: electron-builder, into `apps/desktop/release/`, for the OS it runs on: the NSIS
  installer on Windows; AppImage, .deb, .rpm (needs rpmbuild) and a tarball on Linux; a .dmg and a .zip for Apple silicon
  on a Mac. Name targets to build
  only those: `pnpm desktop:package tar.gz`. App id, product name, executable and file names all come from
  `BRAND`. The server bundle and the web dist ship as extra resources, and the license and `NOTICE` sit beside
  the executable (on a Mac in `Resources`, as a signed app may have no other files there). On Linux the window's app id is `<id>.desktop`, so docks match it to the menu entry. Electron
  fuses turn off run-as-node, `NODE_OPTIONS` and inspect flags. Releases run it in CI
  ([releases.md](releases.md)).
- **Signing on a Mac.** Apple silicon runs nothing unsigned, so without a certificate the app is signed ad hoc, after the fuses are
  set. macOS then holds a copy downloaded with a browser until the user allows it
  ([install](../guide/install.md#on-a-mac)); one built here, or fetched with `curl`, opens at once. With a certificate in the
  environment it is signed and notarized instead ([releases](releases.md#signing-the-mac-app)).
- **Cookies on a Mac** are encrypted (the `enableCookieEncryption` fuse) only in a build signed with a certificate. The key is
  in the keychain, which knows an ad-hoc app by its exact build: after each update macOS asked for the user's password, and until
  it was given no request of the app went out, so it said it couldn't reach the server. Without it the cookies, the sign-in to
  Cortex among them, are in a file only the user can read, like the runner's credential. A build that encrypts takes
  over the ones from before.
- **Trying the packaged app** beside a real one: build it from a copy of the repo with another `name` and `displayName` in the
  root `package.json`, other default ports in `packages/contracts/src/desktop.ts` and a throwaway `HOME`. The data folders, the profile and the
  service's label all follow the name. With another `HOME`, a build that encrypts cookies finds no keychain and waits for one.

`pnpm desktop` runs `pnpm dev` (this computer's Cortex on 4319 with its runner inside, and Vite on 5317) and the shell
together; the shell waits for both to answer, then attaches.

### Against a sandbox

`pnpm desktop` uses the real data dirs (`~/.<id>-cortex`, `~/.<id>-runner`) and the real ports (:4319 / :5317), so it
is for the main checkout. Anywhere else, `pnpm sandbox --desktop` starts (or reuses) this checkout's sandbox, then opens
the shell on it (`openDesktop` in `apps/server/scripts/sandbox.ts`). `--live` and `--stand-in` are refused: the shell
must never attach to the real Cortex, and it attaches as this computer's, which signs in with `local`. The shell is a
dev shell like `pnpm desktop` (it loads the sandbox's Vite and attaches to the sandbox's Cortex, never spawning one)
with these differences:

- `desktopSandboxEnv` (contracts) gives it the sandbox's Cortex port (`CORTEX_PORT`), its runner's data dir and port
  (`RUNNER_HOME`, `RUNNER_PORT`), Vite's port and `DEV_URL`, and `brandEnv("DESKTOP_SANDBOX")` (the sandbox's home),
  and drops the user's token and data dirs (`HOME`, `CORTEX_HOME`).
- It is named `<Name> Sandbox`: the window title ends in "- Sandbox", and the tray tooltip, the tray's
  Open item and the app user model id say so too. Its `userData` (profile, logs, single-instance lock) is
  `<sandbox home>/desktop`, so it runs beside the real app and other worktrees' sandboxes, and
  `pnpm sandbox stop` deletes it.
- Before starting, `readDesktopSandbox` checks the setup, and the shell exits with a message if it would touch a real
  data dir or a real port (4317, 4318, 4319, 5317). `sandboxPlaceProblem` (`localServer.logic.ts`) then refuses a
  Cortex or runner left to the user's defaults: the Cortex port, the runner's port and a runner data dir inside the
  sandbox's home must all be named.

The sandbox state file records the shell's pid. `pnpm sandbox stop` (and Ctrl+C on the sandbox) closes it,
only when the pid is still the process the sandbox started. Its output goes to `desktop.log` in the sandbox
home; `--desktop` waits a few seconds and reports the log if the shell exits at once.

## Decisions

- **Attach rather than run a second server.** Two servers on one SQLite file would fight, and agents
  should see one board whether it was started from a terminal or the app.
- **The service's server before one of our own.** The user switched it on so that agents have a board while the app is
  closed; a server of the app's would take its data dir each time the app opened.
- **A `utilityProcess`, not the main process.** The server keeps its own event loop, apart from the
  window, and it's the same bundle that runs on plain Node. When it dies the app stays, says so and offers to start it
  again: a Cortex elsewhere may still be on screen, and the tray is how the user gets it back.
- **Packaging config is code.** `package.ts` derives every name from `BRAND`, so renaming the product is a
  `package.json` change.
- **Updates install on a click, never by themselves.** The download happens in the background, but restarting stops
  the server agents are talking to, so the user picks the moment. Updates aren't signature-checked until the
  installer is signed (#18 sets `win.publisherName`); the sha512 in the feed over HTTPS is the check meanwhile.
- **Package-manager installs are only told.** Replacing a .deb's or pacman's files from the app would leave the
  package manager's database wrong and need root.
- **One board on screen, not two windows or a merged board.** Pop-ups, the badge and the bridge then belong to one
  server at a time, and nothing has to decide which board a task, a notification or an IPC message came from.
- **Signing in through the browser.** Passkeys work there; the app gets a session of its own, which the owner can see
  and revoke, instead of a copy of the browser's ([ADR 0036](../decisions/0036-the-desktop-app-signs-in-through-the-browser.md)).
- **Use this computer asks in a native dialog.** A Cortex page is a page from the internet; making this computer run
  its tasks must be the user's answer to the app, never something a page can do by itself.
- **Closing the app is a choice of its own.** A program that runs while the app is closed is the user's to ask for, so the service
  is off until they do, and what runs is never stopped for it
  ([ADR 0058](../decisions/0058-one-switch-moves-this-computer-between-the-app-and-the-service.md)).
- **Insiders is a switch in the one app, not a second app.** An rc is tested on the board it's for, with the user's
  real data; the cost is that a pre-release's migrations can't be undone, which the switch says.

- **A socket for commands, not a port.** Web pages and other users of the computer can reach a port on loopback; neither can open the
  user's own socket ([ADR 0062](../decisions/0062-the-desktop-app-takes-commands-on-a-socket-of-the-user.md)).

## Code map

| File                                                                          | What it does                                                                                                                                                                   |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/desktop/src/main.ts`                                                    | Window, tray, single instance, quit, theme IPC                                                                                                                                 |
| `apps/desktop/src/desktopPrefs.ts`                                            | `prefs.json`: where the server runs, tray icon style, auto-check, Insiders, last notified update, release notes seen and shown, cache version, Cortex address, board on screen |
| `apps/desktop/src/localServer.logic.ts`, `server.ts`                          | The server each setup runs (`managedServer`), `sandboxPlaceProblem`, attaching to it or spawning it, and running a command of the bundle                                       |
| `apps/desktop/src/ownRunner.ts`                                               | This computer's runner, inside its Cortex or alone: its connection, joining the chosen Cortex                                                                                  |
| `apps/desktop/src/boards.logic.ts`, `boardServers.ts`                         | The board on screen, its origin, the IPC check, reading Cortex's boards and health                                                                                             |
| `apps/desktop/src/cortexSignIn.ts`                                            | Signing in to Cortex through the browser: the loopback listener and the exchange                                                                                               |
| `apps/desktop/src/shellPage.logic.ts`                                         | The app's own pages and their actions                                                                                                                                          |
| `apps/desktop/src/firstRunPicture.logic.ts`                                   | The first run's picture and the CSS rules that move it to a choice                                                                                                             |
| `apps/desktop/src/moveFollower.ts`                                            | Switch this app to it: what is offered, the native dialog, the refusals                                                                                                        |
| `apps/web/src/components/desktop/serverSwitch.logic.ts`, `useServerSwitch.ts`, `FollowMovedServerButton.tsx` | Whether a page offers Change… and Switch this app to it, and the button |
| `apps/desktop/src/thisComputer.ts`                                            | Use this computer: this computer's runner, the native dialog, the join                                                                                                         |
| `apps/web/src/components/desktop/DesktopCortexRow.tsx`, `useDesktopBoards.ts` | Settings' Cortex row                                                                                                                                      |
| `apps/web/src/components/settings/fleet/thisComputer.tsx`                  | The Use this computer line                                                                                                                                              |
| `apps/desktop/src/updater.ts`                                                 | `Updater`: checks, downloads, installs; the update state                                                                                                                       |
| `apps/desktop/src/releases.ts`                                                | `ReleaseFeed`: the published releases from the GitHub API, once per run                                                                                                        |
| `apps/web/src/components/desktop/ReleaseNotesDialog.tsx`                      | The release notes dialog; `ReleaseNotesHost` opens it after an update                                                                                                          |
| `apps/desktop/src/icon.ts`                                                    | Window, tray and menu icon images                                                                                                                                              |
| `apps/desktop/src/server.ts`                                                  | `connectServer`: probe, attach, spawn, stop                                                                                                                                    |
| `apps/desktop/src/keepConnected.ts`, `keepConnected.logic.ts`, `keepConnectedDemo.ts` | Keep this computer connected when the app is closed: its stages, cancel and rollback; what still runs, and a service switched off elsewhere (tested); the made-up computer of a sandbox |
| `apps/web/src/components/settings/cortex/KeepConnectedSection.tsx`, `keepConnected.logic.ts` | Its section on this computer's page, and the words for each state |
| `apps/desktop/src/service.ts`                                                 | Whether the machine's background service runs this computer's Cortex or runner, and starting it                                                                                |
| `apps/desktop/src/shell.logic.ts`                                             | Pure helpers (tested): health check, navigation, log tail, update mode and state                                                                                               |
| `apps/desktop/src/windowRecovery.ts`, `windowRecovery.logic.ts`, `windowLog.ts` | Reloading or asking when the window's page crashes or hangs, and `window.log` |
| `apps/desktop/src/controlSocket.ts`, `appCommands.ts`, `pageAsk.ts`, `pageLoad.ts` | Commands from a terminal: the socket or pipe, what each does, and asking the page about its look and its unsaved work |
| `packages/contracts/src/appControl.ts` | What the app takes and answers, and where |
| `apps/web/src/components/desktop/appearanceAsk.ts`, `appearanceAsk.logic.ts` | The page's half: checking and saving the theme and the look (tested) |
| `apps/web/src/components/desktop/leaving.logic.ts`, `blockInput.ts` | A page that takes no input while the next board loads (tested) |
| `apps/web/src/lib/drafts.ts` | Whether the page holds something unsaved (tested) |
| `apps/desktop/src/startLog.logic.ts` | The line each start adds to `start.log` (tested) |
| `apps/desktop/src/contextMenu.logic.ts`, `spellCheckLanguages.logic.ts` | The right-click menu's items, and the dictionaries spelling is checked with (tested) |
| `apps/desktop/src/titleBar.ts`                                                | Title bar overlay options and sync                                                                                                                                             |
| `apps/desktop/src/loginItem.ts`                                               | Start at login: Electron's login item, or an XDG autostart entry on Linux                                                                                                      |
| `packages/contracts/src/desktop.ts`                                           | `desktopSandboxEnv`, `readDesktopSandbox` (sandbox shell wiring and guard), the ports                                                                                          |
| `apps/desktop/src/preload.ts`, `ipc.ts`                                       | `window.desktopBridge`                                                                                                                                                         |
| `apps/desktop/scripts/*.ts`                                                   | Build, launch, package, `quit-check`, `start-timing`                                                                                                                                                     |
| `apps/server/scripts/bundle.ts`                                               | The server bundle                                                                                                                                                              |
| `apps/web/src/lib/windowControlsOverlay.ts`, `hooks/useTheme.ts`              | The web side of the title bar and theme                                                                                                                                        |
| `apps/web/src/components/desktop/*`                                           | `useDesktopUpdate`, the Desktop app settings section, the update pill                                                                                                          |
