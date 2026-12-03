const UNIT_SECONDS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
  w: 604800,
};

/** Render seconds back into a compact human string, e.g. "1h 30m". */
export function formatDuration(seconds: number): string {
  const parts: string[] = [];
  for (const [unit, size] of Object.entries(UNIT_SECONDS).reverse()) {
    if (seconds >= size) {
      const n = Math.floor(seconds / size);
      parts.push(`${n}${unit}`);
      seconds -= n * size;
    }
  }
  return parts.join(" ") || "0s";
}
