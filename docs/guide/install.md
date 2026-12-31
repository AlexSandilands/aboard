# Installing and the first run

Aboard is one server, **Cortex**, that holds your boards, and your computers connect to it to run tasks. The first time
you start it, you choose where Cortex runs. You can choose again later.

## The desktop app

Download it from the [latest release](https://github.com/AlexSandilands/aboard/releases/latest) ([which file](../../README.md#install)).
The first time it opens, it asks **Where should the server run?**

| Choice                          | What happens                                                                                                                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **This computer** (the default) | Cortex starts on this computer, with this computer running its tasks, and the board opens. There's nothing to sign in to: anything on this computer, you and your agents, is let in as you |
| **Somewhere else** | For a server in the cloud or on another machine of yours. Enter its address: you sign in through your browser, and this computer joins it as one of its machines, ready to run tasks. No server yet? The page links to the [hosting guide](hosting.md), to put one on Railway or a machine with Docker |

With **This computer**, Cortex is at `http://127.0.0.1:4319`, and this computer's runner, which runs its tasks, is
started inside it on port 4318. Agents on this computer use the runner's address, `http://127.0.0.1:4318/mcp`
([connecting agents](connect-agents.md)). Cortex's data is in `~/.aboard-cortex`, and the runner keeps its own in
`~/.aboard-runner`.

**On Windows**, there's no background service, so Cortex runs while the app is open, in the tray. For work that runs
overnight, put Cortex on a machine that is always on: one in the cloud, or another computer of yours.

**On a Mac or Linux**, Cortex or this computer's connection to it also stops when you quit the app. Once you are set up, you can
[keep this computer connected](#keep-this-computer-connected) in Settings.

Pick one and click **Continue**. The picture beside the choices shows what each one sets up.

**Had a board on this computer before Cortex?** The first run says so. Its data in `~/.aboard` isn't touched: it stays
there until you bring its boards in, as below. **This computer** then has a **Bring in my old boards** box, ticked at
first: Cortex runs here and opens Settings, where you bring them in with one more click. They keep their names, and the
empty board Cortex started with makes way for them, so the app opens on your old default board. Untick it to start with
an empty board and leave the old folder as it is. **Somewhere else** has **Export the old boards
to a file…**, which writes them to a file for a Cortex there. This version doesn't run the old board server any more,
so agents that used it need the new address.

### On a Mac

The app is for Macs with Apple silicon. Open `Aboard-<version>-mac-arm64.dmg` and drag Aboard to Applications. Don't
run it from the disk image: **Start at login** wouldn't find it later.

> [!IMPORTANT]
> macOS doesn't open a copy you downloaded with a browser until you allow it, because the app has no Apple developer
> certificate. It says that Aboard was **not opened** and that Apple could not verify it is free of malware.

1. Click **Done**, not **Move to Trash**.
2. Open **System Settings → Privacy & Security** and scroll down to **Security**.
3. Click **Open Anyway** beside Aboard, then confirm with your password.

You do this once for each version you download. To check a download first, compare
`shasum -a 256 <file>` with `SHA256SUMS-macos.txt` on the release page.

- **New versions**: the app tells you when one is out and links to it. It can't replace itself without a certificate, so
  download the new one, quit Aboard and drag it to Applications over the old one. Your boards and settings stay.
- **The menu bar**: closing the window leaves Aboard running, with its icon in the menu bar. **Quit** there stops it.
- **Notifications and Terminal**: macOS asks once whether Aboard may show notifications, and once whether it may open
  sessions in Terminal, the first time you do that. It may ask again after an update.
- **Your sign-in** to a server elsewhere is kept in a file only your user can read, not in the keychain: without a
  certificate, macOS would ask for your password after every update.

### The setup guide

A new board opens a short guide, on this computer or in the cloud. It asks **Who starts your agents?** and then takes you
through what that needs:

1. **Agents**: connects Claude Code, Codex or Antigravity to the board. It shows which files it changes before it does.
2. **GitHub**, so tasks show their pull requests. It is left out if you are signed in already.
3. **Projects**: the folders you work in, or their repositories' addresses.
4. **Sail**, if you chose **Sail does**: what it may do by itself, and how many agents work at once.

You can skip any step and close the guide at any time. While much is missing, the board's top bar (the sidebar on a phone) has a **Set up** button;
its × removes it for good. To run the guide again, or to change who starts your agents, open **Settings → General**.

### Keep this computer connected

On a Mac or Linux, a background service can take over from the app, so that this computer goes on working when you quit it: tasks start and
go on here, and if Cortex runs on this computer, your boards stay available to every device that uses them.

Open **Settings → Cortex** in the app, pick this computer, and turn on **Keep this computer connected when the app is closed**. The
app asks once, downloads the server and hands over to it.

- **It stays the same machine**, with its name, folders and tasks.
- **Running tasks finish first.** The page says how many it waits for, and nothing new starts here meanwhile. **Cancel** leaves
  things as they are. It also waits while boards are being brought in, and can't be switched while the server moves.
- **After you log out** of a Mac, it stops, and starts again when you log in. macOS may say that a background item was added:
  that is this service.
- **After you log out** of Linux, it goes on if your system allows that. If not, the page says it stays connected until you log out, with
  one command to run to change that. The app never asks for your password.
- **Turning it off** brings back the app's own. The background service stays installed, switched off. To remove it, run
  `aboard-server service uninstall` in a terminal.
- If it can't be switched, nothing changes and the page says why.

The service then updates apart from the app ([how](fleet.md#version-and-updates)). If it gets ahead of the app, update the app
before you turn the switch off.

The switch isn't there on Windows, or in an app you built yourself.

### Choosing again

**Change…** beside the address under **Settings › Cortex** shows the first run again, and so does **Where the server
runs…** in the tray menu (on a Mac, the menu of its icon in the menu bar). So does **Choose where the server runs** when the app can't reach your Cortex or you cancelled signing in; **Back** leaves things as they are. Choosing another
place stops the server the app started, signs out of the Cortex you leave, and this computer stops running its tasks.
Your boards stay on the Cortex they are on. On a Mac or Linux, a background service you installed switches over with you.
If this computer already runs tasks for another server, **This computer** asks before it stops doing so, as a
computer runs tasks for one Cortex; remove it from that server's machines afterwards.

If your server [moved](hosting.md#moving-your-server), the app's old boards say so at the top: click **Switch this app to it**.

Once you add a second machine, Cortex is the board every machine talks to, so it is worth having it on a machine that
is always on.

## Without the desktop app

On a Linux or macOS machine with no desktop, such as a home server, install the server and run `setup`:

```sh
curl -fsSL https://github.com/AlexSandilands/aboard/releases/latest/download/install-runner.sh | sh
aboard-server setup
```

`setup` asks the same question at the terminal:

1. **This machine**: installs the [background service](fleet.md#a-board-on-a-machine-without-the-app) with Cortex in
   it, at `http://127.0.0.1:4319`, and this machine's runner inside Cortex. It keeps running after you log out, and
   starts again after a reboot. If this machine already runs tasks for a Cortex elsewhere, `setup` says so and changes
   nothing: end that first with `aboard-server connect stop`, and remove the machine there.
2. **Somewhere else**, in the cloud or on another machine: gives the address of the [hosting guide](hosting.md) in case you have no Cortex yet, asks for Cortex's address and a code from **Add machine** in its **Settings → Cortex** (under **Already installed?**), connects this machine to it, and installs the background service to keep it connected.

To only add a machine to a Cortex elsewhere, you don't need these two commands: **Add machine** there shows
[one line](fleet.md#add-a-machine) that installs and connects it.

Or give the answer on the command line:

```sh
aboard-server setup this-machine
aboard-server setup elsewhere https://cortex.example.com K7P4-9QXM
```

A Cortex on this machine is listed by `aboard-server service status`, and switched with
`aboard-server service cortex on|off`. To move from it to a Cortex elsewhere, switch it off first:
`aboard-server service cortex off`.

On Windows, run `aboard-server --cortex` in a terminal for Cortex on this machine. It runs until you close it.

The same install brings `aboard`, [the command line](command-line.md), to look after your boards and server from a terminal.
On another computer, one without a runner, it installs by itself.

## Bringing your old boards into Cortex

If this computer had a board before Cortex, bring its boards in once, keeping everything: tasks, plans, the Logbook,
epics, images, saved views, automations, Sail's run history, notifications and usage. Every board in the old
folder comes, archived ones too, archived. The old folder is only read: nothing in it changes.

**Cortex on this computer.** If an older version still runs the old board server, stop it first: quit that app, or
the older background service that runs it. Then, in Cortex, open **Settings › Boards**
and click **Bring them in…** on the line above the list. It shows each board. Of their projects:

- a project with a repository is found by it, and its folder becomes this computer's checkout;
- one with no repository keeps its folder on this computer's machine;
- two projects of one repository become one.

Tasks a machine numbered, such as `#E7`, get numbers of the board; `#E7` still finds them. Click **Bring them in**.
If Sail is on, here or on the old boards, it is paused on every board: resume it in Automations once you have looked the
boards over.

The first board you bring into a new Cortex brings its settings, for all your boards. When you have used this Cortex, or
set anything in it, its settings stay, and boards add only the automations, switched off, and the skills whose names aren't taken.

**Cortex in the cloud or on another computer.** Write the old boards to a file, then import it there:

- the desktop app's first run has **Export the old boards to a file…**, and `aboard-server setup elsewhere`
  offers to write one;
- or, with the old board server stopped:

  ```sh
  aboard-server old-boards              # what the old folder has
  aboard-server old-boards export       # writes a .boards file in your home folder
  ```

On Cortex, open **Settings › Boards**, click **Add from a file…** and choose the file. Delete the
file once its boards are there: it holds every task and this computer's T3 Code token. Folders are set on this computer once
it has joined that Cortex as a machine.

Either way:

- A new Cortex has an empty first board of its own: a board of the same name arrives as `Main 2`, so rename yours and
  archive the empty one in Settings › Boards.
- A task a machine held comes as the board last knew it; the result says which, and what stays on the machine.
- Your other machines aren't told: the result lists each with the command to run on it, with a code from Cortex's
  **Add machine**.
- Work not committed or not pushed in Sail's worktrees and clones stays where it is, and the result lists it.
- An old board's backup to GitHub isn't carried over: connect one for the whole server under **Settings › Backups**. The
  result names the repositories they were backed up to.

What comes after depends on how they came:

- **From the old folder on this computer**, the line above the list keeps the result under **What's left…**. Once you
  have looked the boards over, **Remove the old folder…** there deletes the folder for good. It first lists what only the
  folder still has, such as worktrees with work not committed or not pushed. The line goes once the folder is gone and
  nothing is left for you to do by hand. If something is, such as a machine to connect again, it stays until you click
  **Dismiss** in **What's left…**.
- **From a file**, the result stays on the Boards page of the browser you added it in until you click **Done**, and
  can't be shown again after that. If that browser can't save it, the window says so: copy what you need from it. Join your machines and save the work it lists first.

  That Cortex can't remove the old folder, which stays on the computer the file was written on. Keep it, or a copy of
  it, as it may be the only place with something the file doesn't have:

  - Run `aboard-server old-boards` on that computer. Don't delete the folder while it says a board **can't be read**: that
    board was left out of the file. Compare the other boards it lists with those on Cortex.
  - Nothing checks a folder you delete yourself. Look in it for a runner's folder and for work not committed or not
    pushed, and don't delete it if the old board was used after you wrote the file.

To copy a board of a Cortex to another one, choose **Download as a file** in its **⋯** menu in **Settings › Boards**, then
**Add from a file…** on the other.

## Good to know

- `local` sign-in, what **This computer** uses, lets in only callers on this computer. Cortex refuses to start with it
  behind a proxy or on a public address: for a Cortex others reach, use the [hosting guide](hosting.md)'s sign-in.
- To put the server on a machine that stays on, join that machine first, then **Settings › Cortex › Move server**: everything moves, your machines follow, and you can move back within a week
  ([Moving your server](hosting.md#moving-your-server)).
- [Configuration](configuration.md) covers the data folder and ports. `ABOARD_CORTEX_HOME`, `ABOARD_CORTEX_PORT`,
  `ABOARD_RUNNER_HOME` and `ABOARD_RUNNER_PORT` move this computer's Cortex and runner.
