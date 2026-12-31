# The command line

`aboard` in a terminal does what the board does: tasks, plans and epics, projects, Sail and settings, and your server's boards, machines, devices, backups and updates. It works the same with a server in
the cloud and one on your own computer.

## Get it

| Your computer | What to do |
| --- | --- |
| Runs the background service, as every machine that joined with the install line does | Nothing: it comes with it |
| Arch Linux, with the `aboard` package | Nothing: it is in the package |
| Any other Linux, or a Mac with Apple silicon | Run the line below. With the .deb or .rpm, `aboard` starts the app until you do |
| Windows | Install [Node 24 or newer](https://nodejs.org), download `aboard-cli.mjs` from the [latest release](https://github.com/AlexSandilands/aboard/releases/latest), and run `node aboard-cli.mjs` where this page says `aboard` |

```sh
curl -fsSL https://github.com/AlexSandilands/aboard/releases/latest/download/install-cli.sh | sh
```

It needs no other program and no admin rights. Run it again to update. If your terminal doesn't find `aboard` afterwards,
add `~/.local/bin` to your `PATH`.

## Sign in

```sh
aboard login https://board.example.com
```

Your browser opens your server's sign-in page. Sign in as you always do, check that the page names the computer you are
on, and choose **Let it sign in**. The device you do this on has to be one that
[can manage Cortex](hosting.md#who-can-manage-cortex).

- **On a computer without a browser**, such as a server you reached over SSH, add `--code`. It shows a code to type on a
  page on your phone or another computer.
- **For a server on this same computer** you don't need to sign in at all.
- **With several servers**, sign in to each. `aboard profile list` shows them, and `aboard profile use <name>` chooses
  where commands go.

The computer gets a key of its own, kept in your system's keychain where there is one. It ends when you haven't used it for 90
days. `aboard logout` ends it at once, and so does **Sign out** beside it in **Settings → Sign-in & devices**, under
**Command lines**.

## Find a command

```sh
aboard help              # everything there is
aboard help backup       # commands about backups
aboard backup restore -h # one command, with its flags and examples
```

A few to start with:

| Command | What it does |
| --- | --- |
| `aboard status` | Boards, machines, Sail, backups and what needs you |
| `aboard doctor` | Checks why something doesn't work: where commands go, whether the server answers, and as whom |
| `aboard open 42` | Opens a task in your browser |
| `aboard boards list` | Your boards. `create`, `rename`, `archive`, `restore` and `delete` are beside it |
| `aboard backup status` | How the backup is doing. `backup run` backs up now, `backup diff` shows which tasks are gone from a board, or changed, since a backup |
| `aboard sail pause` | Stops Sail from starting anything new. `sail resume` lets it go on |
| `aboard cortex version` | Which version the server runs, and whether there is a newer one. `cortex update` installs it |
| `aboard logs` | The server's latest log lines |
| `aboard history` | Which commands changed something, who ran them, and how they ended. `history <id>` shows one in full, and for one that took a yes what it changed, before and after |

## Work with tasks

| Command | What it does |
| --- | --- |
| `aboard overview` | What is on the board, project by project |
| `aboard tasks list --status review` | Your tasks. Narrow them by project, label, epic or words |
| `aboard tasks add "Fix the login page"` | Adds a task to Backlog, in the project of the folder you are in. `--project` names another |
| `aboard tasks show 42` | One task with its plan, links and notes |
| `aboard plan set 42 --file plan.md` | Gives it a plan from a Markdown file. `aboard plan show 42 --markdown` prints one to start from |
| `aboard tasks move 42 planned` | Moves it to another column |
| `aboard tasks start 42` | Starts an agent on it, on its machine |
| `aboard tasks message 42 "Use the new API"` | Tells the agent working on it something |
| `aboard tasks merge 42` | Merges its pull request, once the board's checks pass |
| `aboard automations show` | Your own automations. `automations draft` writes one that waits for your yes |

A task is named by its number, without the `#`. Long text can come from a file, or with `-` from another program:
`git log -5 | aboard tasks note 42 -`.

A task you add in a terminal needs your approval on the board before anything starts on it, as an agent on your computer could
have typed it. On the computer your server itself runs on it doesn't, when you don't sign in there.

## Projects, Sail and settings

| Command | What it does |
| --- | --- |
| `aboard projects set Shop --machine engine` | Changes a project: its name, repository, machine, branch, skills or reviewer |
| `aboard projects checks run Shop` | Runs a project's checklist on its machines. `projects checks show` prints it |
| `aboard automations list` | Every automation of Sail's and your own, and whether each is on |
| `aboard sail set "Review PRs" on --project Shop` | Switches an automation on or off, or changes its settings with `--set` |
| `aboard sail runs --outcome failed` | What Sail did. `sail retry` lets it try a run again |
| `aboard recurring add "Audit" --project Shop --title "Audit the shop" --every 7 --at 09:00` | Has a task made on a schedule |
| `aboard settings list` | Every setting, its value and who may change it. `settings set auto-review on` changes one, and says what it was |
| `aboard models set pr-review deep` | Which model a kind of work runs on. `models list` shows them all |
| `aboard skills edit review --file SKILL.md` | Changes one of the board's skills, once you have said yes to it on the board |
| `aboard suggestions accept review` | Accepts a change an agent suggested, after the same yes |
| `aboard providers list`, `github status`, `t3 status` | Whether each program and connection works |
| `aboard usage`, `aboard limits`, `aboard stats` | Tokens used, what is left of your plans, and how the last weeks went |
| `aboard notifications list --unread` | What you haven't read. `notifications read --all` marks it read |

## Machines, devices and your server

| Command | What it does |
| --- | --- |
| `aboard machines show engine` | A machine's connection, logins, what it is missing and each project's folder there |
| `aboard machines add` | Shows the line that joins a new machine. Paste it there within 10 minutes |
| `aboard machines fix engine install-gh` | Has a machine install or repair what it is missing. `machines show` names the fixes |
| `aboard machines clone engine Shop ~/code/shop` | Clones a project there. `machines folder` uses a clone that is there already |
| `aboard machines trust engine trusted` | What becomes of the tasks its agents create |
| `aboard logs --machine engine` | What the machine's runner wrote |
| `aboard devices list` | What is signed in. `devices sign-out phone` signs one out, and `devices allow` lets one manage Cortex |
| `aboard keys create laptop-codex` | Makes a key for an agent or an app, and shows it once. `keys revoke` ends one |
| `aboard cortex name home` | Gives your server another name. `cortex time-zone Europe/Paris` sets its clock |

### Move work between boards

```sh
aboard boards move preview --project Shop --to Work    # what would happen
aboard boards move --project Shop --to Work            # a project, with all its tasks
aboard boards move --task 12 --task 15 --to Work       # single tasks
```

`--new-board "Side projects"` makes a board for the project. If the other board has no project like the tasks' own, name one with `--into`.
What moves and what doesn't is in [Several boards](boards.md#move-a-project-to-another-board).

### Save a board to a file

```sh
aboard boards export Work          # saves it in this folder
aboard boards export --all -o ~/backups
aboard boards import work.boards   # adds the boards in a file
```

Anyone with the file can read the board's tasks, so keep it private.

### Back up to GitHub

1. Make a **private** repository on GitHub, then run `aboard backup key you/board-backup`. It shows a key and where to add it.
2. Add it on GitHub as a deploy key, with **Allow write access** ticked.
3. Run `aboard backup connect you/board-backup` and say yes on the board. It tells you if the key can't be used yet.

`aboard backup key` with no repository makes a new key for the one you have. Connect it the same way. `aboard backup disconnect` stops the backup.

### Move your server

`aboard cortex move preview` shows what goes along and which machines can take it. `aboard cortex move start --machine engine` starts the move,
`cortex move finish` ends it once the server works there, and `cortex move rollback` brings it back.
[Moving your server](hosting.md#moving-your-server) says what to expect. To try a move again or cancel it, use **Settings → Cortex**.

## Complete with Tab

To complete commands with Tab, add one of these to your shell:

```sh
echo 'source <(aboard completion bash)' >> ~/.bashrc
echo 'source <(aboard completion zsh)' >> ~/.zshrc     # after the line with compinit
aboard completion fish > ~/.config/fish/completions/aboard.fish
```

## The desktop app

These control the desktop app on the same computer, while it runs:

| Command | What it does |
| --- | --- |
| `aboard app status` | Whether it runs, its version, the board on screen and its switches |
| `aboard app open` | Starts it, or brings its window up |
| `aboard app show work` | Shows the board called work |
| `aboard app theme tide --system` | Uses the theme Tide, light or dark as your system is. `--light` and `--dark` keep it on one. `app theme` lists the themes |
| `aboard app look --contrast 120` | Changes the contrast, glass, motion, fonts, or what a task card shows. `app look` lists each setting and what it takes |
| `aboard app tray white` | Picks the tray icon: `colour`, `white` or `black`. Not on a Mac, where the menu bar colours it |
| `aboard app release-notes off` | Whether it shows release notes after an update |
| `aboard app insiders on` | Whether it takes pre-releases |
| `aboard app update` | Looks for a new version. When one is ready, the app asks you in its window before it installs it. `--auto on` lets it look by itself |

- **Only this app changes.** Each browser, phone and computer has a look of its own, which a command here can't change.
- **`app show` leaves unsaved work alone.** While you are writing something in the app's window, or have a dialog open there, the command says so and
  the board stays. The same goes while you choose where the server runs. Once the command goes ahead, the window takes no typing until the
  other board is there. The app has to be signed in.
- **The theme and the look need a board in the app's window**, which can be closed to the tray. When the app isn't signed in, or can't reach the
  server, the command says so.
- **An app older than the command line** takes no commands until you update it.

## When a command waits for your yes

Some commands can't be undone, such as deleting a board or restoring one from a backup. Some let somebody in, such as making a key or joining a
machine. Approving a task lets work start, and a skill decides what every agent does. All of these wait for your yes on the board, also when
you run them yourself. The terminal says what will happen, and the board shows the request under **Needs attention** and in
the bell, on your devices that can manage Cortex. Open it, read it, and say yes or no. The terminal goes on by itself.

A request lasts an hour. **Ctrl-C** in the terminal takes it back, and `aboard requests list` shows those that still wait.

## Agents

Your agents can use the same commands for what their board tools don't do, such as "restore task 42 from yesterday's backup" or
"write me an automation for this".
Nothing needs setting up on a computer that runs tasks. An agent may read and do small things at once. For anything that
changes how your server works, such as archiving a board, updating, letting Sail go on or changing a setting, it waits for your yes too. So does seeing your
devices, and saving a board to a file.

To have a setting changed by saying so in the chat, switch on **Agents here can pass on your yes** for that machine
([what it can't check](hosting.md#saying-yes-in-a-chat)). The commands that always wait still do.

A command counts as an agent's when it runs in an agent's session. That guards against mistakes. It can't stop a program on
your computer that sets out to pass for you, but such a program still can't get past the commands that always wait.

## In scripts

- `--json` prints data instead of text.
- The exit code is 0 when it worked, 1 when it failed or you said no, 2 for a mistake in the command, 3 when it still waits or
  runs, and 4 when you aren't signed in or the server can't be reached.
- Without a terminal, a command that waits for a yes gives up waiting after a minute, with 3. `aboard requests wait <id>` goes
  on. Use the id that the command printed: for a new key or a saved board, an agent's is longer than the one in `aboard requests list`, and
  only the longer one gets it.
- `ABOARD_SERVER` and `ABOARD_KEY` name the server and a key for it, for a place where you can't sign in. Get the key from
  **Add…** in **Settings → Sign-in & devices**. It has an agent's rights. Treat it like a password.
