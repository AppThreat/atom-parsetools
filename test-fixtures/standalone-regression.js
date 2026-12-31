// Compares the single-file binaries of ci/build-standalone.mjs with Node: every tool on its own,
// then the four of them through parsetools. The binaries run from a copy, after the sources they
// were built from are gone, with no node or bun on PATH and with a private extraction directory.
//
//   STANDALONE_DIR=<dir> npm run test:standalone
//
// Without STANDALONE_DIR the binaries are built first, which needs the Bun that ci/bun.json
// names, in BUN_COMPILER or on PATH; STANDALONE_PARSA names a parsa to pack into that build.
// STANDALONE_SKIP is a comma separated list of php, ruby and scala to leave out. In CI any other
// runtime that is missing fails the test, and so do binaries without parsa.
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  chownSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";

import { hostPlatform } from "../ci/host.mjs";
import {
  createComparisons,
  requirements,
  tree
} from "./executable-comparisons.js";

const root = process.cwd();
const windows = process.platform === "win32";
const exe = windows ? ".exe" : "";
const TOOLS = ["astgen", "phpastgen", "rbastgen", "scalasem"];
const skip = (process.env.STANDALONE_SKIP || "")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);
for (const name of skip) {
  assert.ok(
    ["php", "ruby", "scala"].includes(name),
    `STANDALONE_SKIP: ${name} is not one of php, ruby, scala`
  );
}
if (skip.length) {
  console.log(`standalone-regression: STANDALONE_SKIP leaves out ${skip}`);
}
const { need, skipped } = requirements("standalone-regression", skip);
// The temporary directory of Windows can have a short name such as RUNNER~1, which only the native
// function resolves. The manifests that are compared hold paths below it.
const temp = realpathSync.native(
  mkdtempSync(join(tmpdir(), "standalone-"))
);

function build() {
  const out = join(temp, "built");
  const args = [join(root, "ci", "build-standalone.mjs")];
  args.push("--out", out, "--platform", hostPlatform());
  if (process.env.STANDALONE_PARSA) {
    args.push("--parsa", process.env.STANDALONE_PARSA);
  }
  const plugins = [
    join("bin", "php-parse"),
    join("rubyastgen", "bundle", "ruby")
  ].every((path) => existsSync(join(root, "plugins", path)));
  if (!plugins) {
    args.push("--without-plugins");
  }
  const result = spawnSync(process.execPath, args, { stdio: "inherit" });
  assert.equal(result.status, 0, "the binaries were not built");
  return out;
}

/** Copies the binaries away from where they were built, and checks what is published with them. */
function copyBinaries(from) {
  const to = join(temp, "moved");
  mkdirSync(to);
  for (const tool of [...TOOLS, "parsetools"]) {
    const name = `${tool}-${hostPlatform()}`;
    const file = `${name}${exe}`;
    const hash = createHash("sha256")
      .update(readFileSync(join(from, file)))
      .digest("hex");
    assert.equal(
      readFileSync(join(from, `${file}.sha256`), "utf-8"),
      `${hash}  ${file}\n`
    );
    const metadata = JSON.parse(
      readFileSync(join(from, `${name}-metadata.json`), "utf-8")
    );
    assert.ok(metadata.components.some(({ name }) => name === "bun"));
    copyFileSync(join(from, file), join(to, file), constants.COPYFILE_FICLONE);
  }
  return to;
}

const RUNTIMES = new Set(
  ["node", "nodejs", "npm", "npx", "corepack", "bun", "bunx"].flatMap(
    (name) => [name, `${name}.exe`, `${name}.cmd`]
  )
);

/**
 * PATH without node and bun. A directory that holds one of them is replaced by a directory of
 * links to everything else in it, since php and ruby are often installed beside node. Windows
 * needs a privilege for symlinks, so such a directory is left out there.
 */
