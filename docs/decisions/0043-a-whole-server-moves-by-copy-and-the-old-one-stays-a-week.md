# 0043 A whole Cortex moves to another host by one copy, the old one goes off first and stays a week to move back to

Status: Accepted. Amended by #419 for a roll back: the new host shuts every person's credential that came over with
the copy out of it (every device but the machines', every passkey and passkey setup code), so only credentials made
there open the copy it keeps for the week, and the owner signs in there again to read it. Machines keep theirs: they
open no board, and the week's send-back needs them. This replaced forwarding each revoke made on the old host to the new
one. A new host refuses a roll back only before it changes anything ([Moving the server](../features/server-moves.md#roll-back-and-move-back)).
Amended by #577 for the order: the images go before the old Cortex goes read-only, and work running there counts only then,
where it puts the move on hold ([Images first](../features/server-moves.md#images-first))

Amends [0037](0037-a-board-moves-by-copy-and-the-old-one-goes-off-first.md), which moves one board between a computer and
Cortex and leaves devices and machines behind, with a move of the whole server from one Cortex to another. Builds on
[0041](0041-cortex-is-the-only-server-and-every-computer-is-a-runner.md) (Cortex is the only server, every computer a
runner of it) and [0027](0027-runners-connect-outward.md) (runners connect outward).

## Context

Since 0041 most people start with Cortex on their own computer, with `local` sign-in. Once a second machine joins, that
computer is the source of truth every machine talks to, and when it sleeps the board is gone; 0041 has the app recommend
an always-on machine. Getting there with 0037 means moving each board by hand, and every machine joining again, as a
board move leaves devices, machines and the server's own settings behind. Nothing re-points a runner: its
`connection.json` keeps the address it joined at.

What has to survive is the server as a whole: every board, `server.sqlite` (devices, machines, the server's settings and
secrets) and the images. Its sign-in can't: `local` trusts whoever is on the computer, which is right only for the one
it runs on, and a passkey is bound to the address it was made at.

## Decision

### What a server move is

- **The whole server moves, as one copy.** Every board's database, `server.sqlite` and every board's images go to the
  new host, which takes them in place of what it had. Devices, machines, the server's settings and its secrets come
  with them, so every credential works there and nothing joins again. It never merges two servers.
- **The old Cortex starts it and makes every call**, from Settings › Integrations › Move server (offered under Fleet
  too, while it runs on the owner's computer), as in 0037. The new one answers.
- **Two targets.** A machine that has already joined: its runner starts a Cortex on that machine, and the copy goes over
  the connection the runner already has. Or a Cortex the owner installed (the cloud, Docker, another machine), at its
  address, which has to be **empty**: one board with no tasks or projects, no machines, and no device but the owner's
  browsers and apps. Anything more is refused, naming what is there: a server move only ever replaces nothing.
- **A machine target runs the background service.** The new Cortex has to outlive the move and start again after a
  reboot, which only the service does (Linux and macOS). A machine without it is refused, saying how to install it.

### Who allows it

- **To a joined machine, the owner's yes on the old Cortex is the allow.** The machine is already the owner's runner,
  working over its credential; the old Cortex makes a **server-move key** and gives it to the runner with the call that
  starts the Cortex, which keeps only its hash.
- **To an installed Cortex, the owner allows it in a browser there**, as in 0037: the old Cortex opens the new one's
  `/auth/server-move` with a challenge, a state and its own address. The new Cortex asks its signed-in owner, names the
  address the move comes from and says to allow it only if the owner just asked for it there, and sends the browser
  back to that address with a code good once for a minute. The old Cortex trades the code and its secret for the key.
- **The key opens only `/server-moves/<that move>/`**, copies while the old Cortex keeps sending (an hour from the
  allow, each step half an hour on, two hours for the switch once built, so a big server on a slow line fits), and then
  only finishes, rolls back or says where the move stands, for a week. No device's credential opens those paths.

### In what order

0037's order, for every board at once:

1. **Checks.** The target's own refusals: not empty, no service, older than this server, unreachable.
2. **The images go ahead**, while every board still runs. They are most of the files and don't change once pasted; sent
   after the lock, they kept a real server's boards read-only for eight of nine minutes (#577). It is a head start only:
   what counts is the list made in step 4. A target from before this gets them with the rest.
3. **The old Cortex goes read-only.** Every board is archived as moving, all at once: no timers, nothing new starts.
   While anything runs on any board (0037's `running`) none is, and the move is on hold: the images stay on the new host
   for up to a day, until the owner tries again or cancels.
4. **The copy**: each database as a consistent copy (`VACUUM INTO`) and each image, every file with its SHA-256, in
   parts of at most 4 MB that are each sent again on a failure, several at once. Only what the new Cortex lacks by its
   hash is sent, so an image added, changed or deleted since step 2 ends up right, and a copy interrupted carries on.
5. **The new Cortex builds it apart**: in a folder of its own, every file checked against its hash, every database
   opened and checked (integrity, row counts against the manifest), the boards the move archived turned back on in the
   copy, and the secrets sealed again under its own key.
6. **The switch.** The new Cortex replaces its data with the copy and starts again on it; the old one waits until the
   new one answers as the moved server, then re-points the runners.

### Secrets and sign-in

- **Secrets travel open inside the move** and are sealed again on the new host under its own cookie secret, as each
  host keeps its own (a `local` Cortex too: unless a secret is supplied, it keeps one in a private file in its data dir, made on its first start). They travel only over the key's https call or the
  runner's own connection.
- **The new host signs in another way.** `local` can't be kept: the wizard offers Tailscale (preselected when the target
  is on the owner's tailnet, which its runner says), passkeys (otherwise preselected), OpenID Connect and WorkOS. On an
  installed Cortex, its own sign-in stands; the wizard only says what it is.
- **Passkeys are made again.** They are bound to the address. Moving to passkey sign-in, the new Cortex makes a
  one-time setup link before the switch, and the wizard shows it to the owner, signed in on the old Cortex.
- **Browser sessions don't carry over**: the owner signs in on the new host. Device credentials (runners, agents, the
  desktop app, connected apps) are hashes in `server.sqlite` and carry over as they are.

### Re-pointing

- **Runners are told by the old Cortex**, over their connection, with a Fleet call (`POST /fleet/server-moved`) and not
  a new frame, so a runner too old for it answers 404 rather than drops. The runner checks that the new address accepts
  its credential as the same server before it writes the address into `connection.json` and reconnects. A runner that
  doesn't follow is listed with the command that connects it.
- **A runner that comes back later** to the old Cortex, within the week, is told again as it connects.
- **The desktop app follows** the move of the Cortex it runs: its Cortex address becomes the new one, and it signs in
  there. An app that shows a Cortex elsewhere finds its boards archived, each saying where the server went.
- **Connected apps (0035) are told** in the new Cortex's inbox to connect again at the new address, as their grants are
  tied to the address they were made at.

### Verify, roll back, move back

- **Every check before the switch fails safe.** A copy that doesn't build, a hash or a count that doesn't match, or a
  new Cortex that doesn't start on the copy within five minutes, ends the move: the old Cortex turns its boards back on,
  and nothing was re-pointed.
- **After the switch the owner checks it**: the runners reconnected, and the owner signed in on the new host. Until they
  say it is done, **Roll back** has the new Cortex send its runners back and go read-only, and the old one turns back
  on. What changed on the new one in between is lost, which the wizard says. A runner that reaches the new Cortex only
  after the rollback is still let in for a week and sent back.
- **The old copy stays archived and read-only for a week**, saying where it went, with **Move back** on the new Cortex:
  another server move, to the old host, with a return key the old one made for it, so it needs no new allow. It replaces
  the old copy, which is the one exception to "the target is empty". After the week, the new Cortex offers to delete
  the old copy.
- **A local Cortex that moved away stops**: its computer's service runs its runner on its own again, connected to the
  new host, as Somewhere else does.

## Consequences

- One move takes everything, so the owner never re-joins a machine or re-creates a device to change hosts.
- Cortex can start again in-process on new data (`relaunch`), for this move: whatever runs it (the service, the desktop
  app, the image, `--cortex`) has to let it. The image with a bucket can't: Litestream watches the files the copy
  replaces. There the Cortex exits with the restart code, and the entrypoint switches to the copy before Litestream
  starts, so its host has to start the container again on a failure (Compose's `restart: unless-stopped`, Railway's
  default).
- The receiving side of a joined machine is a runner that hosts a Cortex for the length of the copy, the only time a
  runner does.
- A server move can't go read-only beside a board move or a project move, and none of those can start once it has.
- Moving back is a full move the other way; there is never a merge of what both sides did.

## Alternatives considered

| Option | Why not chosen |
| ------ | -------------- |
| One board move (0037) per board | Devices, machines and settings stay behind, and every machine joins again |
| Restore from the bucket on the new host | Only a cloud Cortex has a bucket, and nothing turns the old one off or re-points the runners |
| A new `moved` frame on the connection | A runner too old for it can't decode it and drops the connection; a Fleet call answers 404 instead |
| Carry the cookie secret | Each host has its own (a `local` Cortex keeps one in its data dir unless a secret is supplied), and sealing again needs neither |
| Keep `local` sign-in on the new host | It lets in whoever is on that computer, the wrong owner on a shared or always-on machine |
| Start by itself once the work that held it ended | The boards would go read-only at a moment nobody chose, perhaps as the owner works on them |
| Bundle small images into one request | With the images sent before the lock and several at once, the read-only time no longer depends on them |
| Delete the old copy at once | Leaves nothing to go back to if the new host turns out wrong |
| Swap the data while the server runs | Every board's context, cache and timer would have to be rebuilt in place; starting again does it |
