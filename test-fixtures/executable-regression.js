// Builds the four tools as a Bun executable and compares what each writes with what Node writes.
// The executable is built from a copy of the repository, moved, and the copy deleted, so that
// nothing it does can come from the sources. In CI a missing runtime fails the test; elsewhere
// the part that needs it is skipped and named.
//
//   BUN_COMPILER=<bun 1.5.0 or newer> npm run test:executable
//
// The ruby and php comparisons need the plugins that build.sh makes, and scalasem needs a JDK
// and a Scala 3.3.7 compiler, from the local caches or fetched through sbt.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join, relative } from "node:path";
import process from "node:process";

import { TYPESCRIPT_LIB } from "../lib/executable.js";

const root = process.cwd();
const fixtures = join(root, "test-fixtures", "projects");
const inCi = ["true", "1"].includes(process.env.CI);
const windows = process.platform === "win32";
const exe = windows ? ".exe" : "";
const skipped = [];

function need(available, what) {
  if (!available) {
    assert.ok(!inCi, `executable-regression: ${what} is required in CI`);
    skipped.push(what);
  }
  return available;
}

const bun = process.env.BUN_COMPILER || "bun";
const bunVersion = spawnSync(bun, ["--version"], { encoding: "utf-8" });
const [major, minor] = (bunVersion.stdout || "").split(".").map(Number);
if (!need(major > 1 || (major === 1 && minor >= 5), "Bun 1.5.0 or newer")) {
  console.log(`executable-regression: skipped, ${skipped[0]} not found`);
  process.exit(0);
}

const runs = (command, args = ["--version"]) =>
  spawnSync(command, args, { encoding: "utf-8" }).status === 0;
const phpPlugin = existsSync(join(root, "plugins", "bin", "php-parse"));
const rubyPlugin = existsSync(
  join(root, "plugins", "rubyastgen", "bundle", "ruby")
);
const php = need(phpPlugin && runs("php"), "php with the built plugin");
const ruby = need(rubyPlugin && runs("ruby"), "ruby with the built plugin");

const temp = realpathSync(mkdtempSync(join(tmpdir(), "executable-")));
const marker = join(temp, "planted-code-ran");

function copySources(target) {
  const wanted = [
    "package.json",
    "package-lock.json",
    "LICENSE",
    "php.ini",
    "phpbatch.php",
    "ci",
    "lib",
    "node_modules",
    "plugins",
    ...readdirSync(root).filter((name) => name.endsWith(".js"))
  ];
  mkdirSync(target);
  for (const name of wanted) {
    cpSync(join(root, name), join(target, name), {
      recursive: true,
      verbatimSymlinks: true
    });
  }
}

function build() {
  const sources = join(temp, "sources");
  copySources(sources);
  const built = join(temp, "built");
  const args = [join(sources, "ci", "build-executable.mjs")];
  args.push("--bun", bun, "--out", built);
  if (!phpPlugin || !rubyPlugin) {
    args.push("--without-plugins");
  }
  const result = spawnSync(process.execPath, args, {
    cwd: sources,
    stdio: "inherit"
  });
  assert.equal(result.status, 0, "the executable was not built");
  const moved = join(temp, "moved");
  renameSync(built, moved);
  rmSync(sources, { recursive: true, force: true });
  // Where the build machine had the standard library declarations of TypeScript, someone else's
  // machine could have anything. Empty ones are left there, which the executable must not read.
  mkdirSync(join(sources, TYPESCRIPT_LIB), { recursive: true });
  for (const file of readdirSync(join(root, TYPESCRIPT_LIB))) {
    if (file.endsWith(".d.ts")) {
      writeFileSync(join(sources, TYPESCRIPT_LIB, file), "");
    }
  }
  return moved;
}

/** Configuration a scanned project could use to have a Bun program run its code. */
function plantConfiguration(project) {
  writeFileSync(join(project, "bunfig.toml"), 'preload = ["./planted.js"]\n');
  writeFileSync(
    join(project, "planted.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`
  );
  writeFileSync(
    join(project, ".env"),
    "ASTGEN_TYPES=planted\nSCALASEM_TIMEOUT=1\nRUBY_CMD=planted\n"
  );
}

function project(name, ...sources) {
  const target = join(temp, "projects", name);
  mkdirSync(target, { recursive: true });
  for (const source of sources) {
    cpSync(join(fixtures, source), target, { recursive: true });
  }
  plantConfiguration(target);
  return target;
}

function tree(directory) {
  const files = new Map();
  if (!existsSync(directory)) {
    return files;
  }
  for (const entry of readdirSync(directory, {
    recursive: true,
    withFileTypes: true
  })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      files.set(relative(directory, path), readFileSync(path, "utf-8"));
    }
  }
  return files;
}

