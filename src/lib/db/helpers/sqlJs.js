import fs from "node:fs";
import path from "node:path";
import initSqlJs from "sql.js";

// sql.js reads its .wasm with fs at runtime, which Next's file tracing cannot
// see. When the file is missing, letting sql.js fetch it itself aborts inside
// emscripten and leaks an unhandledRejection. Locate it up front and hand the
// bytes over, so a missing file is an ordinary, catchable error.
const WASM_FILE = "sql-wasm.wasm";

let sqlJsPromise = null;

async function findWasm() {
  // A static node:module import is stubbed by the server bundler.
  const { createRequire } = await import(/* webpackIgnore: true */ "node:module");
  const fromApp = createRequire(path.join(process.cwd(), "package.json"));
  const entry = fromApp.resolve("sql.js");
  const wasm = path.join(path.dirname(entry), WASM_FILE);
  const info = fs.statSync(wasm, { throwIfNoEntry: false });
  if (!info?.isFile()) {
    throw Object.assign(new Error(`sql.js ${WASM_FILE} is missing next to ${path.basename(entry)}`), { code: "ENOENT" });
  }
  return wasm;
}

export function loadSqlJs() {
  sqlJsPromise ??= (async () => {
    const wasm = await findWasm();
    return initSqlJs({ wasmBinary: fs.readFileSync(wasm) });
  })().catch(error => {
    sqlJsPromise = null;
    throw error;
  });
  return sqlJsPromise;
}
