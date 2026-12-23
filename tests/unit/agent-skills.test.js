import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SKILLS, SKILLS_TREE_URL, getSkillBlobUrl, getSkillRawUrl } from "../../src/shared/constants/skills.js";
import { GET as getModelInfo } from "../../src/app/api/v1/models/info/route.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const skillFile = (id) => join(root, "skills", id, "SKILL.md");

describe("dashboard agent skills", () => {
  it("lists every skill in the repository", () => {
    const dirs = readdirSync(join(root, "skills"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(SKILLS.map((skill) => skill.id).sort()).toEqual(dirs.sort());
  });

  it("links to the default branch", () => {
    expect(SKILLS_TREE_URL).toBe("https://github.com/ckrkmz/proxyroute/tree/main/skills");
    expect(getSkillBlobUrl("proxyroute")).toBe("https://github.com/ckrkmz/proxyroute/blob/main/skills/proxyroute/SKILL.md");
    expect(getSkillRawUrl("proxyroute")).toBe("https://raw.githubusercontent.com/ckrkmz/proxyroute/refs/heads/main/skills/proxyroute/SKILL.md");
  });

  it.each(SKILLS.map((skill) => skill.id))("publishes %s with working local links", (id) => {
    const text = readFileSync(skillFile(id), "utf8");
    expect(text).toMatch(new RegExp(`^---\\nname: ${id}\\ndescription: .+\\n---\\n`));
    for (const [, link] of text.matchAll(/\]\((\.[^)#]+)/g)) {
      expect(existsSync(resolve(dirname(skillFile(id)), link)), link).toBe(true);
    }
  });

  // A broad ignore pattern once kept eight skills out of the repository.
  it("does not ignore skill files", () => {
    const paths = SKILLS.map((skill) => `skills/${skill.id}/SKILL.md`);
    let ignored = "";
    try {
      ignored = execFileSync("git", ["check-ignore", "--no-index", ...paths], { cwd: root, encoding: "utf8" });
    } catch (error) {
      if (error.status !== 1) throw error; // 1 means that no path is ignored
    }
    expect(ignored).toBe("");
  });

  it("reports the real web fetch endpoint to agents", async () => {
    const response = await getModelInfo(new Request("http://localhost/v1/models/info?id=firecrawl/fetch"));
    expect((await response.json()).endpoint).toBe("/v1/web/fetch");
  });
});
