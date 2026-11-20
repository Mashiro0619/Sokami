// Reads a colour token of the current theme as `#rrggbb`, whatever notation the style sheet wrote it in.

/** Throws when the token is not defined, not a colour, or not opaque. */
export function readTokenColor(name: `--${string}`): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!CSS.supports("color", value)) throw new Error(`token "${name}" is not a color: "${value}"`);
  // One pixel filled with the colour, read back as sRGB.
  const context = new OffscreenCanvas(1, 1).getContext("2d");
  if (context === null) throw new Error("2d context is unavailable");
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
  // The main process only takes `#rrggbb`: a colour with transparency cannot be written that way.
  if (a !== 255) throw new Error(`token "${name}" is not opaque: "${value}"`);
  return `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}
