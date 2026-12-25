#!/usr/bin/env node

import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, delimiter, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { resolveCommandPath } from "@appthreat/atom-common";
import { exitWithSupervisor } from "./supervise.js";
import { IS_EXECUTABLE, onDiskDir } from "./lib/executable.js";
import { rubyPathArguments } from "./lib/rubyArguments.js";

// Windows searches the working directory of the process for a bare command name before PATH,
// and here the working directory is the project being analysed. The variable makes the system
// skip that directory for every child this run starts. Nothing has been spawned at this point.
if (
  process.platform === "win32" &&
  !process.env.NoDefaultCurrentDirectoryInExePath
) {
  process.env.NoDefaultCurrentDirectoryInExePath = "1";
}

let url = import.meta.url;
if (!url.startsWith("file://")) {
  url = new URL(`file://${import.meta.url}`).toString();
}
const dirName = onDiskDir(url);
export const PLUGINS_HOME = join(dirName, "plugins");
// An executable ships its plugins beside itself and looks nowhere else: two directories up from
// it is not a node_modules it was installed with.
export const PARENT_NODE_PLUGINS_HOME = IS_EXECUTABLE
  ? PLUGINS_HOME
  : join(
      dirName,
      "..",
      "..",
      "node_modules",
      "@appthreat",
      "atom-parsetools",
      "plugins",
    );
// Ruby versions needed
const RUBY_VERSIONS_NEEDED = ["3.4.x", "4.0.x", "4.1.x"];

/**
 * The vendored bundle is a plain gem repository of pure-Ruby gems, exposed to the child through
 * GEM_PATH rather than through the standalone loader bundler generates. That loader resolves its
 * paths with Gem.ruby_api_version, which pinned the whole package to the one Ruby ABI it was built
 * with; GEM_PATH does not care, so a single build serves every supported Ruby. prism and racc are
 * deliberately not vendored: they carry C extensions and every supported Ruby comes with both (prism
 * as a default gem up to 4.0 and a bundled gem from 4.1, racc as a bundled gem), so the runtime's own
 * copies are used, and the grammar level follows the runtime's prism.
 *
 * @returns {string | undefined} path of the bundle/ruby directory
 */
function bundleHome() {
  for (const home of [PLUGINS_HOME, PARENT_NODE_PLUGINS_HOME]) {
    const bundle = join(home, "rubyastgen", "bundle", "ruby");
    if (existsSync(bundle)) {
      return bundle;
    }
  }
  return undefined;
}

function subDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

/**
 * Gem repositories to add to GEM_PATH: one per ABI directory in the bundle, whatever it is called.
 *
 * @param {string | undefined} bundle path of the bundle/ruby directory
 * @returns {string[]}
 */
export function gemPaths(bundle) {
  return bundle ? subDirs(bundle) : [];
}

/**
 * ruby_ast_gen itself is installed as a git gem, which RubyGems cannot activate from GEM_PATH, so
 * its lib directory goes on the load path directly. `RUBY_ASTGEN_BIN` points the run at a working
 * copy instead, and then that checkout's lib is used.
 *
 * @param {string | undefined} bundle path of the bundle/ruby directory
 * @returns {{ script: string | undefined, loadPaths: string[] }}
 */
export function generatorScript(bundle) {
  if (process.env.RUBY_ASTGEN_BIN) {
    const script = process.env.RUBY_ASTGEN_BIN;
    return { script, loadPaths: [join(dirname(script), "..", "lib")] };
  }
  for (const abiDir of gemPaths(bundle)) {
    for (const gemDir of subDirs(join(abiDir, "bundler", "gems"))) {
      const script = join(gemDir, "exe", "ruby_ast_gen");
      if (existsSync(script)) {
        return { script, loadPaths: [join(gemDir, "lib")] };
      }
    }
  }
  return { script: undefined, loadPaths: [] };
}

/**
 * The environment without what `bundle exec` adds to load the caller's bundle: the
 * `-r.../bundler/setup` in RUBYOPT, and BUNDLER_SETUP, which RubyGems requires by itself. With
 * either, the child can load only the gems of the caller's Gemfile, so the vendored parser is not
 * found and nothing is parsed.
 *
 * @param {Object} env environment of the run
 * @returns {Object} a copy of env
 */
export function withoutBundlerSetup(env) {
  const { BUNDLER_SETUP, ...rest } = env;
  if (rest.RUBYOPT) {
    rest.RUBYOPT = rest.RUBYOPT.split(/\s+/)
      .filter(
        (option) => !/^-r(.*[/\\])?bundler[/\\]setup(\.rb)?$/.test(option),
      )
      .join(" ");
  }
  return rest;
}

// `timeout` must be a number: spawnSync throws ERR_INVALID_ARG_TYPE on the raw string an
// environment variable gives us. Unset or unparseable means no timeout.
function spawnTimeout() {
  const timeout = Number.parseInt(
    process.env.ATOM_TIMEOUT || process.env.ASTGEN_TIMEOUT,
    10,
  );
  return Number.isNaN(timeout) ? undefined : timeout;
}

/** Printed when the lookup finds no Ruby to run. */
export const RUBY_NOT_FOUND =
  "Ruby was not found in the PATH directories outside the scanned project.";

