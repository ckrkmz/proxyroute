import { statfsSync } from "node:fs";
import fs from "node:fs/promises";
import { DATA_DIR, DATA_FILE } from "./db/paths.js";
import { DISK_SPACE_THRESHOLDS } from "../shared/constants/logStorage.js";

function diskCapacity({ bavail, blocks, bsize }) {
  const freeBytes = bavail * bsize;
  const totalBytes = blocks * bsize;
  const below = ({ fraction, bytes }) => freeBytes < totalBytes * fraction || freeBytes < bytes;
  const level = below(DISK_SPACE_THRESHOLDS.critical) ? "critical"
    : below(DISK_SPACE_THRESHOLDS.warn) ? "warn" : "ok";
  return { freeBytes, totalBytes, level };
}

// Keep the existing synchronous maintenance pass to a single filesystem probe.
export function getDiskLevel() {
  return diskCapacity(statfsSync(DATA_DIR)).level;
}

async function fileBytes(file) {
  try { return (await fs.stat(file)).size; }
  catch (error) {
    if (error.code === "ENOENT") return 0; // Sidecars can disappear during a checkpoint.
    throw error;
  }
}

export async function getDiskSpace() {
  const [disk, ...sizes] = await Promise.all([
    fs.statfs(DATA_DIR), fileBytes(DATA_FILE), fileBytes(`${DATA_FILE}-wal`), fileBytes(`${DATA_FILE}-shm`),
  ]);
  return { ...diskCapacity(disk), dbBytes: sizes.reduce((total, size) => total + size, 0) };
}
