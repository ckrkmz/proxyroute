import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createBom, trees } from "./lock-sbom.mjs";

const integrity = "sha512-" + createHash("sha512").update("fixture tarball").digest("base64");
const pkg = (name, version, extra) => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`,
  integrity,
  ...extra,
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "lock-sbom-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = { name: "app", version: "1.2.3", dependencies: { tree: "1", dep: "1" } };
  const lock = {
    name: manifest.name, version: manifest.version, lockfileVersion: 3, packages: {
      "": structuredClone(manifest),
      "node_modules/tree": pkg("tree", "1.0.0", {
        dependencies: { dep: "2", "@example/child": "1" },
        peerDependencies: { missing: "1" },
        peerDependenciesMeta: { missing: { optional: true } },
      }),
      "node_modules/dep": pkg("dep", "1.0.0"),
      "node_modules/tree/node_modules/dep": pkg("dep", "2.0.0"),
      "node_modules/tree/node_modules/@example/child": { version: "1.0.0", inBundle: true },
    },
  };
  return {
    dir, manifest, lock,
    build() {
      writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
      writeFileSync(join(dir, "package-lock.json"), JSON.stringify(lock));
      return createBom(dir, "test", ".");
    },
  };
}

test("resolves nested versions, records optional peers and identifies the enclosing tarball", (t) => {
  const bom = fixture(t).build();
  const graph = new Map(bom.dependencies.map(({ ref, dependsOn }) => [ref, dependsOn]));
  assert.deepEqual(graph.get("test:."), ["test:node_modules/dep", "test:node_modules/tree"]);
  assert.deepEqual(graph.get("test:node_modules/tree"), [
    "test:node_modules/tree/node_modules/@example/child", "test:node_modules/tree/node_modules/dep",
  ]);
  const child = bom.components.find((c) => c.name === "child");
  assert.equal(child.purl, "pkg:npm/%40example/child@1.0.0");
  assert.equal(child.hashes, undefined);
  assert.deepEqual(child.properties.find((p) => p.name.endsWith(":bundled-with")), {
    name: "proxyroute:npm:bundled-with", value: "test:node_modules/tree",
  });
  const tree = bom.components.find((c) => c.name === "tree");
  assert.equal(tree.properties.find((p) => p.name.endsWith(":unresolved-optional")).value, "peerDependencies:missing");
  assert.equal(tree.hashes[0].content, createHash("sha512").update("fixture tarball").digest("hex"));
});

test("rejects stale lock declarations, non-registry resolutions, false bundles and orphan packages", (t) => {
  const { manifest, lock, build } = fixture(t);
  manifest.dependencies.dep = "3";
  assert.throws(build, /dependencies differs from manifest/);
  manifest.dependencies.dep = "1";
  const dep = lock.packages["node_modules/dep"];
  const url = dep.resolved;
  dep.resolved = "https://example.invalid/dep/-/dep-1.0.0.tgz";
  assert.throws(build, /resolved URL/);
  dep.resolved = url;
  dep.integrity = "sha512-Zm9v";
  assert.throws(build, /sha512/);
  dep.integrity = integrity;
  const child = lock.packages["node_modules/tree/node_modules/@example/child"];
  child.inBundle = false;
  assert.throws(build, /missing registry tarball/);
  child.inBundle = true;
  lock.packages["node_modules/orphan"] = pkg("orphan", "1.0.0");
  assert.throws(build, /unreachable locked package/);
});

test("regenerates all four real lock inventories byte for byte and rejects a tampered SBOM", (t) => {
  const { dir } = fixture(t);
  const script = fileURLToPath(new URL("./lock-sbom.mjs", import.meta.url));
  const run = (mode) => execFileSync(process.execPath, [script, mode, dir], { stdio: "pipe" });
  run("generate");
  const inventory = () => trees.map(([tree]) => readFileSync(join(dir, `${tree}.cdx.json`), "utf8"));
  const expected = inventory();
  run("generate");
  assert.deepEqual(inventory(), expected);
  run("verify");
  const cli = JSON.parse(expected[1]);
  cli.components.pop();
  writeFileSync(join(dir, "cli.cdx.json"), JSON.stringify(cli, null, 2) + "\n");
  assert.throws(() => run("verify"), /inventory differs/);
});
