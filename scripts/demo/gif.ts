/**
 * A GIF encoder for the film. The usual ones spend most of a GIF this long on the grain they dither with, new on every
 * frame. This one knows what it is given: long still stretches, and dark gradients that would band without any grain.
 * So the grain is a fixed pattern that stays where it is, a pixel is only drawn again once it has really changed, and
 * colours too close to tell apart may stand in for each other where that makes the file smaller.
 */
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

export interface GifOptions {
  width: number;
  height: number;
  fps: number;
  /** Each has colours of its own. */
  scenes: readonly GifScene[];
}

export interface GifScene {
  /** Its first frame. */
  first: number;
  /**
   * How far from the right colour, as a distance in `LIFT`ed RGB, a pixel may be: left as it was while a new frame
   * moves on (`still`), and to make the file smaller (`loss`).
   */
  still: number;
  loss: number;
  /** How many colours: one less than a power of two, up to 255. Fewer make shorter codes. */
  colours: number;
  /** How much grain hides the steps between them: 1, or 0 for none. */
  grain: number;
}

interface Job extends Omit<GifOptions, "scenes">, GifScene {
  dir: string;
  from: number;
  to: number;
}

/** Dark tones are further apart to the eye than their numbers say, so distances are taken between these. */
const LIFT = Float32Array.from({ length: 256 }, (_, v) => 255 * (v / 255) ** 0.62);

/** 8x8 Bayer, from -0.5 to 0.5: the grain. */
const GRAIN = Float32Array.from({ length: 64 }, (_, i) => {
  let x = i & 7;
  let y = i >> 3;
  let v = 0;
  for (let bit = 0; bit < 3; bit++) {
    v = (v << 2) | (((x ^ y) & 1) << 1) | (y & 1);
    x >>= 1;
    y >>= 1;
  }
  return (v + 0.5) / 64 - 0.5;
});

