import { statfs } from "node:fs/promises";
import path from "node:path";

const GB = 1024 ** 3;

/** `MIN_FREE_DISK_GB` (default 5): below this much free space new videos are refused. 0 turns the guard off. */
export function minFreeDiskGb(): number {
  const raw = process.env.MIN_FREE_DISK_GB;
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 5;
}

/**
 * Free and total bytes of the disk holding `dir`. A folder that doesn't exist yet (a fresh `DATA_DIR`) is measured on
 * its nearest existing parent, which is on the same disk.
 */
export async function freeDisk(dir: string): Promise<{ freeBytes: number; totalBytes: number }> {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    try {
      const s = await statfs(at);
      // bavail: what an unprivileged process may still write (bfree includes the root reserve).
      return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(at) === at) throw err;
    }
  }
}

/**
 * Whether the data disk is too full for a new video (free < `MIN_FREE_DISK_GB`). A disk that can't be measured is not
 * refused (logged): the guard protects the server, it must not stop uploads on its own failure.
 */
export async function diskTooFull(dir: string): Promise<boolean> {
  const min = minFreeDiskGb();
  if (min === 0) return false;
  try {
    return (await freeDisk(dir)).freeBytes < min * GB;
  } catch (err) {
    console.error("disk guard: measuring the data disk failed", err);
    return false;
  }
}
