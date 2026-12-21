// Offline audit only. Read source without loading handlers or their dependencies.
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const babel = require("next/dist/compiled/babel");
const { parse } = babel.parser();
const { getBindingIdentifiers } = babel.types();
const { normalizeAppPath } = require("next/dist/shared/lib/router/utils/app-paths");

const METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);
const ROUTE_FILE = /^route\.(?:js|jsx|ts|tsx)$/;

export function declaredMethods(source, file) {
  const extension = extname(file);
  const plugins = [".ts", ".tsx"].includes(extension) ? ["typescript"] : [];
  if (extension !== ".ts") plugins.push("jsx");
  const { program } = parse(source, { sourceType: "module", plugins, sourceFilename: file });
  const names = [];
  for (const node of program.body) {
    if (node.exportKind === "type") continue;
    if (node.type === "ExportAllDeclaration") {
      throw new Error(`${file}: name the HTTP method re-exports explicitly so they can be audited`);
    }
    if (node.type !== "ExportNamedDeclaration") continue;
    if (node.declaration && !node.declaration.declare) {
      names.push(...Object.keys(getBindingIdentifiers(node.declaration)));
    }
    for (const specifier of node.specifiers) {
      if (specifier.exportKind !== "type") names.push(specifier.exported.name ?? specifier.exported.value);
    }
  }
  return names.filter(name => METHODS.has(name)).sort();
}

function* routeFiles(directory, optional = false) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (optional && error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith("_")) continue; // Next private folders are not routed.
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Review symlink in the App Router inventory: ${path}`);
    if (entry.isDirectory()) yield* routeFiles(path);
    else if (entry.isFile() && ROUTE_FILE.test(entry.name)) yield path;
  }
}

export function discoverRouteOperations(root) {
  const operations = new Map();
  for (const app of [join(root, "app"), join(root, "src/app")]) {
    for (const file of routeFiles(app, true)) {
      const appPath = relative(app, file).split(sep).join("/").replace(/\.[^.]+$/, "");
      const route = normalizeAppPath(appPath).replace(/%5F/g, "_");
      const methods = declaredMethods(readFileSync(file, "utf8"), file);
      if (!methods.length) throw new Error(`${file}: no named HTTP method exports to audit`);
      for (const method of methods) {
        const operation = `${method} ${route}`;
        if (operations.has(operation)) throw new Error(`${file}: duplicate route operation ${operation} (${operations.get(operation)})`);
        operations.set(operation, relative(root, file));
      }
    }
  }
  return operations;
}
