// First boot only. Use the same local login and password-change routes as the browser.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const origin = "http://127.0.0.1:" + (process.env.PORT || 20128);
async function post(path, body, cookie) {
  return fetch(origin + "/api/auth/" + path, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/json", origin, ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  });
}

async function readPassword() {
  if (!process.stdin.isTTY) return readFileSync(0, "utf8").replace(/\r?\n$/, "");
  const input = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  const stty = arg => execFileSync("stty", [arg], { stdio: "inherit" });
  const restore = () => stty("echo");
  stty("-echo");
  process.once("exit", restore);
  try {
    const password = await input.question("New dashboard password: ");
    if (password !== await input.question("\nConfirm password: ")) throw new Error();
    return password;
  } finally {
    input.close();
    restore();
    process.removeListener("exit", restore);
    console.error();
  }
}

try {
  const password = readFileSync(join(process.env.DATA_DIR || "/app/data", "initial-password"), "utf8").trim();
  const newPassword = await readPassword();
  if (newPassword === password || !newPassword.trim() || /[\r\n]/.test(newPassword) ||
      Buffer.byteLength(newPassword) > 72) throw new Error();
  const login = await post("login", { password });
  if (!login.ok || !(await login.json()).mustChangePassword) throw new Error();
  const cookie = login.headers.get("set-cookie").split(";")[0];
  if ((await post("change-password", { newPassword }, cookie)).status !== 204) throw new Error();
  console.log("Dashboard password set. Sign in with the new password.");
} catch {
  console.error("Setup failed. Check server readiness, pending first login and matching passwords (max 72 bytes).");
  process.exitCode = 1;
}
