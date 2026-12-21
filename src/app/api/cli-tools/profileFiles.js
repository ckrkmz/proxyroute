import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export async function assertProfileDirectory(root, dir) {
  const relative = path.relative(root, dir);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Invalid profile path");
  let current = root;
  for (const part of ["", ...relative.split(path.sep).filter(Boolean)]) {
    current = path.join(current, part);
    if (!(await fs.lstat(current)).isDirectory()) throw new Error("Expected a real profile directory");
  }
}

async function checkFile(root, file) {
  await assertProfileDirectory(root, path.dirname(file));
  const entry = await fs.lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error("Unsafe profile file");
}

export async function readProfile(root, file) {
  await checkFile(root, file);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) throw new Error("Invalid profile file");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

export async function writeProfile(root, file, text) {
  await checkFile(root, file);
  const temp = path.join(path.dirname(file), randomUUID() + ".tmp");
  const handle = await fs.open(temp, "wx", 0o600);
  try {
    try { await handle.writeFile(text); } finally { await handle.close(); }
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}
