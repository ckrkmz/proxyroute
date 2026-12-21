// Deterministic CycloneDX inventory of npm lockfile v3 packages. No npm install or network.
import { createHash } from "node:crypto";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const trees = [
  ["gateway", "."],
  ["cli", "cli"],
  ["tests", "tests"],
  ["gitbook", "gitbook"],
];
const npmName = "(?:@[a-z0-9_.-]+/)?[a-z0-9_.-]+";
const namePattern = new RegExp(`^${npmName}$`);
const locationPattern = new RegExp(`^(node_modules/${npmName})(/node_modules/${npmName})*$`);
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta"];
const flags = ["dev", "devOptional", "optional", "peer", "inBundle", "hasInstallScript"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const property = (name, value) => ({ name: `proxyroute:npm:${name}`, value: String(value) });
const fail = (message) => { throw new Error(message); };

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}

function purl(name, version) {
  return `pkg:npm/${name.split("/").map(encodeURIComponent).join("/")}@${encodeURIComponent(version)}`;
}

function parent(location) {
  return location.slice(0, Math.max(0, location.lastIndexOf("/node_modules/")));
}

function nameAt(location) {
  return location.slice(parent(location).length).replace(/^\/?node_modules\//, "");
}

function registryHash(location, entry, packages) {
  if (!Object.hasOwn(entry, "integrity") && !Object.hasOwn(entry, "resolved")) {
    const owner = parent(location);
    if (entry.inBundle !== true || !owner) fail(`${location}: missing registry tarball and integrity`);
    // Bundled children have no independent tarball; find the locked archive that contains them.
    return packages[owner].resolved
      ? { owner }
      : { owner: registryHash(owner, packages[owner], packages).owner };
  }
  const name = entry.name ?? nameAt(location);
  const archive = name.split("/").at(-1);
  const url = `https://registry.npmjs.org/${name}/-/${archive}-${entry.version}.tgz`;
  if (entry.resolved !== url) fail(`${location}: resolved URL must identify the exact public npm tarball`);
  if (typeof entry.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)) {
    fail(`${location}: expected canonical sha512 SRI`);
  }
  const digest = Buffer.from(entry.integrity.slice(7), "base64");
  if (digest.length !== 64 || digest.toString("base64") !== entry.integrity.slice(7)) {
    fail(`${location}: invalid sha512 digest`);
  }
  return { digest: digest.toString("hex"), url };
}

function component(type, ref, name, version, properties) {
  const split = name.indexOf("/");
  return {
    type, "bom-ref": ref,
    ...(split < 0 ? { name } : { group: name.slice(0, split), name: name.slice(split + 1) }),
    version, purl: purl(name, version), properties,
  };
}

function edges(location, entry, packages, ref) {
  const targets = new Set();
  const absent = [];
  for (const field of fields.slice(0, -1)) {
    if (!Object.hasOwn(entry, field)) continue;
    if (!object(entry[field])) fail(`${location || "root"}: invalid ${field}`);
    for (const name of Object.keys(entry[field]).sort()) {
      const specifier = entry[field][name];
      if (!namePattern.test(name) || typeof specifier !== "string") fail(`${location || "root"}: invalid dependency`);
      if (field === "dependencies" && Object.hasOwn(entry.optionalDependencies ?? {}, name)) continue;
      const optional = field === "optionalDependencies" ||
        (field === "peerDependencies" && entry.peerDependenciesMeta?.[name]?.optional === true);
      // Peers are resolved beside or above the requesting package. Other dependencies may be nested.
      let base = location && field === "peerDependencies" ? parent(location) : location;
      while (true) {
        const candidate = `${base ? `${base}/` : ""}node_modules/${name}`;
        if (candidate !== location && Object.hasOwn(packages, candidate)) {
          targets.add(ref(candidate));
          break;
        }
        if (!base) {
          if (!optional) fail(`${location || "root"}: unresolved ${field} entry ${name}`);
          absent.push(`${field}:${name}`);
          break;
        }
        base = parent(base);
      }
    }
  }
  return { dependsOn: [...targets].sort(), absent: absent.sort() };
}

