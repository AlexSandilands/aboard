# Pasted images

Board tasks: #117, #332 (the Screenshots section).

A screenshot of a bug is often the best description of it. Paste or drop an image into a task's text and it is
stored on the board and written into the text as a pill; agents get its file path from `get_task`.

## How it works

- **Where:** every Markdown editor on a task (description, plan context, step notes) and the description box of
  the new-task palette. Paste (Ctrl/⌘+V) or drop image files onto the text box.
- **In the text:** a token, `![name](attachment:<id>)`. The editor ([rich-editor.md](rich-editor.md)) shows it as
  the same small pill with the name as rendered text does. Thumbnails of the images the text refers to sit under
  rendered text, and under the editor only when it falls back to a plain textarea (which shows the token). A click
  on either opens the image in a preview dialog, where a text's images can be [stepped through](#the-screenshots-section). In the task window ([board-layout](board-layout.md#the-task-window))
  the description and plan context show each image in place instead, at most the column's width
  (`InlineAttachment`, falling back to the pill if it fails to load), and step screenshots get larger thumbnails.
- **While it uploads:** the rich editor shows an "Uploading image…" pill (a node that writes no Markdown), swapped
  for the attachment pill when the upload is done. The swap stays out of the undo history, so one undo takes the
  image out. The textarea shows an `[uploading image N…]` placeholder instead. A failed upload removes either.
- **Shrinking in the browser** (`apps/web/src/lib/attachments.ts`, rules in `attachments.logic.ts`): an image
  over 2560px on its long side is scaled down to that, and one over 1 MB (or of a type the board doesn't store,
  such as BMP) is re-encoded as WebP at quality 0.85, with a canvas. GIFs, which may be animated, and small
  images go up as they are. Whatever is still over 5 MB is refused with a message under the editor.
- **Storing:** `POST /api/attachments?taskId=&filename=` with the image as the body. The server accepts PNG,
  JPEG, GIF and WebP up to 5 MB, checks the leading bytes match the type, writes
  `<data dir>/attachments/<task id>/<id>.<ext>` and a `task_attachments` row. `GET /api/attachments/:id` serves
  it with `nosniff` and a sandbox CSP; behind the guard like the rest of `/api`, so with a token set `<img>` tags
  use the `?token=` query, as SSE does.
- **A task that doesn't exist yet:** the palette uploads without a `taskId` (the row's `task_id` is null, the
  file waits in `attachments/_pending/`). Creating the task claims the images its description refers to and
  moves them into its folder. The server removes unclaimed images older than a day when it starts.
- **On a connected machine** the runner keeps the images of Cortex's tasks it fetches for its agents in
  `attachments/_fetched/` of its own data dir (`keepFetched`), swept after a day like unclaimed ones.
- **Deleting a task** deletes its folder. Deleting a project leaves its folders until the next start, when
  folders of tasks that no longer exist are swept.
- **Agents:** `get_task` lists the task's images under **Images** with absolute paths, so Claude Code can open
  a screenshot as a file. Only `get_task_image` (below) also shows them to agents. Called on [Cortex](cortex.md) itself, whose files an agent
  can't open, it lists their URLs and ids; an agent on a machine gets the machine's paths (below).
