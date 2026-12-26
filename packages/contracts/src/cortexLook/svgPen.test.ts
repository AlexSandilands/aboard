import { describe, expect, it } from "vitest";
import type { Pen } from "./drawCore.ts";
import { cortexStars, cortexStill } from "./still.ts";
import { drawnAsSvg } from "./svgPen.ts";

describe("drawing as SVG", () => {
  it("gives each shape its light and its dark colour, and one when they are the same", () => {
    const svg = drawnAsSvg("t", (pen, dark) => {
      pen.beginPath();
      pen.moveTo(0, 0);
      pen.lineTo(10, 5.55);
      pen.strokeStyle = dark ? "rgba(255,255,255,1)" : "rgba(0,0,0,0.6)";
      pen.lineWidth = 2;
      pen.stroke();
      pen.beginPath();
      pen.arc(0, 0, 4, 0, Math.PI * 2);
      pen.fillStyle = "rgba(255,0,0,1)";
      pen.fill();
    });
    expect(svg).toBe(
      '<defs></defs><path d="M0 0L10 5.5" style="stroke:light-dark(#0009,#ffff)" stroke-width="2"/>' +
        '<path d="M4 0a4 4 0 1 1 -8 0a4 4 0 1 1 8 0" style="fill:#f00f"/>',
    );
  });

  it("makes one path of lines alike, and keeps them apart across a gradient", () => {
    const svg = drawnAsSvg("t", (pen) => {
      const line = (y: number) => {
        pen.beginPath();
        pen.moveTo(0, y);
        pen.lineTo(1, y);
        pen.strokeStyle = "rgba(0,0,0,1)";
        pen.stroke();
      };
      line(1);
      line(2);
      const glow = pen.createRadialGradient(0, 0, 1, 0, 0, 5);
      glow.addColorStop(0, "rgba(1,2,3,0.25)");
      pen.fillStyle = glow;
      pen.fill();
      line(3);
    });
    expect(svg.match(/<path/g)).toHaveLength(3);
    expect(svg).toContain('d="M0 1L1 1M0 2L1 2"');
    expect(svg).toContain('<radialGradient id="t0" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="5" fr="1">');
    expect(svg).toContain('<stop offset="0" style="stop-color:rgba(1,2,3,0.25)"/>');
  });

  it("clips and moves as the canvas would, until restored", () => {
    const svg = drawnAsSvg("t", (pen) => {
      pen.save();
      pen.translate(3, 4);
      pen.beginPath();
      pen.rect(0, 0, 2, 2);
      pen.clip();
      pen.scale(1, 0.5);
      pen.fill();
      pen.restore();
      pen.fill();
    });
    expect(svg).toMatch(
      /<g clip-path="url\(#t0\)"><path [^>]*transform="matrix\(1 0 0 0.5 3 4\)"\/><\/g><path [^>]*"\/>$/,
    );
    expect(svg).toContain('<clipPath id="t0"><path d="M0 0h2v2h-2z" transform="matrix(1 0 0 1 3 4)"/></clipPath>');
  });

  it("puts back the colours and the width a restore would", () => {
    const svg = drawnAsSvg("t", (pen) => {
      pen.strokeStyle = "rgba(0,0,0,1)";
      pen.lineWidth = 3;
      pen.beginPath();
      pen.lineTo(1, 1);
      pen.save();
      pen.strokeStyle = "rgba(255,0,0,1)";
      pen.lineWidth = 1;
      pen.restore();
      pen.stroke();
    });
    expect(svg).toContain('style="stroke:#000f" stroke-width="3"');
  });

  it("refuses a drawing with other shapes in dark than in light", () => {
    const dots = (pen: Pen, ...at: number[]) => {
      pen.fillStyle = "rgba(0,0,0,1)";
      for (const x of at) {
        pen.beginPath();
        pen.arc(x, 0, 1, 0, Math.PI * 2);
        pen.fill();
      }
    };
    expect(() => drawnAsSvg("t", (pen, dark) => (dark ? dots(pen, 1, 2) : dots(pen, 1)))).toThrow("other shapes");
    expect(() => drawnAsSvg("t", (pen, dark) => (dark ? dots(pen, 1) : dots(pen, 1, 2)))).toThrow("other shapes");
    expect(() => drawnAsSvg("t", (pen, dark) => dots(pen, dark ? 2 : 1))).toThrow("other shapes");
  });

  it.each<[string, (pen: Pen) => void]>([
    ["a dashed line", (pen) => pen.setLineDash([3, 5])],
    ["with globalAlpha", (pen) => ((pen.globalAlpha = 0.5), pen.fill())],
    ["part of a circle backwards", (pen) => pen.arc(0, 0, 1, 0, 2, true)],
    ["joined to a line", (pen) => (pen.lineTo(1, 1), pen.arc(0, 0, 1, 0, Math.PI * 2))],
    ["joined to a line", (pen) => (pen.moveTo(1, 1), pen.arc(0, 0, 1, 0, 2))],
    ["a clip inside a clip", (pen) => (pen.clip(), pen.clip())],
    ["around two points", (pen) => pen.createRadialGradient(0, 0, 1, 2, 0, 5)],
    ["isn't rgba()", (pen) => ((pen.fillStyle = "red"), pen.fill())],
    ["a line in a gradient", (pen) => ((pen.strokeStyle = pen.createRadialGradient(0, 0, 1, 0, 0, 5)), pen.stroke())],
    ["an ellipse", (pen) => pen.ellipse(0, 0, 2, 1, 0, 0, Math.PI * 2)],
  ])("refuses what it can't draw: %s", (what, draw) => {
    expect(() => drawnAsSvg("t", draw)).toThrow(what);
  });
});

describe("the still of Cortex", () => {
  it("is the same each time, whole, and refers to nothing that isn't in it", () => {
    const still = cortexStill();
    expect(cortexStill()).toBe(still);
    expect(still).not.toMatch(/NaN|undefined|Infinity/);
    const ids = new Set([...still.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
    const used = [...still.matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(4);
    expect(used.filter((id) => !ids.has(id))).toEqual([]);
    expect(still).not.toMatch(/<script|url\((?!#)|href/);
  });

  it("stays small enough to send with every page", () => {
    expect(cortexStill().length + cortexStars().length).toBeLessThan(80_000);
  });
});
