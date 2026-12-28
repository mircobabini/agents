/** Shared by the server and the archive dialog. No imports, so tests load it directly. */
export type CloseCheck = {
  open: boolean;
  status: string | null;
  /** null when the process scan failed, so whether shells are running is unknown. */
  shells: Array<{ pid: number; command: string }> | null;
};

/** Close without asking only when the harness is known to be at rest with no shells running. */
export function closeNeedsConfirm(check: CloseCheck | null): boolean {
  if (!check) return true;
  if (!check.open) return false;
  if (check.status !== "idle" && check.status !== "done") return true;
  return check.shells === null || check.shells.length > 0;
}
