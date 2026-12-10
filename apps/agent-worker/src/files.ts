// Reading files the agent wrote. The worker runs as root and the agent's user owns these files, so a file could have
// been swapped for a symbolic link to something only root may read (for example /proc/1/environ, which holds the
// GitHub token). These reads refuse links and anything that is not a regular file.

import { constants } from "node:fs";
import { open } from "node:fs/promises";

/** The file's text, at most `limit` bytes, or undefined if it is missing, a link, or not a regular file. */
export async function readAgentFile(path: string, limit = 1024 * 1024): Promise<string | undefined> {
  let handle;
  try {
    // O_NONBLOCK: opening a FIFO the agent left there must not hang the worker.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    const buffer = Buffer.alloc(Math.min(info.size, limit));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}