function pathWithoutRuntimes() {
  const directories = [];
  for (const [i, entry] of (process.env.PATH || "")
    .split(delimiter)
    .entries()) {
    if (!isAbsolute(entry) || !existsSync(entry)) {
      continue;
    }
    const names = readdirSync(entry);
    if (!names.some((name) => RUNTIMES.has(name.toLowerCase()))) {
      directories.push(entry);
    } else if (!windows) {
      const mirror = join(temp, "path", String(i));
      mkdirSync(mirror, { recursive: true });
      for (const name of names.filter((name) => !RUNTIMES.has(name))) {
        symlinkSync(join(entry, name), join(mirror, name));
      }
      directories.push(mirror);
    }
  }
  return directories.join(delimiter);
}

function environment() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(CAXA_|BUN_|NODE_|ASTGEN_|SCALASEM_|ATOM_PARENT_PID$|PATH$)/i.test(
          name
        )
    )
  );
  env.PATH = pathWithoutRuntimes();
  env.CAXA_TEMP_DIR = join(temp, "caxa");
  for (const name of ["node", "bun"]) {
    const found = spawnSync(name, ["--version"], { env });
    assert.equal(found.error?.code, "ENOENT", `${name} is still on PATH`);
  }
  return env;
}

/** Starts every binary for the first time and checks what it unpacks. */
function checkPayloads(binary, env) {
  const apps = join(env.CAXA_TEMP_DIR, "apps");
  const plugins = existsSync(join(root, "plugins", "bin", "php-parse"));
  const bundle = existsSync(
    join(root, "plugins", "rubyastgen", "bundle", "ruby")
  );
  const support = {
    astgen: [],
    phpastgen: ["phpbatch.php", "php.ini", ...(plugins ? ["plugins"] : [])],
    rbastgen: bundle ? ["plugins"] : [],
    scalasem: ["lib"]
  };
  support.parsetools = [...new Set(Object.values(support).flat())];
  const unpacked = {};
  for (const [tool, files] of Object.entries(support)) {
    const before = existsSync(apps) ? readdirSync(apps) : [];
    spawnSync(binary(tool), ["--version"], { env, cwd: temp });
    const added = readdirSync(apps).filter((id) => !before.includes(id));
    assert.equal(added.length, 1, `${tool} was not unpacked`);
    const app = join(apps, added[0], "0", "app");
    const parsa = `parsa${exe}`;
    const packed = existsSync(join(app, parsa));
    assert.deepEqual(
      readdirSync(app).sort(),
      [
        `main${exe}`,
        "LICENSE",
        "licenses",
        ...files,
        ...(packed ? [parsa] : [])
      ].sort(),
      `the files of ${tool}`
    );
    for (const directory of ["bun", "@cdxgen/caxa", "@appthreat/atom-common"]) {
      assert.ok(
        readdirSync(join(app, "licenses", directory)).length,
        `${tool} has no licence of ${directory}`
      );
    }
    if (packed) {
      assert.ok(["astgen", "parsetools"].includes(tool), `parsa in ${tool}`);
      accessSync(join(app, parsa), constants.X_OK);
      assert.ok(
        existsSync(join(app, "licenses", "parsa", "THIRD-PARTY-NOTICES.md"))
      );
    }
    unpacked[tool] = { app, parsa: packed ? join(app, parsa) : undefined };
  }
  assert.equal(
    Boolean(unpacked.astgen.parsa),
    Boolean(unpacked.parsetools.parsa),
    "parsa is in one of astgen and parsetools only"
  );
  console.log("  each binary holds the files and licences of its tool");
  return unpacked;
}