/**
 * The directory whose programs a run must not start: the -i/--input of the generator, or the
 * directory of a single-file input, else ATOM_CWD when chen sets it.
 *
 * @param {string[]} argvs arguments forwarded to ruby_ast_gen
 * @returns {string | undefined}
 */
export function rubyExcludeRoot(argvs) {
  let input;
  for (let i = 0; i < argvs.length; i++) {
    const arg = argvs[i];
    if ((arg === "-i" || arg === "--input") && i + 1 < argvs.length) {
      input = argvs[i + 1];
    } else if (arg.startsWith("--input=")) {
      input = arg.slice("--input=".length);
    }
  }
  if (input) {
    const cwd = process.env.ATOM_CWD || process.cwd();
    const inputPath = resolve(cwd, input);
    try {
      return statSync(inputPath).isFile() ? dirname(inputPath) : inputPath;
    } catch {
      return inputPath;
    }
  }
  return process.env.ATOM_CWD || undefined;
}

/**
 * Whether the Ruby at `rubyPath` is one of RUBY_VERSIONS_NEEDED.
 *
 * @param {string} rubyPath absolute path of the interpreter
 * @param {Object} env environment of the run
 * @returns {boolean}
 */
function isSupportedRuby(rubyPath, env) {
  const result = spawnSync(rubyPath, ["--version"], {
    encoding: "utf-8",
    env,
  });
  if (result.status !== 0 || result.error || !result.stdout) {
    return false;
  }
  const versionStr = result.stdout.trim().replaceAll("\r", "");
  return RUBY_VERSIONS_NEEDED.some((needed) =>
    versionStr.startsWith(`ruby ${needed.replaceAll(".x", ".")}`),
  );
}

function main(argvs) {
  const cwd = process.env.ATOM_CWD || process.cwd();
  const bundle = bundleHome();
  const { script, loadPaths } = generatorScript(bundle);
  if (!script || !existsSync(script)) {
    console.warn(
      `ruby_ast_gen was not found under ${PLUGINS_HOME}. Reinstall @appthreat/atom-parsetools, or set RUBY_ASTGEN_BIN to the exe/ruby_ast_gen of a ruby_ast_gen checkout.`,
    );
    return false;
  }
  // ruby -I<ruby_ast_gen lib> <generator> <caller's arguments>
  const rubyArgs = [];
  for (const loadPath of loadPaths) {
    rubyArgs.push("-I", loadPath);
  }
  rubyArgs.push(script, ...rubyPathArguments(argvs));
  const env = withoutBundlerSetup(process.env);
  // Appending keeps the caller's repositories reachable, so a newer prism installed on the machine
  // still wins and raises the grammar level.
  const gemPath = gemPaths(bundle);
  if (process.env.GEM_PATH) {
    gemPath.push(process.env.GEM_PATH);
  }
  if (gemPath.length) {
    // GEM_PATH replaces the directories Ruby searches, except the one it installs gems into. Where
    // that is not its own directory, as with a GEM_HOME, racc and prism are not found. The trailing
    // separator makes Ruby search its default directories as well.
    env.GEM_PATH = `${gemPath.join(delimiter)}${delimiter}`;
  }
  let rubyCmd = process.env.RUBY_CMD || "ruby";
  if (
    process.env.ATOM_RUBY_HOME &&
    existsSync(join(process.env.ATOM_RUBY_HOME, "bin"))
  ) {
    const rubyBinDir = join(process.env.ATOM_RUBY_HOME, "bin");
    if (rubyCmd === "ruby") {
      rubyCmd = join(rubyBinDir, "ruby");
    }
    if (!env.PATH.includes(rubyBinDir)) {
      env.PATH = `${rubyBinDir}${delimiter}${env.PATH}`;
    }
  }
  // The command is resolved to an absolute path through the absolute PATH directories (the
  // ATOM_RUBY_HOME bin directory first), with the scanned input excluded: a bare name handed to
  // spawn would make the operating system search the working directory or an empty PATH entry.
  // Nothing is spawned when the lookup finds no Ruby.
  const resolvedRuby = resolveCommandPath(rubyCmd, {
    excludeRoot: rubyExcludeRoot(argvs),
    pathEnv: env.PATH,
  });
  if (!resolvedRuby) {
    console.warn(
      `${RUBY_NOT_FOUND} Set the environment variable "ATOM_RUBY_HOME" to the install directory. Supported versions: ${RUBY_VERSIONS_NEEDED}`,
    );
    return false;
  }
  if (!isSupportedRuby(resolvedRuby, env)) {
    console.warn(
      `Ruby is not installed! Set the environment variable "ATOM_RUBY_HOME" to the install directory. Supported versions: ${RUBY_VERSIONS_NEEDED}`,
    );
    return false;
  }
  rubyCmd = resolvedRuby;
  spawnSync(rubyCmd, rubyArgs, {
    encoding: "utf-8",
    cwd,
    stdio: "inherit",
    stderr: "inherit",
    env,
    timeout: spawnTimeout(),
  });
}
exitWithSupervisor();
if (main(process.argv.slice(2)) === false) {
  process.exitCode = 1;
}