/** The frames from `from` to `to` (not included), as raw RGB, one at a time. */
async function* readFrames({ dir, from, to, width, height, fps }: Job): AsyncGenerator<Buffer> {
  const size = width * height * 3;
  const reader = spawn(
    "ffmpeg",
    [
      "-loglevel",
      "error",
      "-framerate",
      String(fps),
      "-start_number",
      String(from),
      "-i",
      join(dir, "%05d.png"),
    ].concat(["-frames:v", String(to - from), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]),
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  let frame = Buffer.allocUnsafe(size);
  let filled = 0;
  for await (const chunk of reader.stdout as AsyncIterable<Buffer>) {
    for (let at = 0; at < chunk.length;) {
      const part = Math.min(size - filled, chunk.length - at);
      chunk.copy(frame, filled, at, at + part);
      filled += part;
      at += part;
      if (filled === size) {
        yield frame;
        frame = Buffer.allocUnsafe(size);
        filled = 0;
      }
    }
  }
}

/** Colours are counted in cells of 5 bits a channel, finer where it is dark, as nearly all of the film is. */
const cellOf = (r: number, g: number, b: number) => ((LIFT[r]! >> 2) << 12) | ((LIFT[g]! >> 2) << 6) | (LIFT[b]! >> 2);
const CELLS = 1 << 18;

/** The scene's colours: a median cut over what its frames show, then a few rounds of moving each to its middle. */
function paletteOf(frames: readonly Buffer[], colours: number): Float32Array {
  const count = new Float32Array(CELLS);
  const sums = new Float32Array(CELLS * 3);
  for (const frame of frames) {
    for (let p = 0; p < frame.length; p += 3) {
      const cell = cellOf(frame[p]!, frame[p + 1]!, frame[p + 2]!);
      count[cell]!++;
      for (let c = 0; c < 3; c++) sums[cell * 3 + c]! += LIFT[frame[p + c]!]!;
    }
  }
  // A colour counts for less than its share, or the background would have all of them.
  const points: { c: [number, number, number]; n: number }[] = [];
  for (let cell = 0; cell < CELLS; cell++) {
    const n = count[cell]!;
    if (n < 3) continue;
    points.push({ c: [sums[cell * 3]! / n, sums[cell * 3 + 1]! / n, sums[cell * 3 + 2]! / n], n: n ** 0.45 });
  }
  const spread = (box: typeof points) => {
    const mean = [0, 1, 2].map((k) => box.reduce((s, p) => s + p.c[k]! * p.n, 0) / box.reduce((s, p) => s + p.n, 0));
    const off = [0, 1, 2].map((k) => box.reduce((s, p) => s + (p.c[k]! - mean[k]!) ** 2 * p.n, 0));
    const axis = off.indexOf(Math.max(...off));
    return { box, mean, axis, off: off[axis]! };
  };
  const boxes = [spread(points)];
  while (boxes.length < colours) {
    boxes.sort((a, b) => a.off - b.off);
    const { box, mean, axis, off } = boxes.pop()!;
    if (off <= 0) {
      boxes.push({ box, mean, axis, off });
      break;
    }
    boxes.push(
      spread(box.filter((p) => p.c[axis]! <= mean[axis]!)),
      spread(box.filter((p) => p.c[axis]! > mean[axis]!)),
    );
  }
  const palette = new Float32Array(colours * 3);
  boxes.forEach(({ mean }, i) => palette.set(mean, i * 3));
  for (let round = 0; round < 6; round++) {
    const next = new Float64Array(colours * 4);
    for (const { c, n } of points) {
      const i = nearest(palette, c[0], c[1], c[2]) * 4;
      for (let k = 0; k < 3; k++) next[i + k]! += c[k]! * n;
      next[i + 3]! += n;
    }
    for (let i = 0; i < colours; i++) {
      const n = next[i * 4 + 3]!;
      if (n > 0) for (let k = 0; k < 3; k++) palette[i * 3 + k] = next[i * 4 + k]! / n;
    }
  }
  return palette;
}

function nearest(palette: Float32Array, r: number, g: number, b: number): number {
  let best = 0;
  let least = Infinity;
  for (let i = 0; i < palette.length; i += 3) {
    const d = (palette[i]! - r) ** 2 + (palette[i + 1]! - g) ** 2 + (palette[i + 2]! - b) ** 2;
    if (d < least) {
      least = d;
      best = i;
    }
  }
  return best / 3;
}

/** The nearest colour to any, worked out once per cell. */
function matcher(palette: Float32Array) {
  const known = new Int16Array(CELLS).fill(-1);
  return (r: number, g: number, b: number) => {
    const cell = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
    let i = known[cell]!;
    if (i < 0) {
      i = nearest(palette, (r >> 2) * 4 + 2, (g >> 2) * 4 + 2, (b >> 2) * 4 + 2);
      known[cell] = i;
    }
    return i;
  };
}

/** GIF's LZW, which may take a run it already has where the colours are `near` enough to the right ones. */
function squeeze(
  pixels: Uint8Array,
  depth: number,
  near: (wanted: number, instead: number, at: number) => number,
  loss: number,
): Buffer {
  const out: number[] = [];
  /** Starts the table over, and one more ends the picture. */
  const over = 1 << depth;
  let bits = 0;
  let held = 0;
  let size = depth + 1;
  const put = (code: number) => {
    bits |= code << held;
    held += size;
    while (held >= 8) {
      out.push(bits & 255);
      bits >>>= 8;
      held -= 8;
    }
  };
  // Each run's continuations, as linked lists: its first, and the next one beside it.
  const child = new Int16Array(4096);
  const beside = new Int16Array(4096);
  const ends = new Uint8Array(4096);
  let next = over + 2;
  const clear = () => {
    child.fill(-1);
    next = over + 2;
  };
  clear();
  put(over);
  let run = pixels[0]!;
  let spent = 0;
  for (let at = 1; at < pixels.length; at++) {
    const wanted = pixels[at]!;
    let exact = -1;
    let close = -1;
    let least = Infinity;
    for (let c = child[run]!; c >= 0; c = beside[c]!) {
      if (ends[c] === wanted) {
        exact = c;
        break;
      }
      const d = loss > 0 ? near(wanted, ends[c]!, at) : Infinity;
      if (d < least) {
        least = d;
        close = c;
      }
    }
    // What a run may be off by in all is held down too, or a smooth part would come out as streaks.
    if (exact < 0 && least <= loss && spent + least <= loss * 5) {
      exact = close;
      spent += least;
    }
    if (exact >= 0) {
      run = exact;
      continue;
    }
    put(run);
    spent = 0;
    if (next < 4096) {
      if (next === 1 << size && size < 12) size++;
      ends[next] = wanted;
      beside[next] = child[run]!;
      child[run] = next++;
    } else {
      put(over);
      clear();
      size = depth + 1;
    }
    run = wanted;
  }
  put(run);
  if (next === 1 << size && size < 12) size++;
  put(over + 1);
  if (held > 0) out.push(bits & 255);
  const blocks: number[] = [depth];
  for (let i = 0; i < out.length; i += 255) {
    const part = out.slice(i, i + 255);
    blocks.push(part.length, ...part);
  }
  blocks.push(0);
  return Buffer.from(blocks);
}

/** One scene, as the GIF's image blocks. Each starts by drawing all of the frame, so none needs the one before. */
async function scene(job: Job): Promise<{ data: Buffer; frames: number; drawn: number }> {
  const { width, height, still, loss, fps, colours } = job;
  const depth = Math.ceil(Math.log2(colours + 1));
  /** The index that leaves a pixel as it was. */
  const CLEAR = (1 << depth) - 1;
  const frames: Buffer[] = [];
  for await (const frame of readFrames(job)) frames.push(frame);
  const every = Math.max(1, Math.floor(frames.length / 24));
  const palette = paletteOf(
    frames.filter((_, i) => i % every === 0 || i === frames.length - 1),
    colours,
  );
  const match = matcher(palette);
  const table = Buffer.alloc(3 << depth);
  for (let i = 0; i < colours * 3; i++) table[i] = Math.round(255 * (Math.max(0, palette[i]!) / 255) ** (1 / 0.62));
  const size = width * height;
  /** What is on screen, and for how long it has been off by a little. */
  const shown = new Uint8Array(size);
  const waiting = new Uint8Array(size);
  const target = new Uint8Array(size);
  const parts: Buffer[] = [];
  let hold = 0;
  let drawn = 0;
  let pending: { head: Buffer; body: Buffer } | null = null;
  const flush = () => {
    if (!pending) return;
    const delay = Math.round(((hold + 1) * 100) / fps);
    pending.head.writeUInt16LE(delay, 4);
    parts.push(pending.head, pending.body);
    drawn++;
    hold = 0;
  };
  /** Whether the pixel is much like those beside it, two away. */
  const smooth = (frame: Buffer, i: number, x: number, y: number) => {
    const a = (y > 1 && x > 1 ? i - 2 * width - 2 : i) * 3;
    const b = (y < height - 2 && x < width - 2 ? i + 2 * width + 2 : i) * 3;
    const c = (y > 1 && x < width - 2 ? i - 2 * width + 2 : i) * 3;
    const d = (y < height - 2 && x > 1 ? i + 2 * width - 2 : i) * 3;
    const far = (p: number, q: number) =>
      Math.max(
        Math.abs(frame[p]! - frame[q]!),
        Math.abs(frame[p + 1]! - frame[q + 1]!),
        Math.abs(frame[p + 2]! - frame[q + 2]!),
      );
    return far(a, b) < 16 && far(c, d) < 16;
  };
  for (const [n, frame] of frames.entries()) {
    let left = width;
    let right = -1;
    let top = height;
    let bottom = -1;
    for (let i = 0, p = 0; i < size; i++, p += 3) {
      const x = i % width;
      const y = (i / width) | 0;
      const r = LIFT[frame[p]!]!;
      const g = LIFT[frame[p + 1]!]!;
      const b = LIFT[frame[p + 2]!]!;
      if (n > 0) {
        const s = shown[i]! * 3;
        const off = (palette[s]! - r) ** 2 + (palette[s + 1]! - g) ** 2 + (palette[s + 2]! - b) ** 2;
        // Close enough for now. One that stays off is put right in the end, a few pixels a frame.
        if (off <= still * still) {
          if (off <= 9 || ++waiting[i]! < 10 + ((x * 7 + y * 13) & 7)) {
            target[i] = CLEAR;
            continue;
          }
        }
      }
      waiting[i] = 0;
      let to = match(r, g, b);
      const q = to * 3;
      const miss = Math.abs(palette[q]! - r) + Math.abs(palette[q + 1]! - g) + Math.abs(palette[q + 2]! - b);
      // Grain only where no colour is right, and no more of it than the colour is off; never on an edge, so not in text.
      if (job.grain > 0 && miss > 2.5 && smooth(frame, i, x, y)) {
        const grain = GRAIN[((y & 7) << 3) | (x & 7)]! * Math.min(14, miss * 2) * job.grain;
        const grained = (v: number) => Math.min(255, Math.max(0, v + grain));
        to = match(grained(r), grained(g), grained(b));
      }
      if (n > 0 && to === shown[i]) {
        target[i] = CLEAR;
        continue;
      }
      target[i] = to;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
    if (right < 0) {
      hold++;
      continue;
    }
    flush();
    const w = right - left + 1;
    const h = bottom - top + 1;
    const pixels = new Uint8Array(w * h);
    for (let y = 0; y < h; y++)
      pixels.set(target.subarray((top + y) * width + left, (top + y) * width + left + w), y * w);
    const near = (wanted: number, instead: number, at: number) => {
      const i = (top + ((at / w) | 0)) * width + left + (at % w);
      const p = i * 3;
      const colour = instead === CLEAR ? (n === 0 ? -1 : shown[i]!) : instead;
      // A pixel that is to stay may be drawn again only as what it is.
      if (colour < 0) return Infinity;
      if (wanted === CLEAR) return instead === shown[i] ? 0 : Infinity;
      const q = colour * 3;
      return Math.sqrt(
        (palette[q]! - LIFT[frame[p]!]!) ** 2 +
          (palette[q + 1]! - LIFT[frame[p + 1]!]!) ** 2 +
          (palette[q + 2]! - LIFT[frame[p + 2]!]!) ** 2,
      );
    };
    const body = squeeze(pixels, depth, near, loss);
    // What the lossy runs really put on screen is what the next frame starts from.
    unpack(body, (at, colour) => {
      if (colour !== CLEAR) shown[(top + ((at / w) | 0)) * width + left + (at % w)] = colour;
    });
    const head = Buffer.alloc(18);
    head.set([0x21, 0xf9, 4, n === 0 ? 0x04 : 0x05, 0, 0, CLEAR, 0, 0x2c]);
    head.writeUInt16LE(left, 9);
    head.writeUInt16LE(top, 11);
    head.writeUInt16LE(w, 13);
    head.writeUInt16LE(h, 15);
    head[17] = 0x80 | (depth - 1);
    pending = { head: Buffer.concat([head, table]), body };
  }
  flush();
  return { data: Buffer.concat(parts), frames: frames.length, drawn };
}

/** Reads LZW back, a pixel at a time. */
function unpack(body: Buffer, draw: (at: number, colour: number) => void) {
  const data: number[] = [];
  const over = 1 << body[0]!;
  for (let i = 1; body[i]! > 0; i += body[i]! + 1) for (let k = 1; k <= body[i]!; k++) data.push(body[i + k]!);
  const before = new Int16Array(4097);
  const ends = new Uint8Array(4097);
  const starts = new Uint8Array(4097);
  const lengths = new Uint16Array(4097);
  for (let i = 0; i < over; i++) {
    before[i] = -1;
    ends[i] = i;
    starts[i] = i;
    lengths[i] = 1;
  }
  let size = body[0]! + 1;
  let next = over + 2;
  let last = -1;
  let bits = 0;
  let held = 0;
  let at = 0;
  let read = 0;
  for (;;) {
    while (held < size) {
      bits |= data[read++]! << held;
      held += 8;
    }
    const code = bits & ((1 << size) - 1);
    bits >>>= size;
    held -= size;
    if (code === over + 1) return;
    if (code === over) {
      size = body[0]! + 1;
      next = over + 2;
      last = -1;
      continue;
    }
    if (last >= 0 && next < 4096) {
      before[next] = last;
      starts[next] = starts[last]!;
      lengths[next] = lengths[last]! + 1;
      ends[next] = code === next ? starts[last]! : starts[code]!;
      next++;
      if (next === 1 << size && size < 12) size++;
    }
    const length = lengths[code]!;
    for (let c = code, k = length - 1; k >= 0; k--, c = before[c]!) draw(at + k, ends[c]!);
    at += length;
    last = code;
  }
}

/** Encodes `frames` numbered PNGs in `dir`, a scene per worker, and says what each came to. */
export async function encodeGif(dir: string, frames: number, out: string, options: GifOptions): Promise<number[]> {
  const { scenes, ...rest } = options;
  const jobs = scenes.map((s, i): Job => ({ ...rest, ...s, dir, from: s.first, to: scenes[i + 1]?.first ?? frames }));
  const done: { data: Uint8Array }[] = [];
  const queue = [...jobs.entries()];
  // Not every core: someone may be using the computer.
  const workers = Math.min(jobs.length, Math.max(1, Math.floor(availableParallelism() / 2)));
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [i, job] = next;
      done[i] = await new Promise((resolve, reject) => {
        const worker = new Worker(fileURLToPath(import.meta.url), { workerData: job });
        worker.once("message", resolve);
        worker.once("error", reject);
      });
    }
  };
  await Promise.all(Array.from({ length: workers }, work));
  const file = createWriteStream(out);
  const head = Buffer.alloc(13);
  head.write("GIF89a");
  head.writeUInt16LE(options.width, 6);
  head.writeUInt16LE(options.height, 8);
  head[10] = 0x70;
  file.write(head);
  // Again and again, for ever.
  file.write(Buffer.from([0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0"), 3, 1, 0, 0, 0]));
  for (const { data } of done) file.write(data);
  await new Promise((resolve) => file.end(Buffer.from([0x3b]), () => resolve(undefined)));
  return done.map(({ data }) => data.length);
}

// oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker thread's port, not a window
if (!isMainThread) parentPort!.postMessage(await scene(workerData as Job));
