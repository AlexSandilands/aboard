# Installing and the first run

Aboard is one server, **Cortex**, that holds your boards, and your computers connect to it to run tasks. The first time
you start it, you choose where Cortex runs. You can choose again later.

## The desktop app

Download it from the [latest release](https://github.com/AlexSandilands/aboard/releases/latest) ([which file](../../README.md#install)).
The first time it opens, it asks **Where should the server run?**

| Choice                       | What happens                                                                                                                                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **This computer** (the default) | Cortex starts on this computer, with this computer running its tasks, and the board opens. There's nothing to sign in to: anything on this computer, you and your agents, is let in as you |
| **In the cloud**             | Opens the [hosting guide](hosting.md), to put Cortex on Railway or a machine with Docker. Then enter its address, as below                                                                         |
| **Somewhere else**           | Enter the address of a Cortex already running on another machine. You sign in through your browser, and this computer joins it as one of its machines, ready to run tasks                        |

With **This computer**, agents on this computer reach the board at `http://127.0.0.1:4319/mcp`
([connecting agents](connect-agents.md)). Its data is in `~/.aboard-cortex`, and this computer's runner keeps its own
in `~/.aboard-runner`.

**On Windows**, there's no background service, so Cortex runs while the app is open, in the tray. For work that runs
overnight, put Cortex on a machine that is always on: one in the cloud, or another computer of yours.

**Already have a board on this computer?** The first run says so, and the app keeps running that board until you
choose, so your agents keep working. **Keep using this computer's board for now** leaves everything as it was. Choosing
Cortex doesn't touch the old board's data in `~/.aboard`: it stays there until you move it, as below.

### Choosing again

**Where the server runs…** in the tray menu shows the first run again. So does **Choose where the server runs** when
the app can't reach your Cortex or you cancelled signing in; **Back** leaves things as they are. Choosing another
place stops the server the app started, signs out of the Cortex you leave, and this computer stops running its tasks.
Your boards stay on the Cortex they are on. On Linux, a background service you installed switches over with you.
If this computer already runs tasks for another server, **This computer** asks before it stops doing so, as a
computer runs tasks for one Cortex; remove it from that server's machines afterwards.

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
2. **In the cloud**: prints the address of the hosting guide, then goes on as 3.
3. **Somewhere else**: asks for Cortex's address and a code from **Add machine** in its **Settings → Integrations →
   Fleet**, connects this machine to it, and installs the background service to keep it connected.

Or give the answer on the command line:

```sh
aboard-server setup this-machine
aboard-server setup elsewhere https://cortex.example.com K7P4-9QXM
```

A Cortex on this machine is listed by `aboard-server service status`, and switched with
`aboard-server service cortex on|off`. To move from it to a Cortex elsewhere, switch it off first:
`aboard-server service cortex off`.

On Windows, run `aboard-server --cortex` in a terminal for Cortex on this machine. It runs until you close it.

## Moving your old board into Cortex

If this computer had a board before Cortex, move it in once, keeping everything: tasks, plans, the Logbook, epics,
images, templates, saved views, automations, Sail's run history, notifications and usage. Every board that runs on it
moves, one after the other. An archived board stays behind: restore it first (Settings › Integrations › Boards) to
bring it too, or migrate again for it afterwards.

1. Have Cortex running: on this computer (`aboard-server --cortex` beside the old board), or elsewhere.
2. On the old board, open **Settings › Integrations › Boards › Migrate into Cortex** and click **Migrate…**. Enter
   Cortex's address and look over what each project becomes:
   - a project with a repository is found by it, and its folder becomes this computer's checkout;
   - one with no repository becomes its folder on this computer's machine;
   - two projects of one repository become one.
   Tasks a machine numbered, such as `#E7`, get numbers of the board; `#E7` still finds them.
3. Click **Continue on Cortex** and say yes there. Each board is turned off here before it is copied, so it is never in
   use in both places.
4. Your other machines are told to join Cortex. One that isn't connected shows the command to run on it. Machines are
   given the address Cortex's **Add machine** shows: its public address, or its tailnet address for a Cortex on this
   computer started with `ABOARD_BIND=private`. A Cortex with neither (one that answers on this computer only, or on
   your network without Tailscale) points none: each is listed with the command to run on it, with Cortex's address on
   your network.
5. Look the boards over on Cortex, then **Remove old data…** deletes the copies left here. Until then they stay,
   read-only. A new Cortex has an empty first board of its own: a board of the same name arrives as `Main 2`, so
   rename yours and archive the empty one in Cortex's Settings › Integrations › Boards. Folders are set on this computer's runner once it
   has joined Cortex. A folder Cortex couldn't set is listed with the result: choose it again on Cortex, on this
   computer's machine.

On a machine without the desktop app, with the old board server running:

```sh
aboard-server migrate https://cortex.example.com
```

It shows the same plan, asks before it starts and prints an address to allow it at. If you allow it in a browser on
another device, that browser ends on an address it can't open: paste that address at the prompt.
`aboard-server migrate status`, `cancel`, `machines` and `remove-old` do the rest. `remove-old` asks first, or
takes `--yes` where there is no terminal to ask at.

## Good to know

- `local` sign-in, what **This computer** uses, lets in only callers on this computer. Cortex refuses to start with it
  behind a proxy or on a public address: for a Cortex others reach, use the [hosting guide](hosting.md)'s sign-in.
- To put the server on a machine that stays on, join that machine first, then **Settings › Integrations › Move
  server**: everything moves, your machines follow, and you can move back within a week
  ([Moving your server](hosting.md#moving-your-server)).
- [Configuration](configuration.md) covers the data folder and ports. `ABOARD_CORTEX_HOME`, `ABOARD_CORTEX_PORT`,
  `ABOARD_RUNNER_HOME` and `ABOARD_RUNNER_PORT` move this computer's Cortex and runner.
