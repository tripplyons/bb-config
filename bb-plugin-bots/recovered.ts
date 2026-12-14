import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

// Only the integration record supplies filenames. Markdown can select an
// integrated file but cannot supply any part of a filesystem lookup.
export function recoveredImages(content: string, checkout: string, workers: Record<string, unknown>[]) {
  const images: { source: string; path: string; root: string }[] = [];
  if (!checkout.startsWith("/") || checkout === "/" || /^ {0,3}(?:```|~~~)/m.test(content)) return images;
  for (const worker of workers) {
    const root = worker.worktreePath;
    if (worker.begun !== true || worker.integrated !== true || !Array.isArray(worker.files) ||
        typeof root !== "string" || !root.startsWith("/") || root === "/" || !content.includes(root + "/")) continue;
    try {
      if (lstatSync(root, { throwIfNoEntry: false })) continue;
      for (const file of worker.files) {
        if (typeof file !== "string" || !/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:png|jpe?g|gif|webp|avif)$/i.test(file)) continue;
        const source = root + "/" + file;
        if (!content.includes(source)) continue;
        const path = join(checkout, file);
        try {
          if (realpathSync(path) === join(realpathSync(checkout), file) && lstatSync(path).isFile()) {
            images.push({ source, path, root: checkout });
          }
        } catch {
          // Another asset in this post may still exist.
        }
      }
    } catch {
      // A removed checkout or inaccessible asset cannot provide a preview.
    }
  }
  return images;
}