/** The name of a link or a copy of the combined binary chooses the tool. */
function checkRenamed(binary, unpacked, env) {
  const run = (file, args, extra) =>
    spawnSync(file, args, {
      encoding: "utf-8",
      env: { ...env, ...extra }
    });
  const version = (tool) =>
    spawnSync(process.execPath, [join(root, `${tool}.js`), "--version"], {
      encoding: "utf-8",
      env
    }).stdout;
  for (const [kind, make] of [
    ["copy", copyFileSync],
    ["hard-link", linkSync],
    // Windows needs a privilege for symlinks.
    ...(windows ? [] : [["symlink", symlinkSync]])
  ]) {
    const directory = join(temp, kind);
    mkdirSync(directory);
    for (const tool of ["astgen", "phpastgen"]) {
      const file = join(directory, `${tool}${exe}`);
      make(binary("parsetools"), file);
      const result = run(file, ["--version"]);
      assert.equal(result.stdout, version(tool), `${kind}: ${result.stderr}`);
      const found = run(tool, ["--version"], {
        PATH: `${directory}${delimiter}${env.PATH}`
      });
      assert.equal(found.stdout, version(tool), `${kind}: ${found.stderr}`);
    }
    rmSync(directory, { recursive: true });
  }
  if (!windows) {
    // A symlink without the name of a tool leaves the choice to the first argument.
    const link = join(temp, "tools");
    symlinkSync(binary("parsetools"), link);
    assert.equal(run(link, ["astgen", "--version"]).stdout, version("astgen"));
    assert.match(run(link, ["-i", "."]).stderr, /as the first argument/);
  }
  // The unpacked program with what another caxa program, called rbastgen, hands to its children.
  const main = join(unpacked.parsetools.app, `main${exe}`);
  const inherited = {
    CAXA_ARGV0: "rbastgen",
    CAXA_EXECUTABLE: join(temp, `rbastgen${exe}`),
    CAXA_APP_DIR: join(unpacked.astgen.app, "..")
  };
  assert.equal(
    run(main, ["astgen", "--version"], inherited).stdout,
    version("astgen")
  );
  assert.match(run(main, [], inherited).stderr, /usage: parsetools/);
  console.log("  a link or a copy runs the tool it is named after");
}

/**
 * A program that another user put into the shared default directory before the first start does not
 * run. Only root can give a directory to another user, so the other owner is checked as root only.
 */
function checkPlantedDirectory(binary, unpacked, env) {
  if (windows) {
    return; // the temporary directory belongs to the user there
  }
  const app = relative(env.CAXA_TEMP_DIR, unpacked.astgen.app);
  const uid = process.geteuid();
  for (const [label, expose] of [
    ["writable by others", (shared) => chmodSync(shared, 0o777)],
    ...(uid === 0
      ? [["of another owner", (shared) => chownSync(shared, 12345, 12345)]]
      : [])
  ]) {
    const directory = join(temp, "planted");
    const shared = join(directory, "caxa");
    const ran = join(directory, "ran");
    mkdirSync(join(shared, app), { recursive: true });
    writeFileSync(join(shared, app, "main"), `#!/bin/sh\n: > "${ran}"\n`, {
      mode: 0o755
    });
    const start = () =>
      spawnSync(binary("astgen"), ["--version"], {
        encoding: "utf-8",
        env: { ...env, CAXA_TEMP_DIR: undefined, TMPDIR: directory }
      });
    // The planted program is where the binary looks: it runs while the directory is trusted.
    chmodSync(shared, 0o755);
    start();
    assert.ok(existsSync(ran), "the planted program is not in the right place");
    rmSync(ran);
    expose(shared);
    const result = start();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!existsSync(ran), `a program in a directory ${label} ran`);
    assert.ok(existsSync(join(directory, `caxa-${uid}`, app, "main")));
    rmSync(directory, { recursive: true });
  }
  console.log("  a program planted in the default directory does not run");
}

