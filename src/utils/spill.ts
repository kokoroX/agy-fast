import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  sliceUtf8Bytes,
  truncateWithByteNotice,
  truncateWithNotice,
} from "./output-filter.js";

export const MAX_SPILL_FILE_BYTES = 4 * 1024 * 1024; // 4 MB
export const SPILL_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const SPILL_MAX_FILES = 64;
const SPILL_CLEANUP_INTERVAL_MS = 60_000;
const SPILL_CAP_SUFFIX = "\n... [spill file capped at 4 MB]\n";

export interface SpillFileInfo {
  path: string;
  bytes: number;
  lines: number;
  capped: boolean;
}

const lastCleanupByDir = new Map<string, number>();

export function isSpillEnabled(): boolean {
  const raw = process.env.AGY_FAST_SPILL?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

export function getSpillDir(): string {
  const custom = process.env.AGY_FAST_SPILL_DIR?.trim();
  return custom ? path.resolve(custom) : path.join(os.tmpdir(), "agy-fast-spill");
}

function countLinesFast(text: string): number {
  if (!text) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return text.charCodeAt(text.length - 1) === 10 ? count : count + 1;
}

async function maybeCleanupSpillDir(dir: string): Promise<void> {
  const now = Date.now();
  const last = lastCleanupByDir.get(dir) ?? 0;
  if (now - last < SPILL_CLEANUP_INTERVAL_MS) return;
  lastCleanupByDir.set(dir, now);

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const txtFiles: Array<{ fullPath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".txt")) continue;
      const fullPath = path.join(dir, entry.name);
      try {
        const st = await fs.stat(fullPath);
        if (now - st.mtimeMs > SPILL_TTL_MS) {
          await fs.rm(fullPath, { force: true }).catch(() => {});
        } else {
          txtFiles.push({ fullPath, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Ignore individual stat/rm failures during best-effort cleanup.
      }
    }

    if (txtFiles.length > SPILL_MAX_FILES) {
      txtFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const stale = txtFiles.slice(SPILL_MAX_FILES);
      await Promise.all(
        stale.map((item) => fs.rm(item.fullPath, { force: true }).catch(() => {})),
      );
    }
  } catch {
    // Best-effort cleanup only.
  }
}

export async function writeSpillFile(
  toolName: string,
  fullText: string,
): Promise<SpillFileInfo | null> {
  if (!isSpillEnabled() || fullText.length === 0) return null;

  try {
    const dir = getSpillDir();
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });

    const capSuffixBytes = Buffer.byteLength(SPILL_CAP_SUFFIX, "utf8");
    const rawBytes = Buffer.byteLength(fullText, "utf8");
    let content = fullText;
    let capped = false;
    if (rawBytes > MAX_SPILL_FILE_BYTES) {
      const sliced = sliceUtf8Bytes(
        fullText,
        Math.max(0, MAX_SPILL_FILE_BYTES - capSuffixBytes),
      );
      content = `${sliced}${SPILL_CAP_SUFFIX}`;
      capped = true;
    }

    const safeTool =
      toolName.toLowerCase().replace(/[^a-z0-9_-]+/g, "_") || "tool";
    const digest = crypto.createHash("sha256").update(content).digest("hex").slice(0, 12);
    const fileName = `${safeTool}-${digest}.txt`;
    const filePath = path.join(dir, fileName);

    await fs.writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });

    const bytes = Buffer.byteLength(content, "utf8");
    const lines = countLinesFast(content);

    void maybeCleanupSpillDir(dir);

    return {
      path: filePath,
      bytes,
      lines,
      capped,
    };
  } catch {
    return null;
  }
}

export function formatSpillFooter(info: SpillFileInfo): string {
  const kb = (info.bytes / 1024).toFixed(1);
  return `\n[full output saved (${kb} KB, ${info.lines} lines): ${info.path} — use read_file if truncated]`;
}

export function canFitSpillFooter(
  maxChars: number,
  maxBytes: number,
  footer: string,
  minBodyBudget = 200,
): boolean {
  const footerBytes = Buffer.byteLength(footer, "utf8");
  return (
    maxChars >= footer.length + minBodyBudget &&
    maxBytes >= footerBytes + minBodyBudget
  );
}

export function appendSpillFooterSafely(
  inlineText: string,
  maxChars: number,
  maxBytes: number,
  info: SpillFileInfo | null,
): string {
  const clamp = (text: string, cCap: number, bCap: number): string => {
    let out = text.length > cCap ? truncateWithNotice(text, cCap) : text;
    if (Buffer.byteLength(out, "utf8") > bCap) {
      out = truncateWithByteNotice(out, bCap);
    }
    return out;
  };

  if (!info) {
    return clamp(inlineText, maxChars, maxBytes);
  }

  const footer = formatSpillFooter(info);
  if (!canFitSpillFooter(maxChars, maxBytes, footer)) {
    return clamp(inlineText, maxChars, maxBytes);
  }

  const bodyMaxChars = maxChars - footer.length;
  const bodyMaxBytes = maxBytes - Buffer.byteLength(footer, "utf8");
  const body = clamp(inlineText, bodyMaxChars, bodyMaxBytes);
  return `${body}${footer}`;
}
