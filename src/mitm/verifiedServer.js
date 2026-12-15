const { createHash } = require("node:crypto");

// Keep this bootstrap in the launch arguments. The child opens the runtime
// cache once, checks the exact buffer it read, then compiles that same buffer.
const LOADER = `
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { Module } = require("node:module");
const { dirname } = require("node:path");
const [filename, modulePath, digest, length] = process.argv.slice(1);
let bytes;
try {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== Number(length)) throw new Error();
    bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset);
      if (read === 0) throw new Error();
      offset += read;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error();
} catch {
  throw new Error("MITM server could not be verified; retry or reinstall proxyroute");
}
const entry = new Module(modulePath);
entry.id = ".";
entry.filename = modulePath;
entry.paths = Module._nodeModulePaths(dirname(modulePath));
process.mainModule = entry;
process.argv = [process.execPath, filename];
entry._compile(bytes.toString("utf8"), modulePath);
`;

function verifiedServerArgs(path, modulePath, trustedBytes) {
  const digest = createHash("sha256").update(trustedBytes).digest("hex");
  return ["-e", LOADER, "--", path, modulePath, digest, String(trustedBytes.length)];
}

module.exports = { verifiedServerArgs };
