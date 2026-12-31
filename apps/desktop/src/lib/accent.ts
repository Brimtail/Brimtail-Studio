// The accent colour as it's shown. The colours are picked for the dark theme; on white they're too
// faint to see, so the light theme uses a stronger version of the same colour.
const AIM = 4.5; // readable as text on white

function rgb(hex: string): [number, number, number] | null {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((x) => x + x).join("");
  return /^[0-9a-fA-F]{6}/.test(h) ? ([0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as [number, number, number]) : null;
}
const light = (c: number[]) => {
  const [r, g, b] = c.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** How well a colour stands out on white (1 = not at all, 21 = black). */
export const onWhite = (hex: string) => 1.05 / (light(rgb(hex) ?? [1, 1, 1]) + 0.05);

export function accentFor(hex: string, theme: "dark" | "light"): string {
  const c = rgb(hex);
  if (theme === "dark" || !c || onWhite(hex) >= AIM) return hex;
  const max = Math.max(...c), min = Math.min(...c), d = max - min;
  let l = (max + min) / 2;
  const s0 = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  const h = d === 0 ? 0 : max === c[0] ? ((c[1] - c[2]) / d + 6) % 6 : max === c[1] ? (c[2] - c[0]) / d + 2 : (c[0] - c[1]) / d + 4;
  const s = s0 < 0.12 ? s0 : Math.min(1, s0 * 1.1); // greys stay grey
  let out = hex;
  while (l > 0.05 && onWhite(out) < AIM) {
    l -= 0.01;
    const k = (1 - Math.abs(2 * l - 1)) * s, x = k * (1 - Math.abs((h % 2) - 1)), m = l - k / 2;
    const [r, g, b] = [[k, x, 0], [x, k, 0], [0, k, x], [0, x, k], [x, 0, k], [k, 0, x]][Math.floor(h) % 6];
    out = "#" + [r, g, b].map((v) => Math.round((v + m) * 255).toString(16).padStart(2, "0")).join("");
  }
  return out;
}
