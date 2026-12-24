import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const dirArgIndex = process.argv.indexOf("--dir");
const cssRoot = path.resolve(
  process.cwd(),
  dirArgIndex >= 0 && process.argv[dirArgIndex + 1]
    ? process.argv[dirArgIndex + 1]
    : ".next/static/css"
);

async function listCssFiles(dir) {
  const files = [];
  const entries = await readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listCssFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".css")) {
      files.push(fullPath);
    }
  }

  return files;
}

function hasStandardBackdropFilter(block) {
  return /(^|[;{])\s*backdrop-filter\s*:/i.test(block);
}

// 同一块里写了多次时后面的生效。none 也要补：安卓 Chrome 只认标准写法，
// 漏掉 none 会让「关闭毛玻璃」的规则在安卓上不起作用。
function getWebkitBackdropValue(block) {
  const pattern = /(^|;)\s*-webkit-backdrop-filter\s*:\s*([^;{}]+?)\s*(?=;|$)/gi;
  let value = null;
  let match;

  while ((match = pattern.exec(block)) !== null) {
    if (match[2]?.trim()) value = match[2].trim();
  }

  return value;
}

function restoreBackdropFilter(css) {
  const insertions = [];
  const stack = [];

  for (let index = 0; index < css.length; index += 1) {
    const char = css[index];

    if (char === "{") {
      stack.push(index);
      continue;
    }

    if (char !== "}") continue;

    const openIndex = stack.pop();
    if (openIndex === undefined) continue;

    const block = css.slice(openIndex + 1, index);
    if (!block.includes("-webkit-backdrop-filter")) continue;
    if (block.includes("{") || block.includes("}")) continue;
    if (hasStandardBackdropFilter(block)) continue;

    const value = getWebkitBackdropValue(block);
    if (!value) continue;

    const separator = block.trimEnd().endsWith(";") ? "" : ";";
    insertions.push({
      index,
      text: `${separator}backdrop-filter:${value};`
    });
  }

  if (insertions.length === 0) {
    return { css, insertions: 0 };
  }

  let nextCss = css;
  for (let i = insertions.length - 1; i >= 0; i -= 1) {
    const insertion = insertions[i];
    nextCss = `${nextCss.slice(0, insertion.index)}${insertion.text}${nextCss.slice(insertion.index)}`;
  }

  return { css: nextCss, insertions: insertions.length };
}

async function main() {
  try {
    await stat(cssRoot);
  } catch {
    throw new Error(`CSS build directory does not exist: ${cssRoot}`);
  }

  const files = await listCssFiles(cssRoot);
  let touchedFiles = 0;
  let totalInsertions = 0;

  for (const file of files) {
    const original = await readFile(file, "utf8");
    const result = restoreBackdropFilter(original);

    if (result.insertions === 0) continue;

    touchedFiles += 1;
    totalInsertions += result.insertions;

    const relative = path.relative(process.cwd(), file);
    console.log(
      `[restore-backdrop-filter] ${dryRun ? "would update" : "updated"} ${relative}: +${result.insertions}`
    );

    if (!dryRun) {
      await writeFile(file, result.css);
    }
  }

  console.log(
    `[restore-backdrop-filter] ${dryRun ? "dry-run " : ""}scanned ${files.length} css files, ${dryRun ? "would update" : "updated"} ${touchedFiles} files, inserted ${totalInsertions} standard backdrop-filter declarations.`
  );
}

main().catch((error) => {
  console.error("[restore-backdrop-filter] failed:", error);
  process.exit(1);
});
