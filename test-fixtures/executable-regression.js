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
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import { TYPESCRIPT_LIB } from "../lib/executable.js";
import {
  createComparisons,
  fakeParsa,
  requirements
} from "./executable-comparisons.js";

const root = process.cwd();
const windows = process.platform === "win32";
const exe = windows ? ".exe" : "";
const { need, skipped } = requirements("executable-regression");

const bun = process.env.BUN_COMPILER || "bun";
const bunVersion = spawnSync(bun, ["--version"], { encoding: "utf-8" });
const [major, minor] = (bunVersion.stdout || "").split(".").map(Number);
if (
  !need("bun", major > 1 || (major === 1 && minor >= 5), "Bun 1.5.0 or newer")
) {
  console.log(`executable-regression: skipped, ${skipped[0]} not found`);
  process.exit(0);
}

const plugins = [
  join("bin", "php-parse"),
  join("rubyastgen", "bundle", "ruby")
].every((path) => existsSync(join(root, "plugins", path)));

const temp = realpathSync(mkdtempSync(join(tmpdir(), "executable-")));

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
  if (!plugins) {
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

function checkNativeLookup({ compiled, plantParsa, project, toolEnv }, moved) {
  if (windows) {
    return;
  }
  const source = project("native", "typescript-parsing");
  const record = plantParsa(source);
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
    assert.ok(
      existsSync(record),
      "the parsa beside the executable did not run"
    );
  } finally {
    rmSync(beside);
  }
  console.log("  parsa is looked up beside the executable only");
}

try {
  const moved = build();
  const executable = (tool) => join(moved, `${tool}${exe}`);
  assert.ok(statSync(executable("parsetools")).size > 0);
  const checks = createComparisons({
    temp,
    command: (tool) => [executable(tool)],
    need
  });
  checks.checkNames();
  checks.checkAstgen();
  checkNativeLookup(checks, moved);
  checks.checkRuntimes();
  checks.checkNothingPlantedRan();
  console.log(
    `executable-regression: ok${skipped.length ? `, skipped: ${skipped.join(", ")}` : ""}`
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
