import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";

/** The packaged skill directory, relative to the plugin root. */
export const SKILL_DIR = "skills/factory";
export const SKILL_ENTRY = "skills/factory/SKILL.md";

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Every shipped skill file, relative to the plugin root, in stable order. */
export async function listSkillFiles(root = process.cwd()) {
  const names = await readdir(path.join(root, SKILL_DIR), { recursive: true });
  const files = [];
  for (const name of names) {
    const relative = path.posix.join(SKILL_DIR, name.split(path.sep).join("/"));
    if ((await stat(path.join(root, relative))).isFile()) files.push(relative);
  }
  return files.sort((a, b) => a.localeCompare(b));
}

/** The complete skill text, in file order, for cross-file content checks. */
export async function readSkillText(root = process.cwd()) {
  const files = await listSkillFiles(root);
  const parts = await Promise.all(files.map((file) => readFile(path.join(root, file), "utf8")));
  return parts.join("\n\n");
}
