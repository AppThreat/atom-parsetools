// The native type map sidecar: ASTGEN_TYPES=native runs parsa once for the project
// and merges the .typemap files it wrote into the output directory. Babel still parses.
//
// Everything here is a function of its arguments so it can be tested without running astgen.

import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve as resolvePath } from "node:path";

import { resolveCommandPath } from "@appthreat/atom-common";

import { IS_EXECUTABLE } from "../executable.js";
import { nativePackageName } from "./native-package.mjs";

export { nativePackageName };

export const NATIVE_BINARY_NAME =
  process.platform === "win32" ? "parsa.exe" : "parsa";

/** File name of the side-record. Must end in .jsonl: chen reads every *.json under the output as an AST. */
export const MANIFEST_FILENAME = "astgen_manifest.jsonl";

/**
 * The engine ASTGEN_TYPES asks for, and who asked. Unset or empty requests `native`: that is the
 * default since 4.7.0. `native` and `ts6` name an engine set through the environment; an unknown
 * value is reported once and treated as ts6.
 */
export function requestedEngine(env = process.env, warn = () => {}) {
  const raw = (env.ASTGEN_TYPES ?? "").trim().toLowerCase();
  if (raw === "") return { engine: "native", requestedBy: "default" };
  if (raw === "native") return { engine: "native", requestedBy: "env" };
  if (raw === "ts6") return { engine: "ts6", requestedBy: "env" };
  warn(
    `ASTGEN_TYPES=${env.ASTGEN_TYPES} is not one of native, ts6; using ts6.`,
  );
  return { engine: "ts6", requestedBy: "env" };
}

const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

const requireHere = createRequire(import.meta.url);

