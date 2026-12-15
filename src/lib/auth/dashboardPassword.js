import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DATA_DIR } from "@/lib/db/paths.js";
import { getSettings, updateSettings } from "@/lib/localDb";

const DEFAULT_PASSWORDS = ["123456", "change-me"];
export const INITIAL_PASSWORD_FILE = "initial-password";
const initialPasswordPath = path.join(DATA_DIR, INITIAL_PASSWORD_FILE);
export const PASSWORD_SETUP_PAGE = "/dashboard/profile/password";
export const PASSWORD_SETUP_API = "/api/auth/change-password";

export function getInitialPassword() {
  return process.env.INITIAL_PASSWORD || null;
}

async function generateInitialPassword(reset, settings) {
  if (!reset) {
    settings ??= await getSettings();
    if (settings.password || getInitialPassword()) return settings;
  }
  const updated = await updateSettings(current => {
    if (!reset && (current.password || getInitialPassword())) return null;
    const plaintext = randomBytes(24).toString("base64url");
    const password = bcrypt.hashSync(plaintext, 10);
    const temp = initialPasswordPath + "." + randomUUID();
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, plaintext + "\n");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, initialPasswordPath);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return { password, generatedPasswordPending: true };
  }, { initializePassword: !reset });
  if (updated) console.info(`[Auth] Read the one-time dashboard password from ${initialPasswordPath}`);
  return updated ?? await getSettings();
}

export function ensureInitialPassword(settings) {
  return generateInitialPassword(false, settings);
}

export function resetDashboardPassword() {
  return generateInitialPassword(true);
}

export function removeInitialPasswordFile() {
  try { fs.rmSync(initialPasswordPath, { force: true }); }
  catch (error) { console.warn("[Auth] Could not remove the initial password file:", error.code); }
}

async function matchesDefaultPassword(hash) {
  for (const password of DEFAULT_PASSWORDS) {
    if (await bcrypt.compare(password, hash)) return true;
  }
  return false;
}

// Cache one result so existing hashes do not need a bcrypt comparison per request.
let defaultCheck;
export async function usesDefaultPassword(settings) {
  const hash = settings?.password;
  if (!hash) return !getInitialPassword() || DEFAULT_PASSWORDS.includes(getInitialPassword());
  if (settings.generatedPasswordPending === true) return true;
  if (defaultCheck?.hash !== hash) {
    defaultCheck = { hash, matches: matchesDefaultPassword(hash) };
  }
  return defaultCheck.matches;
}

export async function matchesDashboardPassword(password, settings) {
  if (typeof password !== "string" || !password) return false;
  if (DEFAULT_PASSWORDS.includes(password) && password !== getInitialPassword()) return false;
  return settings?.password ? bcrypt.compare(password, settings.password) : password === getInitialPassword();
}

export function validateNewPassword(password) {
  if (typeof password !== "string" || !password.trim() || bcrypt.truncates(password)) {
    return "Enter a new password of at most 72 bytes.";
  }
  if (DEFAULT_PASSWORDS.includes(password)) return "Choose a password other than the default.";
  return null;
}
