import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { recoveredImages } from "./recovered";

it("recovers only the posting worker's integrated raster files after cleanup", () => {
  const checkout = mkdtempSync(join(tmpdir(), "bots-images-"));
  try {
    const worktreePath = join(checkout, "worker");
    const files = ["boss", "sky", "hero", "platform"].map(name => `stormfall/assets/${name}.png`);
    mkdirSync(join(checkout, "stormfall/assets"), { recursive: true });
    for (const file of [...files, "other.png"]) writeFileSync(join(checkout, file), file);
    symlinkSync(join(checkout, "other.png"), join(checkout, "link.png"));
    const worker = { begun: true, integrated: true, worktreePath, files: ["missing.png", "link.png", "../other.png", ...files] };
    const post = [...worker.files, "other.png"].map(file => `![asset](${worktreePath}/${file})`).join("\n");
    expect(recoveredImages(post, checkout, [worker]).map(image => readFileSync(image.path, "utf8"))).toEqual(files);
    expect(recoveredImages(post, checkout, [{ ...worker, integrated: false }])).toEqual([]);
    expect(recoveredImages(post, checkout, [{ ...worker, worktreePath: worktreePath + "-other" }])).toEqual([]);
    mkdirSync(worktreePath);
    expect(recoveredImages(post, checkout, [worker])).toEqual([]);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
