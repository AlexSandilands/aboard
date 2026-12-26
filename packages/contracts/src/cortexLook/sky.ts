// The space around Cortex: the map's stars, which the pages without the web app have too.

/** Evenly spread, and the same every time: a picture drawn twice is the same picture. */
export const noise = (i: number, salt: number) => {
  const v = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453;
  return v - Math.floor(v);
};

/** Three depths of stars. A third of them gather in a band across the sky. */
export const STARS = Array.from({ length: 340 }, (_, i) => {
  const band = i % 3 === 0;
  const x = noise(i, 11);
  const spread = (noise(i, 12) + noise(i, 13) + noise(i, 14)) / 3 - 0.5;
  return {
    x,
    y: band ? 0.78 - x * 0.56 + spread * 0.42 : noise(i, 15),
    depth: i % 11 === 0 ? 0.5 : i % 4 === 0 ? 0.3 : 0.14,
    size: i % 23 === 0 ? 1.25 : i % 5 === 0 ? 0.85 : 0.55,
    light: (band ? 0.2 : 0.16) + noise(i, 16) * 0.42,
    blink: i % 9 === 0 ? 0.3 + noise(i, 17) * 0.6 : 0,
    tint: i % 6 === 0,
  };
});
