#!/usr/bin/env node
// Downloads the Bun release that bun.json names for this host, checks it against the SHA-256
// pinned there and prints the path of the executable. The checksums are those of the
// SHASUMS256.txt of the release.
//
// Usage: node ci/setup-bun.mjs <dir>

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

import { isMusl } from "./host.mjs";

const { version, sha256 } = JSON.parse(
  readFileSync(new URL("./bun.json", import.meta.url), "utf-8")
);

function fail(message) {
  console.error(`setup-bun: ${message}`);
  process.exit(1);
}

if (!process.argv[2]) {
  fail("usage: node ci/setup-bun.mjs <dir>");
}
const directory = resolve(process.argv[2]);

const os = { darwin: "darwin", linux: "linux", win32: "windows" }[
  process.platform
];
const arch = { arm64: "aarch64", x64: "x64" }[process.arch];
const asset = `bun-${os}-${arch}${isMusl() ? "-musl" : ""}`;
if (!Object.hasOwn(sha256, asset)) {
  fail(`no pinned Bun for ${process.platform} ${process.arch}`);
}

const url = `https://github.com/oven-sh/bun/releases/download/bun-v${version}/${asset}.zip`;
const response = await fetch(url);
if (!response.ok) {
  fail(`the download of ${url} failed with status ${response.status}`);
}
const archive = Buffer.from(await response.arrayBuffer());
const actual = createHash("sha256").update(archive).digest("hex");
if (actual !== sha256[asset]) {
  fail(`${asset}.zip has the SHA-256 ${actual}, not ${sha256[asset]}`);
}

mkdirSync(directory, { recursive: true });
const zip = join(directory, `${asset}.zip`);
writeFileSync(zip, archive);
// The tar of Windows reads zip files; elsewhere unzip is needed.
const [command, args] =
  process.platform === "win32"
    ? [
        join(process.env.SystemRoot, "System32", "tar.exe"),
        ["-xf", zip, "-C", directory]
      ]
    : ["unzip", ["-q", "-o", zip, "-d", directory]];
const extracted = spawnSync(command, args, {
  stdio: ["ignore", "ignore", "inherit"]
});
if (extracted.status !== 0) {
  fail(`cannot extract ${zip} with ${command}`);
}
console.log(
  join(directory, asset, process.platform === "win32" ? "bun.exe" : "bun")
);