// What differs from one run to the next, whichever runtime: the time in the manifests, and the
// private directory phpastgen names in a parse error. The workers of phpastgen and rbastgen
// finish in any order, so the lines of a .jsonl record are compared sorted.
const normalise = (text) =>
  text
    .replace(/"generated_at":"[^"]*"/g, '"generated_at":""')
    .replace(/phpastgen-[A-Za-z0-9]{6}(?=[\\/])/g, "phpastgen-");
const lines = (text) => text.split("\n").sort().join("\n");
const comparable = (file, text) =>
  file.endsWith(".jsonl") ? lines(normalise(text)) : text;

/** The text around the first place where two outputs differ. */
function firstDifference(want, got) {
  let at = 0;
  while (at < want.length && want[at] === got[at]) {
    at += 1;
  }
  const around = (text) =>
    JSON.stringify(text.slice(Math.max(0, at - 100), at + 100));
  return `node:       ${around(want)}\nexecutable: ${around(got)}`;
}

const toolEnv = (env = {}) => ({ ...process.env, ...env });

let moved;
const executable = (tool) => join(moved, `${tool}${exe}`);
const node = (tool, args, options) =>
  spawnSync(process.execPath, [join(root, `${tool}.js`), ...args], options);
const compiled = (tool, args, options) =>
  spawnSync(executable(tool), args, options);

/**
 * Runs a tool under Node and as the executable on the same project and output path, and
 * requires the same exit status, standard output and files.
 */
function compare(name, tool, args, { cwd, out, env, nodeEnv, exeEnv } = {}) {
  const results = [node, compiled].map((run, i) => {
    rmSync(out, { recursive: true, force: true });
    const result = run(tool, args, {
      cwd,
      encoding: "utf-8",
      env: toolEnv({ ...env, ...(i ? exeEnv : nodeEnv) }),
      maxBuffer: 64 * 1024 * 1024
    });
    assert.equal(result.error, undefined, `${name}: ${result.error}`);
    return { ...result, files: tree(out) };
  });
  const [expected, actual] = results;
  const context = `${name}\nnode: ${expected.stderr}\nexecutable: ${actual.stderr}`;
  assert.equal(actual.status, expected.status, context);
  assert.equal(
    lines(normalise(actual.stdout)),
    lines(normalise(expected.stdout)),
    context
  );
  assert.deepEqual(
    [...actual.files.keys()].sort(),
    [...expected.files.keys()].sort(),
    context
  );
  for (const [file, content] of expected.files) {
    const want = comparable(file, content);
    const got = comparable(file, actual.files.get(file));
    assert.ok(
      got === want,
      `${name}: ${file} differs\n${firstDifference(want, got)}\n${context}`
    );
  }
  console.log(`  same: ${name} (${expected.files.size} files)`);
  return actual;
}

const contains = (result, suffix, text) =>
  assert.ok(
    [...result.files].some(
      ([file, content]) => file.endsWith(suffix) && content.includes(text)
    ),
    `no ${suffix} output holds ${text}, but the run wrote\n${[...result.files]
      .map(([file, content]) => `${file}: ${content.slice(0, 500)}`)
      .join("\n")}\n${result.stdout}\n${result.stderr}`
  );

function checkNames() {
  for (const [tool, args] of [
    ["astgen", ["--version"]],
    ["astgen", ["--help"]],
    ["phpastgen", ["--version"]],
    ["phpastgen", ["--help"]],
    ["scalasem", []],
    ["scalasem", [join(temp, "missing")]],
    ["astgen", ["-i", join(temp, "missing")]]
  ]) {
    const expected = node(tool, args, { encoding: "utf-8" });
    for (const actual of [
      compiled(tool, args, { encoding: "utf-8" }),
      spawnSync(executable("parsetools"), [tool, ...args], {
        encoding: "utf-8"
      })
    ]) {
      const context = `${tool} ${args.join(" ")}: ${actual.stderr}`;
      assert.equal(actual.status, expected.status, context);
      assert.equal(actual.stdout, expected.stdout, context);
    }
  }
  for (const args of [[], ["--version"]]) {
    const usage = spawnSync(executable("parsetools"), args, {
      encoding: "utf-8"
    });
    assert.equal(usage.status, 1);
    assert.match(usage.stderr, /usage: parsetools <tool>/);
  }
  console.log("  same: versions, help, exit codes, names");
}

