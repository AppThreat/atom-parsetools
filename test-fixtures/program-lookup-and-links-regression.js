// The generators run inside an untrusted checkout. A program is never started by a bare name or
// from the scanned input, a missing tool stops the run with a message and a non-zero exit, a link
// in the checkout never brings a file from another tree into the output, and an input that cannot
// be read is an error rather than an empty result.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { commandToRun, run, sbtLaunchJar } from "../lib/scalasem/util.js";
import { phpCommand } from "../phpastgen.js";
import { findNativeBinary } from "../lib/typemap/native.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(__dirname);
const isWin = process.platform === "win32";
const tempRoots = [];

const makeTempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "parsetools-lookup-"));
  tempRoots.push(root);
  return root;
};

test.after(() => {
  for (const root of tempRoots) {
    try {
      chmodSync(root, 0o755);
      rmSync(root, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

// A program that records that it ran by touching "<itself>.ran".
const plantProgram = (dir, name) => {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, '#!/bin/sh\ntouch "$0.ran"\necho "ruby 3.4.0"\nexit 0\n');
  chmodSync(file, 0o755);
  return file;
};

const withEnv = (vars, fn) => {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = vars[key];
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
};

const filesUnder = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });

test("scalasem resolves no command that the lookup cannot find", () => {
  const root = makeTempRoot();
  assert.equal(
    commandToRun("no-such-tool-for-scalasem", { PATH: join(root, "bin") }),
    null
  );
});

test(
  "scalasem does not start a program found only through the project",
  { skip: isWin },
  () => {
    const root = makeTempRoot();
    const project = join(root, "project");
    const planted = plantProgram(project, "fakebuild");
    // The empty entry stands for the working directory, which is the project.
    const result = run("fakebuild", [], {
      cwd: project,
      env: { PATH: ":/usr/bin:/bin" }
    });
    assert.ok(result.error, "the run reports the missing program");
    assert.match(
      result.error.message,
      /not found in the PATH directories outside the scanned project/
    );
    assert.ok(
      !existsSync(`${planted}.ran`),
      "the program in the project was not started"
    );
    const viaPath = run("fakebuild", [], {
      cwd: project,
      env: { PATH: join(project) }
    });
    assert.ok(viaPath.error);
    assert.ok(!existsSync(`${planted}.ran`));
    // The build's own wrapper, chosen by scalasem, is still allowed.
    const wrapper = run(planted, [], { cwd: project, projectCommand: true });
    assert.equal(wrapper.status, 0);
    assert.ok(existsSync(`${planted}.ran`));
  }
);

test("the sbt launcher jar never comes from a relative PATH entry or the project", () => {
  const root = makeTempRoot();
  const project = join(root, "project");
  const relBin = join(project, "tools");
  mkdirSync(relBin, { recursive: true });
  writeFileSync(join(relBin, "sbt.bat"), "");
  writeFileSync(join(relBin, "sbt-launch.jar"), "");
  const oldCwd = process.cwd();
  try {
    process.chdir(project);
    assert.equal(sbtLaunchJar({ PATH: "tools" }), undefined);
  } finally {
    process.chdir(oldCwd);
  }
  assert.equal(sbtLaunchJar({ PATH: relBin }, project), undefined);
  assert.equal(
    sbtLaunchJar({ SBT_LAUNCH_JAR: join(relBin, "sbt-launch.jar") }, project),
    undefined
  );
  assert.equal(
    sbtLaunchJar({ PATH: relBin }, join(root, "elsewhere")),
    join(relBin, "sbt-launch.jar")
  );
});

test("phpastgen resolves no PHP from inside the input", { skip: isWin }, () => {
  const root = makeTempRoot();
  const input = join(root, "input");
  const planted = plantProgram(join(input, "bin"), "php");
  withEnv({ PHP_CMD: planted, ATOM_CWD: undefined }, () => {
    assert.equal(
      phpCommand(input),
      null,
      "a PHP_CMD inside the input is refused"
    );
  });
  withEnv(
    { PHP_CMD: undefined, PATH: join(input, "bin"), ATOM_CWD: undefined },
    () => {
      assert.equal(phpCommand(input), null);
      assert.equal(phpCommand(), join(input, "bin", "php"));
    }
  );
});

test(
  "phpastgen and rbastgen stop with a message when the runtime is only inside the input",
  { skip: isWin },
  () => {
    const root = makeTempRoot();
    const input = join(root, "input");
    mkdirSync(input, { recursive: true });
    writeFileSync(join(input, "app.php"), "<?php\n");
    writeFileSync(join(input, "app.rb"), "x = 1\n");
    const php = plantProgram(join(input, "bin"), "php");
    const ruby = plantProgram(join(input, "bin"), "ruby");
    const env = {
      ...process.env,
      PATH: join(input, "bin"),
      PHP_CMD: "",
      RUBY_CMD: "",
      ATOM_RUBY_HOME: "",
      ATOM_CWD: ""
    };
    const phpRun = spawnSync(
      process.execPath,
      [
        join(repoRoot, "phpastgen.js"),
        "-i",
        input,
        "-o",
        join(root, "php-out")
      ],
      { cwd: input, env, encoding: "utf-8" }
    );
    assert.notEqual(phpRun.status, 0);
    assert.match(
      phpRun.stdout + phpRun.stderr,
      /PHP was not found in the PATH directories outside the scanned project/
    );
    assert.ok(!existsSync(`${php}.ran`));
    const rbRun = spawnSync(
      process.execPath,
      [join(repoRoot, "rbastgen.js"), "-i", input, "-o", join(root, "rb-out")],
      { cwd: input, env, encoding: "utf-8" }
    );
    if (/ruby_ast_gen was not found/.test(rbRun.stdout + rbRun.stderr)) {
      return; // plugins are not built
    }
    assert.notEqual(rbRun.status, 0);
    assert.match(
      rbRun.stdout + rbRun.stderr,
      /Ruby was not found in the PATH directories outside the scanned project/
    );
    assert.ok(!existsSync(`${ruby}.ran`));
  }
);

const runAstgen = (args, env = {}) =>
  spawnSync(process.execPath, [join(repoRoot, "astgen.js"), ...args], {
    cwd: repoRoot,
    encoding: "utf-8",
    env: { ...process.env, ...env }
  });

test("astgen exits non-zero when the input cannot be read", () => {
  const root = makeTempRoot();
  const missing = runAstgen([
    "-i",
    join(root, "missing"),
    "-o",
    join(root, "out"),
    "-t",
    "js"
  ]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /cannot read the input directory/);
});

test(
  "astgen exits non-zero for an input it may not list",
  {
    skip: isWin || process.getuid?.() === 0
  },
  () => {
    const root = makeTempRoot();
    const input = join(root, "locked");
    mkdirSync(input);
    writeFileSync(join(input, "a.js"), "const a = 1;\n");
    chmodSync(input, 0o000);
    try {
      const locked = runAstgen([
        "-i",
        input,
        "-o",
        join(root, "out"),
        "-t",
        "js"
      ]);
      assert.notEqual(locked.status, 0);
      assert.match(locked.stderr, /cannot read the input directory/);
    } finally {
      chmodSync(input, 0o755);
    }
  }
);

// A tsconfig without `include` lists every file under its directory, and the TypeScript reader
// follows links while doing so. Neither a linked directory nor a linked file that leads out of
// the input may come back as output.
const makeTsconfigRepo = () => {
  const root = makeTempRoot();
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(root, "outside"));
  writeFileSync(
    join(root, "outside", "secret.ts"),
    "export const secret: string = 'outside';\n"
  );
  writeFileSync(join(root, "outside", "x.ts"), "export const x: number = 1;\n");
  writeFileSync(join(repo, "src", "app.ts"), "export const app: number = 2;\n");
  writeFileSync(
    join(repo, "tsconfig.json"),
    '{"compilerOptions":{"strict":true}}\n'
  );
  symlinkSync("../outside", join(repo, "shared"));
  symlinkSync("../../outside/x.ts", join(repo, "src", "helper.ts"));
  // An in-tree alias adds nothing: its files are listed once, under their plain names.
  symlinkSync("src", join(repo, "alias"));
  return { root, repo };
};

const engines = [["ts6", {}]];
{
  const found = findNativeBinary({ astgenDir: repoRoot });
  if (found.path) {
    engines.push(["native", { ASTGEN_NATIVE_BIN: found.path }]);
  }
}

for (const [engine, extraEnv] of engines) {
  for (const typed of [true, false]) {
    test(
      `a tsconfig does not bring linked files from outside the input into the output (${engine}, ${typed ? "typed" : "untyped"})`,
      { skip: isWin },
      () => {
        const { root, repo } = makeTsconfigRepo();
        const out = join(root, "out");
        const result = runAstgen(
          [
            "-i",
            repo,
            "-o",
            out,
            "-t",
            "ts",
            ...(typed ? [] : ["--no-tsTypes"])
          ],
          { ASTGEN_TYPES: engine, ...extraEnv }
        );
        assert.equal(result.status, 0, result.stderr);
        const written = filesUnder(out)
          .map((file) => relative(out, file))
          .filter((file) => !file.includes("manifest"));
        assert.ok(
          written.some((file) => file.startsWith(join("src", "app.ts"))),
          written.join(", ")
        );
        assert.deepEqual(
          written.filter(
            (file) =>
              file.includes("secret") ||
              file.includes("helper") ||
              file.startsWith("shared") ||
              file.startsWith("alias")
          ),
          [],
          written.join(", ")
        );
      }
    );
  }
}
