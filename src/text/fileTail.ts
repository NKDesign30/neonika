// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

// Bounded tail read for append-only text files (logs, JSONL journals). Reads at
// most `maxBytes` from the end of the file, so a file that has grown to hundreds
// of megabytes costs the same as a small one. Never throws for file-system
// errors: a missing file and an unreadable one are typed states that carry only
// the errno code, never the path.
//
// Only regular files are read. A symlink or a FIFO in place of the file is
// refused: lstat before the open, and the open itself neither follows a final
// symlink nor blocks on a pipe, in case the entry is swapped in between.

const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export interface IReadFileTailOptions {
  /** Upper bound for returned lines; the newest lines win. */
  readonly maxLines: number;
  /** Upper bound for bytes read from the end of the file. */
  readonly maxBytes: number;
}

export type TFileTailResult =
  | { readonly state: "missing" }
  | { readonly state: "unreadable"; readonly code: string }
  | {
      readonly state: "read";
      readonly lines: readonly string[];
      /** True when older content exists before the returned lines. */
      readonly truncated: boolean;
      /** Last write to the file (mtime), ISO-8601. */
      readonly modifiedAt: string;
    };

export async function readFileTailLines(path: string, options: IReadFileTailOptions): Promise<TFileTailResult> {
  const maxLines = Math.max(0, Math.floor(options.maxLines));
  const maxBytes = Math.max(1, Math.floor(options.maxBytes));

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    const entry = await lstat(path);
    if (!entry.isFile()) {
      return { state: "unreadable", code: "ENOTFILE" };
    }
    handle = await open(path, readFlags);
  } catch (error) {
    const code = readErrorCode(error);
    return code === "ENOENT" ? { state: "missing" } : { state: "unreadable", code };
  }

  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return { state: "unreadable", code: "ENOTFILE" };
    }

    const start = Math.max(0, stats.size - maxBytes);
    const length = stats.size - start;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    const rawLines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");

    // A window that starts mid-file begins inside a line: drop that fragment.
    if (start > 0) {
      rawLines.shift();
    }
    // A trailing newline leaves one empty element behind.
    if (rawLines.at(-1) === "") {
      rawLines.pop();
    }

    const lines = rawLines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
    const kept = maxLines === 0 ? [] : lines.slice(-maxLines);

    return {
      state: "read",
      lines: kept,
      truncated: start > 0 || kept.length < lines.length,
      modifiedAt: stats.mtime.toISOString()
    };
  } catch (error) {
    return { state: "unreadable", code: readErrorCode(error) };
  } finally {
    await handle.close();
  }
}

function readErrorCode(error: unknown): string {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }

  return "EUNKNOWN";
}