/** The binary inside the installed platform package, or undefined when npm did not install one. */
export function packagedNativeBinary({
  platform = process.platform,
  arch = process.arch,
  resolve = requireHere.resolve,
} = {}) {
  try {
    const pkgJson = resolve(
      `${nativePackageName(platform, arch)}/package.json`,
    );
    const bin = join(
      dirname(pkgJson),
      "bin",
      platform === "win32" ? "parsa.exe" : "parsa",
    );
    return isFile(bin) ? bin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where the binary is: ASTGEN_NATIVE_BIN, else next to astgen.js (in a Bun executable, beside
 * the executable), else the platform package npm installed with this one
 * (@appthreat/parsa-<platform>-<arch>, not looked up by an executable), else on PATH.
 * Returns { path } or { error } (an explicit ASTGEN_NATIVE_BIN that is not a file is an error, not a
 * reason to look elsewhere: the user named a binary). The PATH lookup and ASTGEN_NATIVE_BIN go
 * through resolveCommandPath with excludeRoot, the project under analysis, excluded: only absolute
 * PATH entries outside it are searched, and a binary inside it is never used.
 */
export function findNativeBinary({
  env = process.env,
  astgenDir,
  name = NATIVE_BINARY_NAME,
  executable = IS_EXECUTABLE,
  // Inside an executable, module resolution starts from the working directory, which is the
  // project under analysis, so no platform package is looked up there.
  packaged = executable ? () => undefined : packagedNativeBinary,
  excludeRoot,
} = {}) {
  const lookup = (command) =>
    resolveCommandPath(command, { excludeRoot, pathEnv: env.PATH ?? "" });
  if (env.ASTGEN_NATIVE_BIN) {
    if (!isFile(env.ASTGEN_NATIVE_BIN)) {
      return {
        error: `ASTGEN_NATIVE_BIN=${env.ASTGEN_NATIVE_BIN} is not a file`,
      };
    }
    const explicit = lookup(resolvePath(env.ASTGEN_NATIVE_BIN));
    return explicit
      ? { path: explicit }
      : {
          error: `ASTGEN_NATIVE_BIN=${env.ASTGEN_NATIVE_BIN} is inside the project under analysis`,
        };
  }
  if (astgenDir) {
    const beside = join(astgenDir, name);
    if (isFile(beside)) return { path: beside };
  }
  const fromPackage = packaged();
  if (fromPackage) return { path: fromPackage };
  const onPath = lookup(name);
  if (onPath) return { path: onPath };
  const places = executable
    ? "beside the executable"
    : `next to astgen.js, ${nativePackageName()}`;
  return {
    error: `${name} was not found (ASTGEN_NATIVE_BIN, ${places}, the PATH directories outside the project under analysis)`,
  };
}

const positiveInt = (v) => {
  const n = Number.parseInt(v ?? "", 10);
  return n > 0 ? n : undefined;
};

/**
 * The limits the binary runs under. Its own budgets bound each file (work, wall time) and the run's
 * heap (`--memory-mb`, default 6144, or ASTGEN_NATIVE_MEMORY_MB); GOMEMLIMIT, unless the caller set
 * one, makes the Go collector work to stay under the same figure. The shared kill timeout
 * (ATOM_TIMEOUT, then ASTGEN_TIMEOUT) also stops the binary, so that it cannot outlive astgen's
 * own limit.
 */
export function nativeLimits(env = process.env) {
  const memoryMb = positiveInt(env.ASTGEN_NATIVE_MEMORY_MB);
  const timeoutMs =
    positiveInt(env.ATOM_TIMEOUT) ?? positiveInt(env.ASTGEN_TIMEOUT);
  const childEnv = { ...env };
  if (!childEnv.GOMEMLIMIT) childEnv.GOMEMLIMIT = `${memoryMb ?? 6144}MiB`;
  return {
    args: memoryMb ? ["--memory-mb", String(memoryMb)] : [],
    env: childEnv,
    timeoutMs,
  };
}

function listTypemaps(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".typemap") || e.name.endsWith(".typespans"))
        out.push(relative(root, p));
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

/**
 * Run the binary once for the project. It writes into a private directory inside the output; on success
 * its .typemap files are moved to their place in the output, on any failure nothing is left behind.
 *
 * @returns {Promise<{ok: true, files: string[], report: object} | {ok: false, reason: string}>}
 */
export async function runNativeTypes({
  bin,
  src,
  output,
  type,
  env = process.env,
  onFile = () => {},
  spawnImpl = spawn,
}) {
  mkdirSync(output, { recursive: true });
  const work = mkdtempSync(join(output, ".typemap-native-"));
  const reportPath = join(work, "report.json");
  const staging = join(work, "out");
  mkdirSync(staging);
  try {
    const limits = nativeLimits(env);
    const args = [
      "js",
      "--types-only",
      "-i",
      src,
      "-o",
      staging,
      "--report",
      reportPath,
      ...limits.args,
    ];
    if (type) args.push("-t", type);
    const result = await new Promise((resolve) => {
      let child;
      try {
        child = spawnImpl(bin, args, {
          env: limits.env,
          stdio: ["ignore", "inherit", "inherit"],
        });
      } catch (err) {
        resolve({ error: `cannot start ${bin}: ${err.message}` });
        return;
      }
      let timer;
      if (limits.timeoutMs) {
        timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve({
            error: `${bin} did not finish within ${limits.timeoutMs} ms`,
          });
        }, limits.timeoutMs);
        timer.unref?.();
      }
      child.once("error", (err) => {
        clearTimeout(timer);
        resolve({ error: `cannot run ${bin}: ${err.message}` });
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    if (result.error) return { ok: false, reason: result.error };
    if (result.code !== 0) {
      return {
        ok: false,
        reason: `${bin} ended with ${result.signal ? `signal ${result.signal}` : `status ${result.code}`}`,
      };
    }
    let report = {};
    try {
      report = JSON.parse(readFileSync(reportPath, "utf8"));
    } catch {
      // a run without a report is still a run; the diagnostics are just missing
    }
    const files = listTypemaps(staging);
    const moved = [];
    try {
      for (const rel of files) {
        const dest = join(output, rel);
        mkdirSync(dirname(dest), { recursive: true });
        renameSync(join(staging, rel), dest);
        moved.push(dest);
      }
    } catch (err) {
      // a type map that cannot be put in place (a locked file on Windows) fails the native phase as a
      // whole: what was moved is taken back, and the caller types with TypeScript 6 instead
      for (const dest of moved) rmSync(dest, { force: true });
      return {
        ok: false,
        reason: `cannot move the type maps into ${output}: ${err.message}`,
      };
    }
    files.forEach((rel, i) => onFile(rel, moved[i]));
    return { ok: true, files, report };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Append one record to astgen_manifest.jsonl (never a .json name). */
export function writeManifestRecord(output, record) {
  const file = join(output, MANIFEST_FILENAME);
  if (!file.endsWith(".jsonl"))
    throw new Error("the manifest must be a .jsonl file");
  mkdirSync(output, { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`);
  return file;
}

/** The manifest record for a type phase. */
export function typesRecord({
  engine,
  requested,
  requestedBy,
  fallbackReason,
  bin,
  report,
  files,
  version,
}) {
  const r = {
    kind: "types",
    engine,
    requested,
    requestedBy,
    astgen_version: version,
  };
  if (fallbackReason) r.fallback_reason = fallbackReason;
  if (engine === "native") {
    r.binary = bin;
    // counts, as before; the span files are not type maps and are counted apart
    if (Array.isArray(files)) {
      r.typemap_files = files.filter((f) => f.endsWith(".typemap")).length;
      r.typespans_files = files.filter((f) => f.endsWith(".typespans")).length;
    } else {
      r.typemap_files = files;
    }
    r.typescript = report?.typescript;
    r.workers = report?.workers;
    r.config = report?.config;
    // a run with nested projects types each with a program of its own: label, config, typed, checkers
    if (Array.isArray(report?.projects)) r.projects = report.projects;
    r.types_given_up = report?.gaveUpTypes ?? 0;
    r.program_rebuilds = report?.programRebuilds ?? 0;
    r.diagnostics = report?.diagnostics ?? [];
    r.warnings = report?.warnings ?? [];
  }
  return r;
}

export { mkdtempSync, writeFileSync };
