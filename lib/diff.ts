/**
 * Lightweight line-by-line diff algorithm.
 * No dependencies — just LCS-based comparison.
 */

export type DiffLine = {
  type: "added" | "removed" | "unchanged";
  line: string;
  oldLineNum?: number;
  newLineNum?: number;
};

export type DiffResult = {
  lines: DiffLine[];
  added: number;
  removed: number;
};

/**
 * Compute a line-by-line diff between two strings.
 * Uses a simple LCS (longest common subsequence) approach
 * to produce a minimal, readable diff.
 */
export function computeDiff(oldText: string, newText: string): DiffResult {
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");

  // Build LCS table
  const m = oldLines.length;
  const n = newLines.length;

  // Build full DP table for LCS backtracking
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    new Array(n + 1).fill(0)
  );

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  // Backtrack to produce diff
  const lines: DiffLine[] = [];
  let i = m;
  let j = n;

  const stack: DiffLine[] = [];

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      stack.push({
        type: "unchanged",
        line: oldLines[i - 1],
        oldLineNum: i,
        newLineNum: j,
      });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      stack.push({
        type: "added",
        line: newLines[j - 1],
        newLineNum: j,
      });
      j--;
    } else {
      stack.push({
        type: "removed",
        line: oldLines[i - 1],
        oldLineNum: i,
      });
      i--;
    }
  }

  // Reverse since we built it backwards
  for (let k = stack.length - 1; k >= 0; k--) {
    lines.push(stack[k]);
  }

  const added = lines.filter((l) => l.type === "added").length;
  const removed = lines.filter((l) => l.type === "removed").length;

  return { lines, added, removed };
}
