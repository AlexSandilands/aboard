# 0062 The desktop app takes a few commands, on a socket only its user can open

Status: Accepted (#614)

Adds to [0061](0061-one-list-of-commands-and-a-yes-on-the-board.md): commands with `runs: "cli"` may now ask the desktop
app on the same computer, which decides about itself as Cortex decides about the server.

## Context

The owner wants to control the desktop app from a terminal: its theme and look, the board on screen, its tray icon and its
updates. Until now the app took nothing from other programs but a second start, which shows its window. Its settings are in
two places no other program can change while it runs: `prefs.json`, which the main process holds in memory, and the
`localStorage` of the page on screen.

The app holds a session on the owner's Cortex, and that page can do what the owner can. So a way in must not be one that a
web page or another user of the computer can use, and must not reach the session or the board through the app.

## Decision

### The way in

- **On Linux and macOS a Unix socket**, `app.sock` in `~/.<id>-app`. The folder has mode 0700. The app checks at each start that
  it is a real folder and the user's own, and otherwise takes no commands. One that is open to others is closed first. The mode of the folder is what
  keeps others out, since not every system checks that of a socket.
- **On Windows a named pipe** with a random name, new at each start, written to `~/.<id>-app/pipe`. The system gives a pipe's
  full rights to who made it and to administrators only. Pipe names are shared by all users, so a fixed one could be
  taken first by another user's program, which would then answer in the app's place.
- **No network port**, on loopback either. A web page can send requests to a port, and every user of the computer can open it.
- **A socket left by an app that crashed** is replaced: only when nothing answers on it. One that answers is another app's, and stays.
- **A development shell and a sandbox's** each have a folder of their own, so a command never reaches one of them by mistake.
  `brandEnv("APP_HOME")` points the command line at theirs. The app itself never reads it.

### What it takes

- **Only the commands of the list**: `app status`, `show`, `theme`, `look`, `tray`, `release-notes`, `insiders` and `update`.
  A request is one line of JSON, `{ command, args }`, checked against the command's own entry (`AppRequest`). An unknown command
  or argument is refused, not ignored. The connection closes after one answer.
- **They have the right `anyone`**, agents included. Each changes something the owner can put back with one more command. Taking pre-releases is
  among them: it only changes what is offered, and nothing is installed without the owner's yes below.
- **An update is only asked for.** The app shows its own dialog, and restarts when the user says yes there. The command doesn't
  wait for that answer, so it can't be used to answer it. For a pre-release the dialog says that its changes to the board's data can't be undone.
- **It reads what the tray shows and no more**: the names of the boards, which is on screen or why none is, the server's address, the app's
  version and switches. No task, cookie, token or file.
- **Nothing from a command is passed on to Cortex.** The command line needs no sign-in for these commands, and can't have the app send the server
  anything of its choice. The app does use its own session for `app show`: it reads the list of boards again and loads the page of the one it
  found there, as a click in its tray does. An app that isn't signed in refuses that command.
- **`app show` never closes unsaved work.** Another board is another page, which takes what somebody types in this one with it, and an agent can
  run the command while nobody looks. So the app asks the page first, and stays where it is when something there isn't saved or the page doesn't
  answer. A page that says it can go takes no input from then on, since a slow server can take seconds to send the next one and a page can't
  stop that one from coming at the last moment. It takes input again when the board doesn't come. The app says that the board is shown only
  once its page has loaded.
- **`app show` never interrupts the choice of a server.** While the app's first run or its address form is on screen, or a choice made there is
  under way, the command is refused.

### The page decides about its look

- The app passes a change of the theme or the look to the page on screen over its bridge (`onAppearanceAsk`). The page checks it
  with the code its Settings use, saves it as if it was picked there, and answers how things are now.
- **What a theme is called and how far a value goes is the page's to say.** The command line and the app know no list, so
  they don't disagree with a server that is newer or older than they are.
- **It changes this app and nothing else.** The look belongs to each browser, and the help says so. The app shows one server
  at a time, so the change goes to that server's pages: all of its boards, and not another server the app shows later.

## What this can't prove

A program that runs as the user can open the socket, as it can read the user's files. The socket keeps out web pages and other
users, and gives the user's own programs nothing that matters.

## Consequences

- A new command for the app is an entry in `packages/contracts/src/commands/app.ts`, one line in `AppRequest`, and what the
  app does with it in `apps/desktop/src/appCommands.ts`.
- Anything that would read the board, sign in, or start or stop a server doesn't belong here. It is Cortex's to decide, or a
  dialog of the app's.
- With no page on screen (the first run, signed out, the server not reached) the look can't be read or changed, and the command says so.
- The command line, the app and the page can be of three versions. Each says which to update when it isn't understood.

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| A port on loopback with a token in a file | Web pages and other users reach the port, so everything would hang on the token and on checks of Host and Origin |
| Arguments to a second start of the app, which reach the first one | They carry no answer back, start the whole of Electron for each command, and start the app when it isn't running |
| Writing `prefs.json` from the command line | The app holds it in memory and writes over it. The look isn't in it |
| Keeping the look on Cortex, and changing it there | Each device has its own on purpose, as a phone's isn't a desktop's |
| A `<id>://` address the system opens in the app | Any web page can open one |
| `$XDG_RUNTIME_DIR` for the socket | It is missing in some sessions (cron, some SSH), and macOS and Windows have none. The app and the command line would then look in two places |
| D-Bus | Linux only |
