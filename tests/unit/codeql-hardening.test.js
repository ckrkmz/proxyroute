import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readProfile, writeProfile } from "@/app/api/cli-tools/profileFiles.js";
import { buildModelBlock, parseAuxRoles, upsertAuxRole, upsertModelBlock, upsertEnvVar } from "@/app/api/cli-tools/hermes-settings/hermesYaml.js";
import { POST as probe } from "@/app/api/cli-tools/cowork-mcp-tools/route.js";
import { POST as cloudflare } from "@/app/api/proxy-pools/cloudflare-deploy/route.js";
import { POST as vercel } from "@/app/api/proxy-pools/vercel-deploy/route.js";

afterEach(() => vi.unstubAllGlobals());

it("refuses linked profiles, linked secrets and writes outside the profile root", async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "profile-check-"));
  try {
    const root = path.join(temp, "profiles");
    const target = path.join(temp, "original");
    await fs.mkdir(root);
    await fs.writeFile(target, "original");
    await fs.symlink(target, path.join(root, "link"));
    await fs.symlink(temp, path.join(root, "redirect"), "dir");
    for (const file of [target, path.join(root, "link"), path.join(root, "redirect", "original")]) {
      await expect(readProfile(root, file)).rejects.toThrow();
      await expect(writeProfile(root, file, "modified")).rejects.toThrow();
    }
    const file = path.join(root, "settings");
    await writeProfile(root, file, "safe");
    expect(await readProfile(root, file)).toBe("safe");
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect(await fs.readFile(target, "utf8")).toBe("original");
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

it("keeps literal values, adjacent YAML sections and unrelated roles intact", () => {
  const text = "model:\r\n  default: old\r\nauxiliary:\r\n  title:\r\n    model: keep\r\n";
  const yaml = upsertModelBlock(text, buildModelBlock("test$&", "https://example.test"));
  expect(yaml).toContain('default: "test$&"');
  expect(parseAuxRoles(yaml).title.model).toBe("keep");
  expect(() => upsertAuxRole(yaml, "not a role", "")).toThrow();
  expect(() => upsertEnvVar("", "OPENAI_API_KEY", "one\ntwo")).toThrow();
});

it.each([
  [probe, { url: "https://user@example.test" }],
  [cloudflare, { accountId: "not/an/id", apiToken: "fixture" }],
  [vercel, { projectName: "not/a/project", vercelToken: "fixture" }],
])("rejects malformed administrative targets before sending a request", async (handler, body) => {
  vi.stubGlobal("fetch", vi.fn());
  const request = new Request("https://example.test", { method: "POST", body: JSON.stringify(body) });
  expect((await handler(request)).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
});
