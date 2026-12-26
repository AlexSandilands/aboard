import type { Rgb } from "@repo/contracts/cortex-look";

let probe: CanvasRenderingContext2D | null = null;
/** A CSS colour as numbers, so it can be mixed and faded. */
export function rgbOf(css: string): Rgb {
  probe ??= Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", {
    willReadFrequently: true,
  })!;
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = css;
  probe.fillRect(0, 0, 1, 1);
  const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
  return [r!, g!, b!];
}
