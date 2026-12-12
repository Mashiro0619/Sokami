/** Plain-text fuzzy scorer for session titles (does NOT split on `/` like file `basename()`). */
export function scoreTextMatch(candidateText: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (q === "") return 100;
  const lower = candidateText.toLowerCase();
  if (lower === q) return 1000;
  if (lower.startsWith(q)) return 850 - (lower.length - q.length) * 0.5;
  const idx = lower.indexOf(q);
  if (idx !== -1) return 700 - idx * 2 - (lower.length - q.length) * 0.2;

  let qi = 0;
  let score = 300;
  let prevMatched = -2;
  for (let pi = 0; pi < lower.length && qi < q.length; pi++) {
    if (lower[pi] === q[qi]) {
      if (pi === prevMatched + 1) score += 12;
      if (pi === 0 || /[\s/_-]/.test(lower[pi - 1] ?? "")) score += 15;
      prevMatched = pi;
      qi += 1;
    }
  }
  return qi === q.length ? score - lower.length * 0.2 : -1;
}