- **One image over MCP:** `get_task_image(task, image)` returns one of the task's images as MCP image content, after a
  line with its name. It is for whoever gets only URLs: [connected apps](mcp.md#the-connector), whose network may block
  the board's address, and agents that call Cortex itself. An agent on a machine isn't offered it. Nothing is sent until
  it is asked for, and the image has to be the named task's: another task's or board's is answered as one that doesn't exist.
- **Agents attach images too:** `update_step(step, images: [absolute paths])` stores image files from the
  agent's machine for the task (the screen capture step of a UI task, see [plans.md](plans.md#screen-captures)).
  `AttachmentsService.uploadFromPaths` reads each file, takes the type from its leading bytes (the file name is
  not trusted) and applies the same rules as an upload: PNG, JPEG, GIF or WebP, up to 5 MB, signature checked.
  Every path is checked before any is stored, so one bad path attaches nothing. Each image's token is appended
  to the step's notes, which is what shows its thumbnail under the step. `captions`, one per image in the same order,
  is written as the token's name in place of the file name. A list longer than `images` is refused before anything is
  stored; an image with no caption, or an empty one, keeps its file name. The server doesn't shrink images, so a
  file over 5 MB is refused with a message to save it as JPEG or WebP or scale it down; agents are told to do that
  up front. Cortex can't read an agent's files, so a call made to it directly answers `NEEDS_RUNNER`; on a machine the
  runner reads them and sends them along (below).

## The Screenshots section

A task's screenshots are shown together in a section of its panel and window, so a UI change can be looked over in
Review without starting the app.

- **What is in it.** `planScreenshots` (`packages/contracts/src/screenshots.ts`) lists the images in the plan steps'
  notes, each once: first those of steps whose title says screen capture or screenshot, then the rest in plan order.
  Nothing is stored for it. Images in the description and plan context are left out, since they are usually the bug.
- **Captions.** `imageCaption` shows the token's name as written, or a file name tidied ("menu-open.jpg" reads "Menu
  open").
- **When it shows.** Once the plan has a screenshot, and on a task labelled `ui` in Review with none, folded and reading
  "No screenshots attached" (`sectionApplies`). An image whose file isn't there keeps its place, with the words
  below.
- **The large view** (`ImagePreviewDialog`) opens at the image clicked and steps through the rest with its buttons or
  the arrow keys, stopping at each end, with the caption and "2 of 5" (`imagePreview.logic.ts`). The thumbnails under
  a text (a step's notes, the description) step through that text's images; a pill or an image shown in place opens alone.
- **On the card,** in Review only, a small image mark gives the count (`TaskSummary.screenshots`, counted from the plan
  the summary already reads).

`pnpm sandbox --seed screenshots` has a task in each state.

## In the launch dialogs

The hand-off dialogs (a new T3 Code thread, and its Suggest epics and Fix in → forms) take images too: paste or drop them into the first message, or pick them with the image
button. They are not written into the prompt as tokens: the dialog keeps them as thumbnails under it (a click
previews, × removes), and Send waits for uploads to finish.

- **Uploading:** each image is shrunk and uploaded at once with no `taskId`, so one pasted into a dialog that is
  then closed is swept after a day like any unclaimed image. The launch request carries `attachmentIds` (up to 10,
  in order); the server refuses an id that is gone or belongs to another task, before anything starts.
- **T3 Code:** the server uploads each image to T3 and sends it with the first message
  ([agent-handoff.md](agent-handoff.md#how-the-launch-works)).
- **CLI sessions** take no images yet: a session runs on a machine, where the CLI can't open a path of the board's
  ([agent-sessions.md](agent-sessions.md#starting-a-session)).
- **Whose they are:** a task's launch gives the images to the task once it starts : they are backed up, deleted with it, and listed by `get_task`. A
  Suggest epics launch has no one task, so its images stay unclaimed and are swept after a day; T3 keeps its own
  copy.

## On a connected machine

A task that runs on a connected machine keeps its images on the board: the machine keeps no copy of the task
([ADR 0042](../decisions/0042-runners-pass-every-call-through-to-cortex.md)). An agent there gets them by asking:
`get_task` names each one, and the runner fetches it from the board over its connection into `attachments/_fetched/`
(above), so the paths it is given are the machine's ([Fleet](fleet.md#images)). Images an agent attaches there
(`update_step(images)`) are read by the runner and carried to the board with the call (`prepare` in
`mcp/runnerTools.ts`), which stores them like an upload.

A launch in the machine's T3 Code sends the dialog's images unclaimed (`PUT /fleet/attachments/:id` without
`taskId`), for the machine to upload to its T3 Code; the board gives them to the task once the start is sent, and the
machine sweeps its unclaimed copies after a day.

The task panel gives the images in it the name of the machine the task runs on and a revision (the detail query's
`dataUpdatedAt`) through `AttachmentSourceProvider`; `useImageMissing` loads each image again when the revision moves.
One that doesn't load shows as a dashed pill reading "On <machine>, not here yet" for a task on a machine and "Image
missing" otherwise (`missingImage.logic.ts`), an inline image falls back to that pill, thumbnails leave it out, and the
preview (which reads the task's detail for its revision) shows the same words instead of a broken image until it loads.

## In a cloud server's bucket

[Cortex](cortex.md#the-image) with a bucket copies each image there as well, since Litestream copies only the database.
`integrations/bucket/index.ts` looks every five seconds for images that aren't copied, and tries again a minute after a
failure. They are in a folder beside the database's, `<ABOARD_BUCKET_PATH>-images/<id>.<ext>` for the first board and
[one of its own](cortex.md#several-boards) for every other, so neither program touches the other's files. The `image_copies` table records what is there, and is compared with the bucket at startup and daily.

- **Back on an empty volume**, the database comes first and its images after it, in the background. One that a page or a
  machine asks for before then is fetched at once (`bringImage`).
- **A deleted image** stays in the bucket for seven days, as far back as the database there can be taken, so a board from
  before the deletion finds it.


A board [brought into Cortex](board-moves.md) carries each image by itself, checked against its SHA-256 as the board is
built, so the new board has them in its bucket too. An image with a row and no file isn't brought.

## Backup

The rows go in the task's JSON (`task_attachments`); the files are copied next to the JSON as
`attachments/<task id>/<id>.<ext>`, and removed from the folder when the task or image goes. Images are never
rewritten once copied (the id is the name). Restoring a board (`restoreBoard`) or one task copies the files back
from the backup folder; a single-file dump has no images, and the restore reports how many files were missing.
A row whose ids aren't ids is never turned into a path. See [backup.md](backup.md).

## Decisions

- **Files on disk, not in SQLite.** The database stays small and fast to dump, and agents need a path to open.
- **Shrink in the browser, not on the server.** No image library or ffmpeg to install; the server only checks
  type, size and signature. Agents that attach screenshots shrink them themselves (JPEG or WebP at a sensible
  width); the server refuses what is over the cap rather than re-encoding it.
- **Over MCP, an image is sent as it is stored.** Shrinking it would need an image library (above). Claude's apps cap a
  tool result at about 150,000 characters and don't say whether images count; if a large one fails there, shrinking is
  work of its own.
- **A token in the text, not a column.** The text stays the one source of what is shown where, and it travels
  through copy and backups unchanged. Captions are the token's name for the same reason.
- **Launch images beside the prompt, not in it.** The prompt goes to an agent as written, and a token there would
  mean nothing to it; T3 and the path lines are how agents get them.
- **Project launches leave images unclaimed.** Giving them to each planned task would copy one screenshot onto many
  tasks; the day before the sweep is long enough for the agent to read it.

## Code map

| File                                                 | What it does                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------- |
| `packages/contracts/src/attachments.ts`              | Token helpers, accepted types, limits                         |
| `packages/contracts/src/screenshots.ts`              | A plan's screenshots in order, captions, what counts as UI work |
| `apps/web/src/components/task/ScreenshotsSection.tsx` | The Screenshots section                                      |
| `apps/server/src/services/attachments.ts`            | Upload (also from file paths), read, claim, resolve and claim a launch's images, delete files, sweep |
| `apps/server/src/http/routes/attachments.ts`         | `POST /api/attachments`, `GET /api/attachments/:id`           |
| `apps/server/src/db/migrations/024_task_attachments.sql` | The table                                                 |
| `apps/server/src/services/imageCopies.ts`, `integrations/bucket/` | The copies in a cloud server's bucket            |
| `apps/server/src/services/backup/files.ts`           | Copying images into and out of a backup folder                |
| `apps/web/src/lib/attachments.ts`, `.logic.ts`       | Shrinking before upload                                       |
| `apps/web/src/components/attachments/`               | Paste hook, pill, thumbnails, inline image, preview dialog    |
| `apps/web/src/components/handoff/LaunchImages.tsx`   | The launch dialogs' images (`launchImages.logic.ts`)          |
| `apps/web/src/components/editor/`                    | The editor's attachment and upload nodes                      |
