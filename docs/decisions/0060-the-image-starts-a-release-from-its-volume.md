# 0060 The image starts a newer release from its volume, so a hosted Cortex updates itself too

Status: Accepted. Asked for by the owner on 2026-12-30 (Alex): one generic button for an update when Cortex is hosted (#590)

Builds on [0057](0057-cortex-updates-itself-and-comes-back-by-itself.md), whose order, copy, trial and way back it keeps, and
on [0025](0025-cortex-cloud-server.md), which made the image.

## Context

**Update now** was only for a Cortex that its background service runs. A hosted one got steps: change the image's tag, at a
place that differs for each host. A container can't replace its own image. Only its host can, through an API of its own and
with a key that can also delete the server.

What a container has is a volume, which outlives it, and a host that starts it again when it ends.

## Decision

**A new version is started from the volume.** The headless server's release that machines install has the same server as the
image. Cortex downloads it onto its volume, ends, and the image starts it from there. The button is the same on every host, and
nothing asks which host it is or for its key. The image is the first version and the launcher of the later ones.

### Which server runs

The image's entry point decides, at each start:

| On the volume | What runs |
| --- | --- |
| No release | The image's |
| A release newer than the image | The release. The image may have been redeployed at its old tag, and older code can't open newer data |
| A release as old as the image, or older | The image's: the owner set a newer tag. The release is removed |
| A release that needs a newer image than this one | Nothing: the start stops and names the version to set |

The image's own server isn't started on data a newer version has changed, such as a bucket's after the volume was lost. The
start stops then too, and says to set that version's tag or a newer one. It can't name it.

### The order

Cortex downloads, checks and waits as in 0057. The rest is the entry point's, as nothing else runs while no server does:

1. Cortex writes the mark, at a new first stage, `asked`, and ends with a failure, for the host to start the container again.
2. The entry point copies all data, puts the mark at `trying`, points at the release and starts it.
3. The new version decides as it does in the service: once every board has opened, it removes the mark.
4. When it hasn't after three starts, or a start can't be counted because the disk is full, the entry point puts the copy back and
   starts the version before.

A runner inside this Cortex isn't in the copy, as it is in the service's. It opens its databases only after step 3, and its folder needn't be
on the volume, so a copy that went with a container would keep the boards from coming back.

All of that is before Litestream opens a database. A database that was put back loses what Litestream kept beside it, so that it
sends the bucket a whole new copy. The bucket then ends with the old version's data, and what the new one made of it in between
stays in its history.

**While a version is on trial the entry point stays**, as the parent of Litestream or of the server, instead of becoming it. It is
the container's first process, which nothing inside can end, so only it can end a version that hangs (after 15 minutes). It
also starts the next try itself, so that a failed update needs no more of the host than one start. It leaves with the server it
tried, and the next start has nothing above the server again.

**A stop at any moment** goes on from the mark: `asked` copies, `copying` was cut short and changes nothing, `trying` counts one
more start, `back` puts the copy back. A full disk may keep `back` from being written, so `trying` with `current` not at the new
version means the same. A host that doesn't start the container again leaves it at `asked`, and the next start by
hand goes on.

### What a release needs of the image

Node, Litestream and the entry point are always the image's. `IMAGE_LEVEL` (`updates/imageLevel.ts`) counts what they offer. The
image knows its own, and each release has the one it was built with in a file. It goes up with a release that needs something
the images before it don't have: a newer Node, another place for a database that Litestream is told of, a list of boards the entry
point can't read any more, a variable it sets.

A release with a higher number than the image's, or none, isn't switched to. The page says that this version needs a new image, and
shows the steps. That is known only once the release is downloaded, as nothing else of a release says it.

### Root

The entry point starts as root, to take over the volume. It loads no code from the volume. The release is run, with `--version` too, only as the
image's user. The health check, which runs as root, looks whether the mark is there and reads nothing.

### Health checks

The image's own check says healthy while an update is under way, so that no host ends a version on trial for not answering yet.
A trial ends by itself, so it can't say so for ever.

A host that asks `/api/health` itself, as Railway does, gets the same from the entry point (#730). Railway ends a container that
misses three checks in a row, some two minutes, and each such end took one of the three tries, so a large board's update could go
back with nothing wrong with it. The entry point answers on the server's port while it copies the data, tries the new version
and puts the old one back. It says 200 to `/api/health`, with a body that no client takes for a server, and 503 to all else.

Only one of the two can listen. The new version writes `update/wants-port` when it is ready to, the entry point then lets go,
and the version tries again until the port is free. When it ends without having shown that it works, the entry point answers again.
An image from before this has nothing on the port, so the version gets it at once. When the entry point can't have the port, it
logs that and the update goes on.

An end by the host at another moment still goes on, or back, as after any other stop.

## What this doesn't cover

- **A container without a volume, or with one in memory.** The release would go with it, and so does the data. The page shows the steps, and why.
- **Automatic updates.** Only the button updates.
- **The first image with this.** It has to be set by hand once.
- **New versions of Node, Litestream and Alpine.** They come with a new image only, so setting a newer tag now and then is still
  worth it. The page shows the image's version when it isn't the one that runs.

## Consequences

- The image's tag no longer says which version runs. `/api/health` and Settings do.
- After a loss of the volume, the image's tag has to be at least the version that wrote the bucket.
- A `sign-in` command in the container runs the server that has the data, not the image's.
- What 0057 says of formats that another version reads now holds for the image too: an old entry point reads what a new release
  writes, and the other way round.
- The server's release has one more file, and its tarball for Linux is also what a hosted Cortex runs.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Keep a host's key and change the tag through its API | One integration for each host, and a key that can delete the server, kept to save a few clicks (0057) |
| Call an address the owner fills in (a deploy hook, Watchtower) | Railway has none that changes a tag, and Cortex couldn't say how it went or bring the old version back |
| A tarball made for the image | One more file in each release, for what the existing one has already |
| The release's own Node | It is built for glibc, and the image is Alpine |
| The release for the computer's own kind | Without its Node they are all the same. By its name, a volume moved from x64 to arm64 would hold a release the image takes for none, and could lose |
| Copy the data in the server, as it stops | Litestream still has the databases open, and a host that gives 30 seconds to stop would cut it short |
| Always stay above the server | Some 40 MB for a process that does nothing outside an update |
| Have Railway run the image's own check (its Health Command) | Set by hand on each server, as `.railway/railway.ts` can't say it, and no help on another host that asks an address |
| Have the server listen before it opens its boards | It can't answer while it brings a large board up to date, which keeps its only thread busy |
| Leave each try to the host | Some give up after a few, or wait longer each time, and none ends a version that hangs |