export function createBom(root, tree, dir) {
  const manifestPath = join(dir, "package.json");
  const lockPath = join(dir, "package-lock.json");
  const manifestBytes = readFileSync(join(root, manifestPath));
  const lockBytes = readFileSync(join(root, lockPath));
  const manifest = JSON.parse(manifestBytes);
  const lock = JSON.parse(lockBytes);
  const packages = lock.packages;
  const rootPackage = packages?.[""];
  if (lock.lockfileVersion !== 3 || !object(packages) || !object(rootPackage) || !object(manifest) || manifest.workspaces) {
    fail(`${lockPath}: expected an independent npm lockfile v3 tree`);
  }
  for (const field of ["name", "version"]) {
    if (lock[field] !== manifest[field] || rootPackage[field] !== manifest[field]) fail(`${lockPath}: ${field} differs from manifest`);
  }
  if (!namePattern.test(manifest.name) || !versionPattern.test(manifest.version)) fail(`${manifestPath}: invalid package identity`);
  for (const field of fields) {
    if (JSON.stringify(canonical(rootPackage[field] ?? {})) !== JSON.stringify(canonical(manifest[field] ?? {}))) {
      fail(`${lockPath}: ${field} differs from manifest`);
    }
  }
  const bundled = manifest.bundleDependencies ?? manifest.bundledDependencies ?? [];
  const expectedBundle = bundled === true ? Object.keys(manifest.dependencies ?? {}) : bundled === false ? [] : bundled;
  if (!Array.isArray(expectedBundle) ||
      JSON.stringify([...expectedBundle].sort()) !== JSON.stringify([...(rootPackage.bundleDependencies ?? [])].sort())) {
    fail(`${lockPath}: bundled dependencies differ from manifest`);
  }
  const locations = Object.keys(packages).filter(Boolean).sort();
  if (!locations.length) fail(`${lockPath}: empty inventory`);
  const ref = (location) => `${tree}:${location || "."}`;
  const components = [];
  const dependencies = [];
  let rootOptional = [];
  for (const location of ["", ...locations]) {
    const entry = packages[location];
    if (!object(entry) || !versionPattern.test(entry.version) ||
        (location && (!locationPattern.test(location) || !Object.hasOwn(packages, parent(location)) ||
                      entry.link || !namePattern.test(entry.name ?? nameAt(location))))) {
      fail(`${lockPath}: invalid package identity at ${location || "root"}`);
    }
    const { dependsOn, absent } = edges(location, entry, packages, ref);
    dependencies.push({ ref: ref(location), dependsOn });
    if (!location) {
      rootOptional = absent;
      continue;
    }
    const { owner, digest, url } = registryHash(location, entry, packages);
    const c = component("library", ref(location), entry.name ?? nameAt(location), entry.version, [
      property("location", location),
      ...flags.filter((flag) => entry[flag] === true).map((flag) => property(flag, true)),
      ...["os", "cpu", "libc"].filter((flag) => Array.isArray(entry[flag])).map((flag) => property(flag, [...entry[flag]].sort().join(","))),
      ...absent.map((name) => property("unresolved-optional", name)),
      ...(owner ? [property("bundled-with", ref(owner))] : []),
    ]);
    if (entry.license) {
      if (typeof entry.license !== "string") fail(`${location}: invalid license field`);
      c.properties.push(property("declared-license", entry.license));
    }
    if (url) {
      c.hashes = [{ alg: "SHA-512", content: digest }];
      c.externalReferences = [{ type: "distribution", url }];
    }
    components.push(c);
  }
  const graph = new Map(dependencies.map(({ ref, dependsOn }) => [ref, dependsOn]));
  const visited = new Set();
  const pending = [ref("")];
  while (pending.length) {
    const next = pending.pop();
    if (visited.has(next)) continue;
    visited.add(next);
    pending.push(...graph.get(next));
  }
  const orphan = locations.find((location) => !visited.has(ref(location)));
  if (orphan) fail(`${lockPath}: unreachable locked package ${orphan}`);
  return {
    "$schema": "http://cyclonedx.org/schema/bom-1.5.schema.json",
    bomFormat: "CycloneDX", specVersion: "1.5", version: 1,
    metadata: {
      tools: [{ name: "ProxyRoute lock-sbom" }],
      component: component("application", ref(""), manifest.name, manifest.version, [
        property("manifest", manifestPath), property("manifest-sha256", sha256(manifestBytes)),
        property("lockfile", lockPath), property("lockfile-sha256", sha256(lockBytes)),
        ...rootOptional.map((name) => property("unresolved-optional", name)),
      ]),
    },
    components, dependencies,
  };
}

function main() {
  const [command, dir, ...extra] = process.argv.slice(2);
  if (!["generate", "verify"].includes(command) || !dir || extra.length) fail("Usage: lock-sbom.mjs generate|verify OUTPUT_DIR");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  if (command === "generate") mkdirSync(dir, { recursive: true });
  for (const [name, path] of trees) {
    const bom = createBom(root, name, path);
    const file = join(dir, `${name}.cdx.json`);
    const expected = `${JSON.stringify(bom, null, 2)}\n`;
    if (command === "generate") writeFileSync(file, expected);
    else if (readFileSync(file, "utf8") !== expected) fail(`${file}: inventory differs from verified lock inputs`);
    console.log(`${name}: ${bom.components.length} locked packages`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(`lock-sbom: ${error.message}`);
    process.exitCode = 1;
  }
}