function checkAstgen() {
  const typed = project(
    "typed",
    "typescript-parsing",
    "type-inference-regression"
  );
  // the standard library types come from the declarations embedded in the executable
  writeFileSync(
    join(typed, "standard.ts"),
    "export const made = new Map<string, number>();\nexport const names = [1, 2].map(String);\nexport const later = Promise.resolve(new Date());\n"
  );
  // one file under two spellings, which only a case insensitive file system resolves
  writeFileSync(
    join(typed, "cased.ts"),
    "export class Cased { private a = 1; }\n"
  );
  writeFileSync(
    join(typed, "casing.ts"),
    'import { Cased } from "./Cased";\nimport { Cased as Other } from "./cased";\nexport const both = [new Cased(), new Other()];\n'
  );
  const out = join(temp, "out");
  const astgen = (name, source, args, env) =>
    compare(name, "astgen", ["-i", source, "-o", out, ...args], {
      cwd: source,
      out,
      env: { ASTGEN_TYPES: "ts6", ...env }
    });

  const ts = astgen("astgen -t ts", typed, ["-t", "ts"]);
  contains(ts, ".typemap", "Promise<Date>");
  contains(ts, ".typemap", "Map<string, number>");
  assert.doesNotMatch(ts.stderr, /worker|planted/);
  const sharded = astgen("astgen type workers", typed, ["-t", "ts"], {
    ASTGEN_TYPE_WORKERS: "2"
  });
  assert.doesNotMatch(sharded.stderr, /worker/);
  const js = astgen("astgen -t js", project("plain", "simple-js"), [
    "-t",
    "js"
  ]);
  contains(js, "index.js.json", '"type"');
  const vue = astgen("astgen -t vue", project("vue", "vue-precision"), [
    "-t",
    "vue"
  ]);
  contains(vue, ".vue.json", '"type"');
  // the other template languages are found by auto detection, in a project with a package.json
  for (const [source, suffix] of [
    ["svelte-precision", ".svelte.json"],
    ["astro-precision", ".astro.json"],
    ["angular-template", ".html.json"]
  ]) {
    const detected = project(source, source);
    if (!existsSync(join(detected, "package.json"))) {
      writeFileSync(join(detected, "package.json"), "{}\n");
    }
    contains(astgen(`astgen ${source}`, detected, []), suffix, '"type"');
  }

  // a file too large for the process: the executable starts itself instead of a script
  const large = join(temp, "projects", "large");
  mkdirSync(large, { recursive: true });
  writeFileSync(
    join(large, "large.js"),
    `export const text = "${"x".repeat(15 * 1024 * 1024)}";\n`
  );
  const huge = compare(
    "astgen large file",
    "astgen",
    ["-i", large, "-o", out, "-t", "js", "--tsTypes", "false"],
    { cwd: large, out }
  );
  assert.match(huge.stderr, /parsing it in a process of its own/);
  assert.doesNotMatch(huge.stderr, /Failure/);
  assert.ok(huge.files.get("large.js.json").length > 15 * 1024 * 1024);
}

/** A stand-in for parsa that records that it was started. */
function fakeParsa(path, record) {
  writeFileSync(path, `#!/bin/sh\necho ran > '${record}'\nexit 1\n`);
  chmodSync(path, 0o755);
}

function checkNativeLookup() {
  if (windows) {
    return;
  }
  const source = project("native", "typescript-parsing");
  const platform = `@appthreat/parsa-${process.platform}-${process.arch}`;
  const planted = join(source, "node_modules", platform);
  mkdirSync(join(planted, "bin"), { recursive: true });
  writeFileSync(
    join(planted, "package.json"),
    JSON.stringify({ name: platform, version: "1.0.0" })
  );
  const record = join(temp, "parsa-ran");
  fakeParsa(join(planted, "bin", "parsa"), record);
  const run = () =>
    compiled("astgen", ["-i", source, "-o", join(temp, "out"), "-t", "ts"], {
      cwd: source,
      encoding: "utf-8",
      env: toolEnv({ PATH: "", ASTGEN_TYPES: "", ASTGEN_NATIVE_BIN: "" })
    });
  const without = run();
  assert.equal(without.status, 0, without.stderr);
  assert.match(without.stderr, /beside the executable/);
  assert.ok(!existsSync(record), "a parsa of the scanned project ran");

  const beside = join(moved, "parsa");
  assert.ok(!existsSync(beside));
  fakeParsa(beside, record);
  try {
    run();
    assert.ok(existsSync(record), "the parsa beside the executable did not run");
  } finally {
    rmSync(beside);
  }
  console.log("  parsa is looked up beside the executable only");
}

function checkPhp() {
  const source = project("php", "php-parsing", "php-contract");
  const out = join(temp, "out");
  const result = compare(
    "phpastgen batch",
    "phpastgen",
    ["-i", source, "-o", out],
    { cwd: source, out }
  );
  contains(result, ".php.json", '"nodeType"');
  const single = compare(
    "phpastgen passthrough",
    "phpastgen",
    ["--json-dump", join(source, "greeter.php")],
    {
      cwd: source,
      out,
      // the parser is each side's own copy of the plugin
      nodeEnv: { PHP_PARSER_BIN: "" },
      exeEnv: { PHP_PARSER_BIN: "" }
    }
  );
  assert.match(single.stdout, /"nodeType"/);
}

