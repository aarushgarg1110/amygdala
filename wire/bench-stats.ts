// The bench's arithmetic and its sanity check (#94); the runs themselves are by hand.

/** A synthetic ID the bench plants, and a placeholder amygdala would put in its place. */
export const REAL_ID = /CUST-\d{4,}/g;
export const PLACEHOLDER = /\b[A-Z][A-Z0-9]*_[a-z2-7]{6,}\b/g;

/** The nearest-rank percentile `p` (0 to 100) of `values`; NaN for an empty list. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return Number(sorted[rank - 1]);
}

/** `rows` as lines, each column padded to its widest cell; a short row's missing cells are empty. */
export function columns(rows: readonly (readonly string[])[]): string[] {
  const count = Math.max(0, ...rows.map((row) => row.length));
  const widths = [...Array(count).keys()].map((at) =>
    Math.max(...rows.map((row) => (row[at] ?? '').length)),
  );
  return rows.map((row) =>
    widths
      .map((width, at) => (row[at] ?? '').padEnd(width))
      .join('  ')
      .trimEnd(),
  );
}

/**
 * Why a run's numbers can't be trusted: a request that reached the upstream holding a real ID,
 * a reply that kept a placeholder, or nothing measured at all. Empty when the run is sound.
 */
export function insane(reachedUpstream: readonly string[], replies: readonly string[]): string[] {
  if (reachedUpstream.length === 0 || replies.length === 0) return ['nothing was measured'];
  const reasons = new Set<string>();
  for (const body of reachedUpstream) {
    for (const [id] of body.matchAll(REAL_ID)) {
      reasons.add(`a request reached the upstream holding ${id}`);
    }
  }
  for (const reply of replies) {
    for (const [placeholder] of reply.matchAll(PLACEHOLDER)) {
      reasons.add(`a reply kept the placeholder ${placeholder}`);
    }
  }
  return [...reasons];
}