/** The packed parsa types a project, and one in the project's node_modules never runs. */
function checkParsa(checks, parsa, label) {
  const { compare, compiled, plantParsa, project, toolEnv } = checks;
  const source = project(`native ${label}`, "typescript-parsing");
  const record = plantParsa(source);
  const out = join(temp, "out");
  const args = ["-i", source, "-o", out, "-t", "ts"];
  if (parsa) {
    const result = compare(`${label} with the packed parsa`, "astgen", args, {
      cwd: source,
      out,
      env: { PATH: "" },
      nodeEnv: { ASTGEN_NATIVE_BIN: parsa }
    });
    const types = result.files
      .get("astgen_manifest.jsonl")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find(({ kind }) => kind === "types");
    assert.equal(types.engine, "native", JSON.stringify(types));
    assert.equal(types.binary, parsa);
    assert.ok(types.typemap_files > 0);
  } else {
    const result = compiled("astgen", args, {
      cwd: source,
      encoding: "utf-8",
      env: toolEnv({ PATH: "" })
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /beside the executable/);
  }
  assert.ok(!existsSync(record), "a parsa of the scanned project ran");
}

/** Two first starts at once share an extraction directory that does not exist yet. */
async function checkConcurrentStarts({ node, project }, binary, env) {
  const source = project("concurrent", "simple-js");
  const args = (out) => ["-i", source, "-o", out, "-t", "js"];
  const typed = { ...env, ASTGEN_TYPES: "ts6" };
  const expected = join(temp, "concurrent-node");
  assert.equal(node("astgen", args(expected), { env: typed }).status, 0);
  const cold = { ...typed, CAXA_TEMP_DIR: join(temp, "cold") };
  const start = (out) =>
    new Promise((done, failed) => {
      const child = spawn(binary("astgen"), args(out), {
        cwd: source,
        env: cold,
        stdio: ["ignore", "ignore", "pipe"]
      });
      let stderr = "";
      child.stderr.on("data", (text) => {
        stderr += text;
      });
      child.on("error", failed);
      child.on("close", (status) => done({ status, stderr }));
    });
  const outs = [1, 2].map((i) => join(temp, `concurrent-${i}`));
  const results = await Promise.all(outs.map(start));
  const wanted = tree(expected);
  assert.ok(wanted.size > 0);
  for (const [i, { status, stderr }] of results.entries()) {
    assert.equal(status, 0, stderr);
    assert.deepEqual(tree(outs[i]), wanted);
  }
  rmSync(cold.CAXA_TEMP_DIR, { recursive: true, force: true });
  console.log("  same: two first starts at once");
}

try {
  const given = process.env.STANDALONE_DIR;
  const moved = copyBinaries(given ? resolve(given) : build());
  rmSync(join(temp, "built"), { recursive: true, force: true });
  const binary = (tool) => join(moved, `${tool}-${hostPlatform()}${exe}`);
  const env = environment();
  const unpacked = checkPayloads(binary, env);
  assert.ok(
    !relative(temp, unpacked.astgen.app).startsWith(".."),
    "the private extraction directory was not used"
  );
  checkRenamed(binary, unpacked, env);
  checkPlantedDirectory(binary, unpacked, env);

  for (const [label, command] of [
    ["single tools", (tool) => [binary(tool)]],
    [
      "parsetools",
      (tool) => [binary("parsetools"), ...(TOOLS.includes(tool) ? [tool] : [])]
    ]
  ]) {
    console.log(`${label}:`);
    const directory = join(temp, label.replace(" ", "-"));
    mkdirSync(directory);
    const checks = createComparisons({
      temp: directory,
      command,
      need,
      baseEnv: env
    });
    checks.checkNames();
    checks.checkAstgen();
    checkParsa(
      checks,
      unpacked[label === "parsetools" ? label : "astgen"].parsa,
      label
    );
    checks.checkRuntimes();
    if (label === "single tools") {
      await checkConcurrentStarts(checks, binary, env);
    }
    checks.checkNothingPlantedRan();
    rmSync(directory, { recursive: true, force: true });
  }
  if (!unpacked.astgen.parsa) {
    assert.ok(!process.env.CI, "the binaries were built without parsa");
    skipped.push("the packed parsa (the binaries were built without one)");
  }
  console.log(
    `standalone-regression: ok${skipped.length ? `, skipped: ${[...new Set(skipped)].join(", ")}` : ""}`
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
