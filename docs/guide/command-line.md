# The command line

`aboard` in a terminal does what the board does: tasks, plans and epics, and your server's boards, backups, updates and Sail. It works the same with a server in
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
| `aboard history` | Which commands changed something, who ran them, and how they ended |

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

Some commands can't be undone, such as deleting a board or restoring one from a backup, and approving a task lets work start. They wait for your yes on the board, also when
you run them yourself. The terminal says what will happen, and the board shows the request under **Needs attention** and in
the bell, on your devices that can manage Cortex. Open it, read it, and say yes or no. The terminal goes on by itself.

A request lasts an hour. **Ctrl-C** in the terminal takes it back, and `aboard requests list` shows those that still wait.

## Agents

Your agents can use the same commands for what their board tools don't do, such as "restore task 42 from yesterday's backup" or
"write me an automation for this".
Nothing needs setting up on a computer that runs tasks. An agent may read and do small things at once. For anything that
changes how your server works, such as archiving a board, updating or letting Sail go on, it waits for your yes too.

A command counts as an agent's when it runs in an agent's session. That guards against mistakes. It can't stop a program on
your computer that sets out to pass for you, but such a program still can't get past the commands that always wait.

## In scripts

- `--json` prints data instead of text.
- The exit code is 0 when it worked, 1 when it failed or you said no, 2 for a mistake in the command, 3 when it still waits or
  runs, and 4 when you aren't signed in or the server can't be reached.
- Without a terminal, a command that waits for a yes gives up waiting after a minute, with 3. `aboard requests wait <id>` goes
  on.
- `ABOARD_SERVER` and `ABOARD_KEY` name the server and a key for it, for a place where you can't sign in. Get the key from
  **Add…** in **Settings → Sign-in & devices**. It has an agent's rights. Treat it like a password.
