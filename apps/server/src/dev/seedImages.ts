import { crc32, deflateSync } from "node:zlib";

// Pictures for the example data: a made-up shop's cart drawn from rectangles, so the repo carries no image files.

type Colour = readonly [number, number, number];
type Rect = readonly [x: number, y: number, width: number, height: number, colour: Colour];

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
}

/** A PNG of `rects` painted over each other. */
function png(width: number, height: number, rects: readonly Rect[]): Buffer {
  const stride = 1 + width * 3;
  const pixels = Buffer.alloc(stride * height);
  for (const [left, top, w, h, colour] of rects) {
    for (let y = Math.max(0, top); y < Math.min(height, top + h); y++) {
      for (let x = Math.max(0, left); x < Math.min(width, left + w); x++) {
        pixels.set(colour, y * stride + 1 + x * 3);
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  // 8 bits a channel, RGB.
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The cart page at a size, light or dark: a header, three lines of goods and the pay button. */
export function cartPicture(width: number, height: number, dark: boolean): Buffer {
  const page: Colour = dark ? [24, 24, 30] : [250, 250, 252];
  const card: Colour = dark ? [40, 40, 50] : [255, 255, 255];
  const edge: Colour = dark ? [62, 62, 76] : [222, 222, 230];
  const text: Colour = dark ? [214, 214, 224] : [52, 52, 64];
  const accent: Colour = [124, 92, 240];
  const pad = Math.round(width * 0.06);
  const row = Math.round(height * 0.19);
  const inner = width - pad * 2;
  const rects: Rect[] = [
    [0, 0, width, height, page],
    [0, 0, width, Math.round(height * 0.1), card],
    [0, Math.round(height * 0.1), width, 2, edge],
    [pad, Math.round(height * 0.04), Math.round(inner * 0.3), Math.round(height * 0.025), text],
  ];
  for (let i = 0; i < 3; i++) {
    const top = Math.round(height * 0.15) + i * (row + Math.round(height * 0.02));
    const thumb = Math.round(row * 0.7);
    const at = pad + Math.round(row * 0.15);
    rects.push(
      [pad, top, inner, row, edge],
      [pad + 2, top + 2, inner - 4, row - 4, card],
      [at, top + Math.round(row * 0.15), thumb, thumb, [150 + i * 35, 170 - i * 25, 210 - i * 40]],
      [at + thumb + 20, top + Math.round(row * 0.3), Math.round(inner * 0.35), Math.round(row * 0.12), text],
      [at + thumb + 20, top + Math.round(row * 0.55), Math.round(inner * 0.2), Math.round(row * 0.1), edge],
    );
  }
  rects.push([pad, Math.round(height * 0.84), inner, Math.round(height * 0.09), accent]);
  return png(width, height, rects);
}
