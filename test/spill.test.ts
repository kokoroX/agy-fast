import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  appendSpillFooterSafely,
  canFitSpillFooter,
  formatSpillFooter,
  getSpillDir,
  isSpillEnabled,
  MAX_SPILL_FILE_BYTES,
  SPILL_MAX_FILES,
  writeSpillFile,
} from "../src/utils/spill.js";

describe("spill utility", () => {
  const tempDirs: string[] = [];
  const prevSpill = process.env.AGY_FAST_SPILL;
  const prevSpillDir = process.env.AGY_FAST_SPILL_DIR;

  afterEach(async () => {
    if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
    else process.env.AGY_FAST_SPILL = prevSpill;
    if (prevSpillDir === undefined) delete process.env.AGY_FAST_SPILL_DIR;
    else process.env.AGY_FAST_SPILL_DIR = prevSpillDir;

    await Promise.all(
      tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })),
    );
  });

  it("writes spill files to AGY_FAST_SPILL_DIR with metadata and respects AGY_FAST_SPILL=0", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-spill-unit-"));
    tempDirs.push(dir);
    process.env.AGY_FAST_SPILL_DIR = dir;
    delete process.env.AGY_FAST_SPILL;

    assert.equal(isSpillEnabled(), true);
    assert.equal(getSpillDir(), dir);

    const payload = "line-1\nline-2\nline-3\n";
    const info = await writeSpillFile("batch_search", payload);
    assert.ok(info);
    assert.equal(info.lines, 3);
    assert.equal(info.capped, false);
    assert.equal(info.bytes, Buffer.byteLength(payload, "utf8"));
    assert.equal(path.dirname(info.path), dir);
    assert.equal(await fs.readFile(info.path, "utf8"), payload);

    const footer = formatSpillFooter(info);
    assert.match(footer, /\[full output saved \(.*KB, 3 lines\): .* — use read_file if truncated\]/);

    for (const offVal of ["0", "false", "OFF", "no"]) {
      process.env.AGY_FAST_SPILL = offVal;
      assert.equal(isSpillEnabled(), false);
      assert.equal(await writeSpillFile("batch_search", payload), null);
    }
  });

  it("caps oversized spill files at 4 MB and fails open on unwritable AGY_FAST_SPILL_DIR", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-spill-cap-"));
    tempDirs.push(dir);
    process.env.AGY_FAST_SPILL_DIR = dir;
    delete process.env.AGY_FAST_SPILL;

    const bigText = "A".repeat(MAX_SPILL_FILE_BYTES + 2048);
    const capped = await writeSpillFile("run_checks", bigText);
    assert.ok(capped);
    assert.equal(capped.capped, true);
    assert.ok(capped.bytes <= MAX_SPILL_FILE_BYTES);
    const written = await fs.readFile(capped.path, "utf8");
    assert.match(written, /\[spill file capped at 4 MB\]/);

    const blockingFile = path.join(dir, "not-a-directory");
    await fs.writeFile(blockingFile, "x", "utf8");
    process.env.AGY_FAST_SPILL_DIR = blockingFile;
    const failedOpen = await writeSpillFile("run_checks", "hello");
    assert.equal(failedOpen, null);
  });

  it("cleans up stale/excess spill files in the background", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-spill-clean-"));
    tempDirs.push(dir);
    process.env.AGY_FAST_SPILL_DIR = dir;
    delete process.env.AGY_FAST_SPILL;

    const oldFile = path.join(dir, "old-1.txt");
    await fs.writeFile(oldFile, "old", "utf8");
    const staleTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(oldFile, staleTime, staleTime);

    for (let i = 0; i < SPILL_MAX_FILES + 5; i++) {
      const f = path.join(dir, `extra-${String(i).padStart(3, "0")}.txt`);
      await fs.writeFile(f, `item-${i}`, "utf8");
    }

    const latest = await writeSpillFile("batch_search", "trigger cleanup");
    assert.ok(latest);

    // Wait briefly for fire-and-forget cleanup to finish
    await new Promise((r) => setTimeout(r, 120));
    const remaining = (await fs.readdir(dir)).filter((n) => n.endsWith(".txt"));
    assert.equal(remaining.includes("old-1.txt"), false);
    assert.ok(remaining.length <= SPILL_MAX_FILES);
  });

  it("appendSpillFooterSafely enforces maxChars and maxBytes even with dense CJK text", () => {
    const info = {
      path: "/tmp/agy-fast-spill/batch_search-123-abc.txt",
      bytes: 20_480,
      lines: 400,
      capped: false,
    };
    const footer = formatSpillFooter(info);
    assert.equal(canFitSpillFooter(8500, 8800, footer), true);

    const cjkBody = "测试中文字符截断边界".repeat(1200);
    const out = appendSpillFooterSafely(cjkBody, 8500, 8800, info);
    assert.ok(out.length <= 8500);
    assert.ok(Buffer.byteLength(out, "utf8") <= 8800);
    assert.ok(out.endsWith(footer));

    // Tiny budget where footer cannot fit alongside minBodyBudget=200
    const tiny = appendSpillFooterSafely("abcdef".repeat(100), 180, 180, info);
    assert.ok(tiny.length <= 180);
    assert.ok(Buffer.byteLength(tiny, "utf8") <= 180);
    assert.equal(tiny.includes("full output saved"), false);
  });
});
