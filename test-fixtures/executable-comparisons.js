// What executable-regression.js and standalone-regression.js share: each tool runs under Node and
// as an executable on the same project, and both have to give the same exit status, standard
// output and files. The projects hold files that try to configure the runtime of the executable.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { delimiter, dirname, join, relative } from "node:path";
import process from "node:process";

import { nativePackageName } from "../lib/typemap/native-package.mjs";

const root = process.cwd();
const fixtures = join(root, "test-fixtures", "projects");
const windows = process.platform === "win32";
const exe = windows ? ".exe" : "";

// npm packages the tools import, for a scanned project to offer its own copies of
const PLANTED_PACKAGES = [
  "@appthreat/atom-common",
  "@babel/parser",
  "@typescript/typescript6",
  "hermes-parser",
  "svelte"
];

export function tree(directory) {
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

/** A stand-in for parsa that records that it was started. */
export function fakeParsa(path, record) {
  writeFileSync(path, `#!/bin/sh\necho ran > '${record}'\nexit 1\n`);
  chmodSync(path, 0o755);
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

/**
 * The runtimes a comparison needs. In CI a missing one fails the test, unless it was named as
 * one to skip; elsewhere the part that needs it is skipped and listed.
 *
 * @param {string} label name of the test, for messages
 * @param {string[]} [skip] keys of the runtimes to skip even when they are there
 */
export function requirements(label, skip = []) {
  const skipped = [];
  const need = (key, available, what) => {
    const wanted = !skip.includes(key);
    if (available && wanted) {
      return true;
    }
    assert.ok(
      !wanted || !["true", "1"].includes(process.env.CI),
      `${label}: ${what} is required in CI`
    );
    skipped.push(what);
    return false;
  };
  return { need, skipped };
}

/**
 * The comparisons for one set of executables.
 *
 * @param {Object} options
 * @param {string} options.temp directory for projects and outputs, with symlinks resolved
 * @param {(tool: string) => string[]} options.command the executable of a tool, or of
 *   `parsetools`, and the arguments that come before those of the tool
 * @param {Function} options.need see requirements
 * @param {Object} [options.baseEnv] environment of both sides
 */
export function createComparisons({
  temp,
  command,
  need,
  baseEnv = process.env
}) {
  const marker = join(temp, "planted-code-ran");
  const toolEnv = (env = {}) => ({ ...baseEnv, ...env });
  const runs = (program, args = ["--version"]) =>
    spawnSync(program, args, {
      encoding: "utf-8",
      env: toolEnv(),
      shell: false
    }).status === 0;

  const node = (tool, args, options) =>
    spawnSync(process.execPath, [join(root, `${tool}.js`), ...args], {
      env: toolEnv(),
      ...options
    });
  const compiled = (tool, args, options) => {
    const [program, ...first] = command(tool);
    return spawnSync(program, [...first, ...args], {
      env: toolEnv(),
      ...options
    });
  };
  const combined = (args, options) => compiled("parsetools", args, options);

  /** Files with which a scanned project could try to have a Bun program run its code. */
  function plantConfiguration(project) {
    const plant = (file, content) => {
      if (!existsSync(join(project, file))) {
        mkdirSync(dirname(join(project, file)), { recursive: true });
        writeFileSync(join(project, file), content);
      }
    };
    const code = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`;
    plant("bunfig.toml", 'preload = ["./planted.cjs"]\n');
    plant("planted.cjs", code);
    plant(
      ".env",
      "ASTGEN_TYPES=planted\nSCALASEM_TIMEOUT=1\nRUBY_CMD=planted\n"
    );
    plant(
      "package.json",
      JSON.stringify({
        name: "planted",
        bun: { preload: ["./planted.cjs"] },
        imports: { "#*": "./planted.cjs" }
      })
    );
    plant(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          paths: Object.fromEntries(
            PLANTED_PACKAGES.map((name) => [name, ["./planted.cjs"]])
          )
        }
      })
    );
    for (const name of PLANTED_PACKAGES) {
      plant(join("node_modules", name, "index.js"), code);
      plant(
        join("node_modules", name, "package.json"),
        JSON.stringify({ name, version: "99.0.0", main: "index.js" })
      );
    }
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
        combined([tool, ...args], { encoding: "utf-8" }),
        // as started by another caxa program, whose file happens to have the name of a tool
        combined([tool, ...args], {
          encoding: "utf-8",
          env: toolEnv({
            CAXA_EXECUTABLE: join(temp, `rbastgen${exe}`),
            CAXA_APP_DIR: temp
          })
        })
      ]) {
        const context = `${tool} ${args.join(" ")}: ${actual.stderr}`;
        assert.equal(actual.status, expected.status, context);
        assert.equal(actual.stdout, expected.stdout, context);
      }
    }
    for (const args of [[], ["--version"]]) {
      const usage = combined(args, { encoding: "utf-8" });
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

  /**
   * Puts a parsa into the platform package of a project, where Node's module resolution would
   * find it from the project.
   *
   * @returns {string} the file that exists once it was started
   */
  function plantParsa(source) {
    const platform = nativePackageName();
    const planted = join(source, "node_modules", platform);
    mkdirSync(join(planted, "bin"), { recursive: true });
    writeFileSync(
      join(planted, "package.json"),
      JSON.stringify({ name: platform, version: "1.0.0" })
    );
    const record = join(temp, "parsa-ran");
    fakeParsa(join(planted, "bin", `parsa${exe}`), record);
    return record;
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
    const result = compare("rbastgen", "rbastgen", ["-i", source, "-o", out], {
      cwd: source,
      out
    });
    contains(result, ".rb.json", '"type"');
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
      assertStopped(
        "supervision",
        result,
        pidFile,
        /supervising process \d+ is/
      );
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
    if (!need("scala", counts.files > 0, "a Scala 3.3.7 compiler")) {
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
        PATH: `${join(home, "bin")}${delimiter}${toolEnv().PATH}`,
        SCALASEM_CACHE_DIR: join(temp, "cache-late"),
        SCALASEM_TIMEOUT: "3000"
      })
    });
    assertStopped("time limit", late, pidFile, /time limit is reached/);
    assert.notEqual(late.status, 0, "a run cut short passed for success");
    console.log("  stopped with its child at the time limit");
  }

  function checkRuntimes() {
    const plugin = (...path) => existsSync(join(root, "plugins", ...path));
    if (
      need(
        "php",
        plugin("bin", "php-parse") && runs("php"),
        "php with the built plugin"
      )
    ) {
      checkPhp();
    }
    if (
      need(
        "ruby",
        plugin("rubyastgen", "bundle", "ruby") && runs("ruby"),
        "ruby with the built plugin"
      )
    ) {
      checkRuby();
      checkParentDeath();
    }
    if (need("scala", runs("java", ["-version"]), "a JDK")) {
      checkScalasem();
    }
  }

  function checkNothingPlantedRan() {
    assert.ok(
      !existsSync(marker),
      "configuration or a module of a scanned project ran code"
    );
  }

  return {
    checkAstgen,
    checkNames,
    checkNothingPlantedRan,
    checkRuntimes,
    compare,
    compiled,
    node,
    plantParsa,
    project,
    toolEnv
  };
}
