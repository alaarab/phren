/** Levenshtein distance: the fewest single-character edits that turn `a` into `b`. */
export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

/**
 * The candidate a mistyped name most likely meant, or nothing when none is close: names of four letters or
 * fewer allow one edit, longer ones two, so a stray word is not answered with noise.
 */
export function closestName(typed: string, candidates: readonly string[]): string | undefined {
  const word = typed.toLowerCase();
  if (!word || word.startsWith("-")) return undefined;
  const limit = word.length <= 4 ? 1 : 2;
  let best: { name: string; distance: number } | undefined;
  for (const candidate of candidates) {
    const distance = editDistance(word, candidate);
    if (distance <= limit && (!best || distance < best.distance)) best = { name: candidate, distance };
  }
  return best?.name;
}

/** `Unknown issue subcommand: viwe` / `Did you mean: phren issue show` / the usage. */
export function unknownSubcommand(command: string, typed: string, known: readonly string[], usage: string): string {
  const suggestion = closestName(typed, known);
  return `Unknown ${command} subcommand: ${typed}\n${suggestion ? `Did you mean: phren ${command} ${suggestion}\n` : ""}${usage}`;
}
