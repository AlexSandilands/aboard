# 0031 A machine joins with a short code, and a new install takes an old machine's place only when the user says so

Status: Accepted. Since #401 no machine is reached over SSH or at an address: every one joins with a code, or with a
credential piped to `connect`. A replaced machine's started task goes on from what was pushed, with no forked branch
(see [0028](0028-a-lost-machines-tasks-are-reassigned-by-hand.md)'s Status)

Amends [0026](0026-cortex-sign-in-and-devices.md) (one more open path), [0027](0027-runners-connect-outward.md) (a
credential made for one machine, and replacing one) and
[0028](0028-a-lost-machines-tasks-are-reassigned-by-hand.md) (what happens to a lost machine's tasks when a new install
takes its place).

## Context

A machine that connects by itself needs a `runner` credential, a long secret the user copies from the board to the
machine ([0027](0027-runners-connect-outward.md)). That is awkward between two computers, and a secret that long ends
up in a chat or a shell history. Reinstalling a machine makes it a stranger: the board keeps the old one, disconnected,
with its name, limits, projects and tasks, beside a new one with none of them.

The outline was decided on #368.

## Decision

### The code

- **The owner makes a join code on the board and types it on the machine**: `<id>-server connect <address> <code>`. It is
  eight characters, works once and for ten minutes, and a new one cancels the last. Only its hash is kept, in memory, so a
  restart cancels it too.
- **The machine swaps the code for a `runner` device**, so there is no second kind of credential and nothing new to
  revoke. The code opens nothing else, and the credential is never shown to anyone.
- **The swap is at a public path, `/fleet/join`**, as the machine has no credential yet. It is named in both guards'
  lists. A request with an `Origin` is refused, so a web page can't try codes. Ten wrong codes a minute from one address
  are the most it looks at, and a wrong, used, cancelled and expired code get the same answer.
- **Without a code the path says only which board this is**: the product, the instance id and the protocol version. The machine checks the
  address, and that it doesn't work for another board, before it sends the code there.
- **Only the owner makes codes**, as only the owner manages devices. No MCP tool does.
- **The long credential stays**, for scripts: piped to `connect`, it works as before. It is refused as an argument, where
  other users of the computer and the shell's history could read it. A code may be one, as it is spent at once.

### Which machine it is

- **A machine is its install**: the instance id its data dir holds. Its name proves nothing.
- **A credential made by a code is for the install that swapped it**, and no other can connect with it.
- **The same install joining again gets its old place back**, with a new credential. The old one is revoked once the new
  one has connected, so a swap that went no further costs nothing.
- **A credential that was piped still doesn't replace an active one.** The user revokes that first, as 0027 has it.
- **A machine the board reaches over SSH or at an address isn't taken over by a code** either. The user removes it first.
- **Another install with a name the board knows gets a name of its own** (`engine 2`), and the board offers to replace
  the old one.

### Replacing

- **The user replaces a machine, never the board by itself.** It is offered by name, and a name is only a hint.
- **Only a disconnected machine is replaced**, by one that connects by itself, holds no tasks and has no run going.
- **The new install takes over the old machine's record**: name, number prefix, limits, note, project settings and the approvals
  given for it ([0030](0030-the-owner-approves-what-others-add.md)). The old install's credentials are revoked at once.
- **What the old machine held comes back to the board, set to run on the replacement.** A task nobody had started goes
  on as it was. One that had started has Sail turned off, is flagged, and goes to the new install, which starts from what was last pushed (a forked branch, as first decided here, is no longer
  made: see Status). The old disk may still exist, with an agent on it.

## Consequences

- Anyone who reads the code within its ten minutes can join a machine first. The board's window then shows that
  machine's name, the user's own is refused, and removing the stranger revokes it.
- Guessing needs about 31^8 tries in ten minutes, at ten a minute from an address.
- The old install can't report late after a replace, as it has no credential. What it hadn't pushed stays on its disk.
- A copied data dir is the same install to the board, and the copy that joins last wins.
- The fork a started task needs is stored, so it is made after a restart too, and whoever hands the task over.
- A board that isn't reachable from the machine can still make a code. Its window says how to open it to the network.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| Approve the machine on the board after it asks (a device code the machine shows) | Anyone could fill the owner's list with requests, at a public address |
| Recognise a machine by its name | Two computers may share one, and anybody can set it |
| Replace by itself when the name matches | It would revoke a machine that is only switched off |
| A longer code or a QR code | Eight characters can be typed, and ten minutes and the limit on tries make them enough |
| Keep codes in the database | A code outliving a restart isn't worth a table of secrets |
| Let the replacement go on with the old one's branch | 0028: the old install may still push there |