function checkRuby() {
  const source = project("ruby", "ruby-parsing");
  const out = join(temp, "out");
  const result = compare(
    "rbastgen",
    "rbastgen",
    ["-i", source, "-o", out],
    { cwd: source, out }
  );
  contains(result, ".rb.json", '"type"');
}

/** A process that is gone, for a tool to believe it was supervising it. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function assertStopped(name, result, pidFile, message) {
  assert.equal(result.error, undefined, `${name} was not stopped`);
  assert.match(result.stderr, message, name);
  assert.ok(existsSync(pidFile), `${name}: the child was not started`);
  if (!windows) {
    const pid = Number(readFileSync(pidFile, "utf-8"));
    assert.ok(!isAlive(pid), `${name} left its child ${pid} running`);
  }
}

function checkParentDeath() {
  const pidFile = join(temp, "ruby.pid");
  const sleeper = join(temp, "sleeper.rb");
  writeFileSync(
    sleeper,
    `File.write(${JSON.stringify(pidFile)}, Process.pid.to_s)\nsleep 60\n`
  );
  const options = {
    encoding: "utf-8",
    timeout: 30000,
    env: toolEnv({
      RUBY_ASTGEN_BIN: sleeper,
      ATOM_PARENT_PID: String(deadPid())
    })
  };
  // the exit status is whatever Node gives: rbastgen can return before the watchdog ends it
  const [expected, actual] = [node, compiled].map((run) => {
    rmSync(pidFile, { force: true });
    const result = run("rbastgen", ["-i", temp], options);
    assertStopped("supervision", result, pidFile, /supervising process \d+ is/);
    return result;
  });
  if (!windows) {
    assert.equal(actual.status, expected.status);
  }
  console.log("  stopped with its child when the supervisor is gone");
}

function checkScalasem() {
  const source = join(temp, "projects", "scala");
  cpSync(join(fixtures, "scala", "showcase"), source, { recursive: true });
  plantConfiguration(source);
  const out = join(temp, "scala-out");
  const report = join(out, "slices.json");
  const caches = [join(temp, "cache-node"), join(temp, "cache-executable")];
  // separate caches, so that each side compiles the inspector from its own file
  const result = compare(
    "scalasem",
    "scalasem",
    [source, report, "--no-build", "--pretty"],
    {
      cwd: source,
      out,
      nodeEnv: { SCALASEM_CACHE_DIR: caches[0] },
      exeEnv: { SCALASEM_CACHE_DIR: caches[1] }
    }
  );
  const counts = JSON.parse(result.files.get("slices.json"))._meta.counts;
  if (!need(counts.files > 0, "a Scala 3.3.7 compiler")) {
    return;
  }
  assert.ok(counts.crypto > 0, "the embedded rules were not applied");
  assert.ok(
    readdirSync(caches[1]).some((name) => name.startsWith("inspector-")),
    "the executable did not compile the inspector"
  );

  if (windows) {
    return;
  }
  // the time limit, with a java that never returns
  const home = join(temp, "java-home");
  const pidFile = join(temp, "java.pid");
  mkdirSync(join(home, "bin"), { recursive: true });
  writeFileSync(
    join(home, "bin", "java"),
    `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 60\n`
  );
  chmodSync(join(home, "bin", "java"), 0o755);
  const late = compiled("scalasem", [source, report, "--no-build"], {
    encoding: "utf-8",
    timeout: 30000,
    env: toolEnv({
      JAVA_HOME: home,
      PATH: `${join(home, "bin")}${delimiter}${process.env.PATH}`,
      SCALASEM_CACHE_DIR: join(temp, "cache-late"),
      SCALASEM_TIMEOUT: "3000"
    })
  });
  assertStopped("time limit", late, pidFile, /time limit is reached/);
  assert.notEqual(late.status, 0, "a run cut short passed for success");
  console.log("  stopped with its child at the time limit");
}

try {
  moved = build();
  assert.ok(statSync(executable("parsetools")).size > 0);
  checkNames();
  checkAstgen();
  checkNativeLookup();
  if (php) {
    checkPhp();
  }
  if (ruby) {
    checkRuby();
    checkParentDeath();
  }
  if (need(runs("java", ["-version"]), "a JDK")) {
    checkScalasem();
  }
  assert.ok(
    !existsSync(marker),
    `configuration of a scanned project ran code (${basename(marker)})`
  );
  console.log(
    `executable-regression: ok${skipped.length ? `, skipped: ${skipped.join(", ")}` : ""}`
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
