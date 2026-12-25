#!/usr/bin/env node

import { join, dirname, relative, resolve, basename, isAbsolute } from "path";
import { fileURLToPath } from "url";
import { parse } from "@babel/parser";
import { parse as parseHermes } from "hermes-parser";
// TypeScript 7.0 (the native Go port) ships without a programmatic compiler
// API, which astgen relies on heavily (createProgram, getTypeChecker,
// forEachChild, SyntaxKind, TypeFormatFlags, ...). The officially supported
// bridge until the API returns in TS 7.1 is the @typescript/typescript6
// package, which is the same TS 6 engine and therefore keeps AST shapes and
// type-inference accuracy identical.
import tsc from "@typescript/typescript6";
import { tmpdir, cpus, availableParallelism, totalmem } from "os";
import { spawnSync } from "child_process";
import { getHeapStatistics } from "v8";
import { Worker, isMainThread, parentPort, workerData } from "worker_threads";
import {
  readFileSync,
  mkdirSync,
  writeFileSync,
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  rmSync,
  realpathSync,
  statSync
} from "fs";
import { getAllFiles, isPathInside } from "@appthreat/atom-common";
import { exitWithSupervisor } from "./supervise.js";
import {
  adaptTypeScriptSystem,
  IS_EXECUTABLE,
  isEntryModule,
  LARGE_FILE_FLAG,
  onDiskDir
} from "./lib/executable.js";
import { writeJsonStream } from "./lib/streamJson.js";
import {
  findNativeBinary,
  requestedEngine,
  runNativeTypes,
  typesRecord,
  writeManifestRecord
} from "./lib/typemap/native.mjs";
import { parseSvelteFile, parseSvelteScriptBuffer } from "./svelteAst.js";
import { parseAstroFile, parseAstroFrontmatterOnly } from "./astroAst.js";
import { parseHtmlFile } from "./htmlAst.js";
import { lowerEmberFile } from "./emberAst.js";

if (IS_EXECUTABLE) {
  adaptTypeScriptSystem(tsc.sys);
}

// Windows searches the working directory of the process for a bare command name before PATH,
// and here the working directory is the project being analysed. The variable makes the system
// skip that directory for every child this run starts. Nothing has been spawned at this point.
if (
  process.platform === "win32" &&
  !process.env.NoDefaultCurrentDirectoryInExePath
) {
  process.env.NoDefaultCurrentDirectoryInExePath = "1";
}

// Printed by `astgen --version`. Downstream frontends (e.g. chen's jssrc2cpg)
// fold this into their parse-cache fingerprint, so it MUST be bumped whenever
// the emitted AST/type shape changes — otherwise stale cached parses from an
// older astgen are silently reused. Bumped to 4.3.0 for Vue directive
// expression values: `v-html="x"` / `:prop="x"` / `@event="x"` attribute
// values in `.vue` templates now emit JSX expression containers (real
// expression ASTs) instead of string literals. 4.4.1: `.vue` templates with
// event modifiers, directive arguments or dashed bound names (`@submit.prevent`,
// `:aria-label`) parse in place instead of falling back to the script alone.
// 4.5.0: Ember templates (`.hbs`, `.gjs`, `.gts`) are rewritten into TSX and
// parsed; the AST JSON carries the rewritten text as `source`. 4.5.1: files
// with source phase or deferred imports (`import source`, `import defer`) are
// parsed instead of dropped, and type maps include `node_modules/@types`
// packages again when the project does not set `types`. 4.5.2: a project
// whose types recursed through conditional types (Prisma 4's client) ran
// astgen out of memory, leaving no ASTs at all; the empty parse must not be
// reused. 4.6.0: names are relative to the source directory with `-i .`, and
// top-level __tests__/__mocks__ are skipped. 4.7.0: native type maps are the
// default (ASTGEN_TYPES=ts6 chooses TypeScript 6), so every consumer that did
// not set ASTGEN_TYPES gets TypeScript 7's type strings, and every run with
// types on records its type phase in astgen_manifest.jsonl. 4.7.1: a
// project's own compiler options win over astgen's defaults, and a nested
// project with its own tsconfig.json is typed by a program of its own, so
// type maps change for most TypeScript projects. 4.7.2: native type maps come
// from TypeScript 7.1 RC, which also types files that use `readonly.X` or
// `keyof.X` namespace references; a project without its own `lib` gets
// lib.esnext instead of lib.es2022 (ES2026 and proposal APIs such as
// Map.prototype.getOrInsert and Promise.allKeyed are typed); and declaration
// files with import attributes on ambient modules are parsed.
const ASTGEN_VERSION = "4.9.0";

const HELP_TEXT = `Options:
  -i, --src      Source directory                                 [default: "."]
  -o, --output   Output directory for generated AST JSON files
                                                            [default: "ast_out"]
  -t, --type     Project type. Default auto-detect
  -r, --recurse  Recurse mode suitable for mono-repos  [boolean] [default: true]
      --tsTypes  Generate type mappings using the TypeScript Compiler API
                                                       [boolean] [default: true]
      --version  Show version number                                   [boolean]
  -h, --help     Show help                                             [boolean]`;

const CLI_OPTIONS = {
  src: { alias: "i", default: ".", type: "string" },
  output: { alias: "o", default: "ast_out", type: "string" },
  type: { alias: "t", type: "string" },
  recurse: { alias: "r", default: true, type: "boolean" },
  tsTypes: { default: true, type: "boolean" }
};

const CLI_ALIASES = Object.fromEntries(
  Object.entries(CLI_OPTIONS)
    .filter(([, option]) => option.alias)
    .map(([name, option]) => [option.alias, name])
);

const normalizeOptionName = (name) =>
  name.replace(/-([a-z])/g, (_, character) => character.toUpperCase());

const isOptionToken = (value) => value?.startsWith("-") && value !== "-";

const parseBooleanValue = (name, value) => {
  if (value === undefined) {
    return true;
  }
  if (typeof value === "boolean") {
    return value;
  }
  const normalized = String(value).toLowerCase();
  if (["true", "1", "yes", "y"].includes(normalized)) {
    return true;
  }
  if (["false", "0", "no", "n"].includes(normalized)) {
    return false;
  }
  throw new Error(`Invalid boolean value for --${name}: ${value}`);
};

const setParsedOption = (args, name, value) => {
  const normalizedName = normalizeOptionName(name);
  const option = CLI_OPTIONS[normalizedName];
  if (!option) {
    args[normalizedName] = value ?? true;
    return;
  }
  args[normalizedName] =
    option.type === "boolean"
      ? parseBooleanValue(normalizedName, value)
      : value;
};

const parseLongOption = (args, rawArgs, index) => {
  const token = rawArgs[index];
  const noPrefix = token.startsWith("--no-");
  const optionToken = token.slice(noPrefix ? 5 : 2);
  const equalsIndex = optionToken.indexOf("=");
  const rawName =
    equalsIndex === -1 ? optionToken : optionToken.slice(0, equalsIndex);
  const name = normalizeOptionName(rawName);
  const inlineValue =
    equalsIndex === -1 ? undefined : optionToken.slice(equalsIndex + 1);
  const option = CLI_OPTIONS[name];

  if (noPrefix) {
    setParsedOption(args, name, false);
    return index;
  }
  if (!option) {
    if (inlineValue !== undefined) {
      setParsedOption(args, name, inlineValue);
    } else if (
      rawArgs[index + 1] !== undefined &&
      !isOptionToken(rawArgs[index + 1])
    ) {
      setParsedOption(args, name, rawArgs[index + 1]);
      return index + 1;
    } else {
      setParsedOption(args, name, true);
    }
    return index;
  }
  if (option?.type === "boolean") {
    if (inlineValue !== undefined) {
      setParsedOption(args, name, inlineValue);
    } else if (
      rawArgs[index + 1] !== undefined &&
      !isOptionToken(rawArgs[index + 1])
    ) {
      setParsedOption(args, name, rawArgs[index + 1]);
      return index + 1;
    } else {
      setParsedOption(args, name, true);
    }
    return index;
  }
  if (inlineValue !== undefined) {
    setParsedOption(args, name, inlineValue);
    return index;
  }
  if (rawArgs[index + 1] === undefined || isOptionToken(rawArgs[index + 1])) {
    throw new Error(`Missing value for --${rawName}`);
  }
  setParsedOption(args, name, rawArgs[index + 1]);
  return index + 1;
};

const parseShortOption = (args, rawArgs, index) => {
  const token = rawArgs[index];
  const equalsIndex = token.indexOf("=");
  const letters = token.slice(1, equalsIndex === -1 ? undefined : equalsIndex);
  const inlineValue =
    equalsIndex === -1 ? undefined : token.slice(equalsIndex + 1);

  for (let letterIndex = 0; letterIndex < letters.length; letterIndex++) {
    const letter = letters[letterIndex];
    const name = CLI_ALIASES[letter] ?? letter;
    const option = CLI_OPTIONS[name];
    const remainingLetters = letters.slice(letterIndex + 1);

    if (letter === "h") {
      args.help = true;
      continue;
    }
    if (!option) {
      if (remainingLetters) {
        setParsedOption(args, name, remainingLetters);
        return index;
      }
      if (inlineValue !== undefined) {
        setParsedOption(args, name, inlineValue);
        return index;
      }
      if (
        rawArgs[index + 1] !== undefined &&
        !isOptionToken(rawArgs[index + 1])
      ) {
        setParsedOption(args, name, rawArgs[index + 1]);
        return index + 1;
      }
      setParsedOption(args, name, true);
      continue;
    }
    if (option?.type === "boolean") {
      if (inlineValue !== undefined) {
        setParsedOption(args, name, inlineValue);
      } else if (
        !remainingLetters &&
        rawArgs[index + 1] !== undefined &&
        !isOptionToken(rawArgs[index + 1])
      ) {
        setParsedOption(args, name, rawArgs[index + 1]);
        return index + 1;
      } else {
        setParsedOption(args, name, true);
      }
      continue;
    }
    if (remainingLetters) {
      setParsedOption(args, name, remainingLetters);
      return index;
    }
    if (inlineValue !== undefined) {
      setParsedOption(args, name, inlineValue);
      return index;
    }
    if (rawArgs[index + 1] === undefined || isOptionToken(rawArgs[index + 1])) {
      throw new Error(`Missing value for -${letter}`);
    }
    setParsedOption(args, name, rawArgs[index + 1]);
    return index + 1;
  }
  return index;
};

const parseCliArgs = (argvs) => {
  const rawArgs = argvs.slice(2);
  const args = Object.fromEntries(
    Object.entries(CLI_OPTIONS)
      .filter(([, option]) => option.default !== undefined)
      .map(([name, option]) => [name, option.default])
  );
  args._ = [];

  for (let index = 0; index < rawArgs.length; index++) {
    const token = rawArgs[index];
    if (token === "--") {
      args._.push(...rawArgs.slice(index + 1));
      break;
    }
    if (token === "--help") {
      args.help = true;
      continue;
    }
    if (token === "--version") {
      args.version = true;
      continue;
    }
    if (token.startsWith("--")) {
      index = parseLongOption(args, rawArgs, index);
      continue;
    }
    if (token.startsWith("-") && token !== "-") {
      index = parseShortOption(args, rawArgs, index);
      continue;
    }
    args._.push(token);
  }
  return args;
};

const babelSyntaxPlugins = [
  "optionalChaining",
  "classProperties",
  "classPrivateProperties",
  "classPrivateMethods",
  "decorators-legacy",
  "decoratorAutoAccessors",
  "exportDefaultFrom",
  "doExpressions",
  "numericSeparator",
  "dynamicImport",
  "importAttributes",
  "explicitResourceManagement",
  "topLevelAwait",
  "sourcePhaseImports",
  "deferredImportEvaluation"
];

const isNonJsxTypeScriptFile = (file) =>
  /(?:^|\/).*\.(?:d\.)?(?:ts|mts|cts)$/i.test(file);

const isJsLikeNonJsxFile = (file) => /(?:^|\/).*\.(?:js|cjs|mjs)$/i.test(file);

const shouldEnableJsxSyntax = (file) => !isNonJsxTypeScriptFile(file);

const makeTypescriptPlugin = (
  file,
  { disallowAmbiguousJSXLike = isNonJsxTypeScriptFile(file) } = {}
) => [
  "typescript",
  {
    dts:
      file.endsWith(".d.ts") ||
      file.endsWith(".d.mts") ||
      file.endsWith(".d.cts"),
    disallowAmbiguousJSXLike
  }
];

const getBabelPluginName = (plugin) =>
  Array.isArray(plugin) ? plugin[0] : plugin;

const mergeBabelPlugins = (...pluginGroups) => {
  const merged = [];
  const seen = new Set();
  for (const plugins of pluginGroups) {
    for (const plugin of plugins || []) {
      const pluginName = getBabelPluginName(plugin);
      if (!seen.has(pluginName)) {
        seen.add(pluginName);
        merged.push(plugin);
      }
    }
  }
  return merged;
};

const makeBabelOptions = (
  baseOptions,
  file,
  extraPlugins = [],
  {
    enableJsxSyntax = shouldEnableJsxSyntax(file),
    disallowAmbiguousJSXLike
  } = {}
) => ({
  ...baseOptions,
  plugins: mergeBabelPlugins(
    baseOptions.plugins,
    extraPlugins,
    babelSyntaxPlugins,
    enableJsxSyntax ? ["jsx"] : [],
    (baseOptions.plugins || []).some(
      (plugin) => getBabelPluginName(plugin) === "flow"
    )
      ? []
      : [makeTypescriptPlugin(file, { disallowAmbiguousJSXLike })]
  )
});

const shouldTryNonJsxTypescriptFallback = (file, projectType) =>
  projectType !== "flow" &&
  !/\.tsx$/i.test(file) &&
  !/\.jsx$/i.test(file) &&
  (isNonJsxTypeScriptFile(file) || isJsLikeNonJsxFile(file));

const babelParserOptions = {
  sourceType: "unambiguous",
  allowImportExportEverywhere: true,
  allowAwaitOutsideFunction: true,
  allowNewTargetOutsideFunction: true,
  allowReturnOutsideFunction: true,
  allowSuperOutsideMethod: true,
  allowUndeclaredExports: true,
  errorRecovery: true
};

const babelFlowParserOptions = {
  sourceType: "unambiguous",
  allowImportExportEverywhere: true,
  allowAwaitOutsideFunction: true,
  allowNewTargetOutsideFunction: true,
  allowReturnOutsideFunction: true,
  allowSuperOutsideMethod: true,
  allowUndeclaredExports: true,
  errorRecovery: true,
  plugins: [
    "optionalChaining",
    "classProperties",
    "decorators-legacy",
    "decoratorAutoAccessors",
    "exportDefaultFrom",
    "doExpressions",
    "numericSeparator",
    "dynamicImport",
    "jsx",
    ["flow", { all: true, enums: true }]
  ]
};

const babelSafeParserOptions = {
  sourceType: "module",
  allowImportExportEverywhere: true,
  allowAwaitOutsideFunction: true,
  allowReturnOutsideFunction: true,
  errorRecovery: true
};

const babelSafeFlowParserOptions = {
  sourceType: "module",
  allowImportExportEverywhere: true,
  allowAwaitOutsideFunction: true,
  allowReturnOutsideFunction: true,
  errorRecovery: true,
  plugins: [
    "optionalChaining",
    "classProperties",
    "decorators-legacy",
    "decoratorAutoAccessors",
    "exportDefaultFrom",
    "doExpressions",
    "numericSeparator",
    "dynamicImport",
    "flow"
  ]
};

// Test files (e.g. *.poku.js, *.test.ts, *.spec.js, __tests__/*) are
// test-runner artifacts that are typically the heaviest, lowest-value inputs
// for type generation (each is often a full twin of a source module wrapped in
// test scaffolding). They are excluded by default to keep the type-generation
// phase scalable. Set ASTGEN_INCLUDE_TEST_FILES=true to restore them (e.g. when
// a downstream consumer wants test files analysed).
const shouldIncludeTestFiles =
  process.env?.ASTGEN_INCLUDE_TEST_FILES === "true";

const TEST_FILE_EXT = "(?:js|jsx|cjs|mjs|ts|tsx|mts|cts)";
const TEST_FILE_PATTERN = new RegExp(
  `(?:\\.(?:poku|test|spec|e2e|integration|it)\\.${TEST_FILE_EXT}$` +
    `|(?:^|[\\\\/])__(?:tests|mocks)__[\\\\/])`,
  "i"
);

const isExcludedTestFile = (file) =>
  !shouldIncludeTestFiles && TEST_FILE_PATTERN.test(file);

// A minified file in the project's own tree (`assets/vendor/lib.min.js`) is a
// vendored library, not the project's source: one line holds the whole library,
// so every flow through it lands on that line. Skipped unless asked for; the
// node_modules bundles below are a separate, explicit opt-in.
const shouldIncludeMinifiedFiles =
  process.env?.ASTGEN_INCLUDE_MINIFIED === "true";
const MINIFIED_FILE_PATTERN = /[.-]min\.(js|cjs|mjs)$/i;

const isExcludedMinifiedFile = (file) =>
  !shouldIncludeMinifiedFiles &&
  !/node_modules[\\/]/.test(file) &&
  MINIFIED_FILE_PATTERN.test(file);

const shouldIncludeNodeModulesBundles =
  process.env?.ASTGEN_INCLUDE_NODE_MODULES_BUNDLES === "true" ||
  (process.env?.ASTGEN_IGNORE_DIRS &&
    process.env.ASTGEN_IGNORE_DIRS.length > 0 &&
    !process.env.ASTGEN_IGNORE_DIRS.toLowerCase().includes("node_modules"));

// What discovery leaves out, decided as getAllFiles in @appthreat/atom-common
// decides it, which exports neither list: directories named in
// ASTGEN_IGNORE_DIRS (else its eleven defaults), compared with the lowercased
// directory name, and any directory or file name matching
// ASTGEN_IGNORE_FILE_PATTERN (else its default, which matches declaration files
// and three.js).
const DISCOVERY_IGNORE_DIRS = process.env.ASTGEN_IGNORE_DIRS
  ? process.env.ASTGEN_IGNORE_DIRS.split(",")
  : [
      "venv",
      "docs",
      "e2e",
      "e2e-beta",
      "examples",
      "cypress",
      "jest-cache",
      "eslint-rules",
      "codemods",
      "flow-typed",
      "i18n"
    ];
const DISCOVERY_IGNORE_FILE_PATTERN = new RegExp(
  process.env.ASTGEN_IGNORE_FILE_PATTERN || "(three|\\.d)\\.(js|ts|jsx|tsx)$",
  "i"
);
const DECLARATION_FILE_PATTERN = /\.d\.[cm]?ts$/i;

const isUnderRoot = (file, root) => {
  const relativePath = relative(root, resolve(file));
  return (
    relativePath !== "" &&
    !isAbsolute(relativePath) &&
    relativePath.split(/[\\/]/)[0] !== ".."
  );
};

/**
 * The real path of `src`, or undefined when it cannot be resolved.
 */
const realPathOrUndefined = (src) => {
  try {
    return realpathSync.native(src);
  } catch {
    return undefined;
  }
};

/**
 * Whether `file` is a regular file whose real path lies under `srcRealRoot`, the real path of the
 * source root. A tsconfig can name a file under the source root that is a link to another tree
 * (`shared -> ../outside`); such a file is not the project's and stays out of the output, the same
 * rule getAllFiles applies while walking.
 */
const isRealFileUnder = (file, srcRealRoot) => {
  if (!srcRealRoot) {
    return false;
  }
  try {
    const realPath = realpathSync.native(file);
    return isPathInside(realPath, srcRealRoot) && statSync(realPath).isFile();
  } catch {
    return false;
  }
};

/**
 * Whether discovery would have left out `file`, which sits under `srcRoot`:
 * a directory on the way is a dot directory, node_modules, or a name the
 * ignore list or the ignore pattern covers, or the file's own name is a dotfile
 * or matches the ignore pattern. A declaration file is not left out for its
 * name, because the default pattern would otherwise keep a tsconfig's
 * declarations out of the program.
 */
const isLeftOutByDiscovery = (file, srcRoot) => {
  const names = relative(srcRoot, resolve(file)).split(/[\\/]/);
  const fileName = names.pop();
  const skipsDirectory = names.some(
    (name) =>
      name.startsWith(".") ||
      name.toLowerCase() === "node_modules" ||
      DISCOVERY_IGNORE_DIRS.includes(name.toLowerCase()) ||
      DISCOVERY_IGNORE_FILE_PATTERN.test(name)
  );
  if (skipsDirectory) {
    return true;
  }
  return (
    fileName.startsWith(".") ||
    (DISCOVERY_IGNORE_FILE_PATTERN.test(fileName) &&
      !DECLARATION_FILE_PATTERN.test(fileName))
  );
};

/**
 * Return paths to all (j|tsx?) files.
 * Optionally includes specific bundled files from node_modules if:
 * 1. ASTGEN_INCLUDE_NODE_MODULES_BUNDLES is "true", OR
 * 2. ASTGEN_IGNORE_DIRS is non-empty and doesn't include "node_modules"
 */
const getAllSrcJSAndTSFiles = (src) => {
  const filePattern =
    "\\.(js|jsx|cjs|mjs|ts|tsx|mts|cts|vue|svelte|astro|html|hbs|gjs|gts|xsjs|xsjslib|ejs)$";
  const bundledNodeModulesPattern =
    "node_modules[\\\\/].*[\\\\/](?:.*\\.)?(bundle|dist|index|min|app)\\.(js|cjs|mjs)$";

  // Step 1: Collect all JS/TS files EXCLUDING node_modules
  const allFilesPromise = Promise.resolve(
    getAllFiles(
      src,
      undefined,
      undefined,
      undefined,
      new RegExp(filePattern),
      true // ignore node_modules
    )
  );
  let bundledFilesPromise = Promise.resolve([]);
  if (shouldIncludeNodeModulesBundles) {
    bundledFilesPromise = Promise.resolve(
      getAllFiles(
        src,
        undefined,
        undefined,
        undefined,
        new RegExp(bundledNodeModulesPattern),
        false // DO NOT ignore node_modules
      )
    );
  }
  // Step 2: Combine both lists
  return Promise.all([allFilesPromise, bundledFilesPromise]).then(
    ([allFiles, bundledFiles]) =>
      [...new Set([...allFiles, ...bundledFiles])]
        .filter(
          (file) => !isExcludedTestFile(file) && !isExcludedMinifiedFile(file)
        )
        .sort()
  );
};

/**
 * Convert a single JS/TS file to AST
 */
const fileToJsAst = (file, projectType, tsInstance) => {
  if (file.endsWith(".vue")) {
    return toVueAst(file, tsInstance);
  }
  if (file.endsWith(".svelte")) {
    return toSvelteAst(file);
  }
  if (file.endsWith(".astro")) {
    return toAstroAst(file);
  }
  if (file.endsWith(".html")) {
    return toHtmlAst(file);
  }
  if (file.endsWith(".ejs")) {
    return toEjsAst(file);
  }
  if (/\.(hbs|gjs|gts)$/.test(file)) {
    return toEmberAst(file, projectType);
  }
  return codeToJsAst(file, readFileSync(file, "utf-8"), projectType);
};

/**
 * Convert a single Svelte file to AST. Svelte's own compiler segments the
 * single-file component; the Babel options are built here and passed in, so
 * every Svelte sub-parse shares the exact configuration used for regular
 * JS/TS files. If `svelte/compiler` rejects the whole file (a genuinely
 * broken template), the script blocks are still parsed over a
 * position-preserving masked buffer - absolute offsets, so line numbers stay
 * correct - and the failure is recorded on the emitted AST's `errors` array.
 */
const toSvelteAst = (file) => {
  const code = readFileSync(file, "utf-8");
  const options = makeBabelOptions(babelParserOptions, file);
  try {
    return parseSvelteFile(file, code, options);
  } catch (err) {
    console.error(
      `Svelte parse failed for ${file}, falling back to script-only parsing:`,
      err?.message
    );
    const { source: maskedSource } = createVirtualTypeSource(code);
    return parseSvelteScriptBuffer(
      file,
      code,
      maskedSource,
      options,
      err?.message
    );
  }
};

/**
 * Convert a single Ember template file (`.hbs`, `.gjs`, `.gts`) to AST: the file
 * is rewritten into TSX with every newline in place (see emberAst.js) and that
 * text parsed. Node offsets index the rewritten text, which the AST carries as
 * `loweredSource` for writeAstFile to emit as `source`.
 */
const toEmberAst = (file, projectType) => {
  const lowered = lowerEmberFile(file, readFileSync(file, "utf-8"));
  const ast = codeToJsAst(
    file.replace(/\.(hbs|gjs)$/, ".jsx").replace(/\.gts$/, ".tsx"),
    lowered,
    projectType
  );
  if (ast) ast.loweredSource = lowered;
  return ast;
};

/**
 * Convert a single `.html` page to AST: Alpine directives become statements and
 * JSX elements, Angular bindings JSX attributes (see htmlAst.js). A page with
 * neither stays unparsed - null here drops the file from the output.
 */
const toHtmlAst = (file) => {
  const code = readFileSync(file, "utf-8");
  return parseHtmlFile(file, code);
};

/**
 * Convert a single Astro component to AST: the frontmatter and client scripts as
 * statements, the template as JSX (see astroAst.js). Babel options are built for
 * a `.tsx` file - Astro frontmatter is TypeScript and template expressions may
 * hold JSX. If the template scan fails, the frontmatter is still parsed and the
 * failure recorded on the AST's `errors`.
 */
const toAstroAst = (file) => {
  const code = readFileSync(file, "utf-8");
  const options = makeBabelOptions(
    babelParserOptions,
    file.replace(/\.astro$/, ".tsx"),
    [],
    {
      enableJsxSyntax: true
    }
  );
  try {
    return parseAstroFile(file, code, options);
  } catch (err) {
    console.error(
      `Astro parse failed for ${file}, falling back to frontmatter-only parsing:`,
      err?.message
    );
    return parseAstroFrontmatterOnly(file, code, options, err?.message);
  }
};

// `declare module "*.css" with { type: "css" } { ... }` (import attributes on an ambient module,
// TypeScript 7.1) does not parse in Babel 8. The `with { ... }` clause is replaced with spaces,
// newlines kept, so every offset still indexes the original file and the type map lines up. The
// AST loses the attributes; the module declaration and its members are kept.
const ambientModuleAttributesRegex =
  /(\bdeclare\s+module\s+(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*')\s*)(with\s*\{[^{}]*\})/g;

const maskAmbientModuleAttributes = (code) =>
  code.replace(
    ambientModuleAttributesRegex,
    (_match, head, clause) => head + clause.replace(/[^\r\n]/g, " ")
  );

/**
 * Convert a single JS/TS code snippet to AST
 */
const codeToJsAst = (file, code, projectType) => {
  try {
    return codeToJsAstOnce(file, code, projectType);
  } catch (err) {
    if (/\.d\.[cm]?ts$|\.[cm]?tsx?$/i.test(file)) {
      const masked = maskAmbientModuleAttributes(code);
      if (masked !== code) {
        return codeToJsAstOnce(file, masked, projectType);
      }
    }
    throw err;
  }
};

const codeToJsAstOnce = (file, code, projectType) => {
  const isJs = /\.(js|jsx|cjs|mjs)$/.test(file);
  if (isJs && projectType === "flow") {
    try {
      return parseHermes(code, {
        sourceType: "unambiguous",
        babel: true,
        allowReturnOutsideFunction: true,
        flow: "all",
        sourceFilename: file,
        tokens: true
      });
    } catch (err) {
      // Ignore
    }
  }
  // If user explicitly said 'flow', we try Babel-Flow first, then Babel-Standard.
  // Otherwise, we try Babel-Standard (TS/ESNext) first, then Babel-Flow and finally hermes.
  let primaryBabelOptions = babelParserOptions;
  let secondaryBabelOptions = babelFlowParserOptions;
  if (projectType === "flow") {
    primaryBabelOptions = babelFlowParserOptions;
    secondaryBabelOptions = babelParserOptions;
  }
  const primaryOptions = makeBabelOptions(primaryBabelOptions, file);
  const secondaryOptions = makeBabelOptions(secondaryBabelOptions, file);
  const safeOptions = makeBabelOptions(babelSafeParserOptions, file);
  const nonJsxTypeScriptFallbackOptions = shouldTryNonJsxTypescriptFallback(
    file,
    projectType
  )
    ? makeBabelOptions(primaryBabelOptions, file, [], {
        enableJsxSyntax: false,
        disallowAmbiguousJSXLike: true
      })
    : undefined;
  try {
    return parse(code, primaryOptions);
  } catch (errPrimary) {
    if (nonJsxTypeScriptFallbackOptions) {
      try {
        return parse(code, nonJsxTypeScriptFallbackOptions);
      } catch {
        // Fall through to the broader parser fallback chain below.
      }
    }
    try {
      return parse(code, secondaryOptions);
    } catch (errSecondary) {
      try {
        return parse(code, safeOptions);
      } catch (errSafe) {
        try {
          return parse(code, babelSafeFlowParserOptions);
        } catch (errSafeFlow) {
          return parseHermes(code, {
            sourceType: "unambiguous",
            babel: true,
            allowReturnOutsideFunction: true,
            flow: "all",
            sourceFilename: file,
            tokens: true
          });
        }
      }
    }
  }
};

const vueScriptTagOnlyRegex = /<\/?script[^>]*>/gi;
const vueScriptBlockRegex = /<script\b[^>]*>[\s\S]*?<\/script>/gi;
const vueStyleBlockRegex = /<style\b[^>]*>[\s\S]*?<\/style>/gi;
const vueBrTagRegex = /<\/?br>/gi;
const vueCleaningRegex = /<\/*script.*>|<style[\s\S]*style>|<\/*br>/gi;
const vueTemplateRegex = /(<template.*>)([\s\S]*)(<\/template>)/gi;
const vueCommentRegex = /<!--[\s\S]*?-->/gi;
const vueBindRegex = /(:\[)([\s\S]*?)(\])/gi;
// `:prop=`, `@event=`, `.prop=`, `#slot=` - the shorthand prefix and any modifier or argument
// (`@submit.prevent=`, `@update:model-value=`, `:aria-label=`) - are no JSX attribute names. The
// prefix becomes a space and `.`/`:` in the name a dash, which keeps every offset.
const vuePropRegex = /\s([.:@#])([\w.:-]*?=)/gi;
// A directive with an argument and modifiers: `v-on:click.stop=`, `v-model.trim=`. JSX allows one
// `:` in a name (`v-on:click`), never a `.`.
const vueDirectiveModifierRegex =
  /(\sv-[\w-]+)((?::[\w-]+)?(?:[.:][\w-]+)+)(=)/gi;
// `vueOpenImgTag` closed `<img ... >` by replacing the space before `>` with
// `/`. Its `[\s\S]+?` could run away across lines: anchored at an `<img>` whose
// own `>` has no preceding space, it matched up to a later tag's ` >` and
// self-closed THAT tag (vue3-realworld's ArticleDetailMeta.vue), leaving a
// stray closing tag that only Babel's error recovery could glue together. The
// tag scanner below closes the same intended shape (`trailing whitespace
// becomes /`) for every void element, within the one tag it is looking at.
const vueScriptTagRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
// The HTML void elements. Writing one without the closing slash (`<input
// type="text">`) is legal HTML but not legal JSX, so the whole-file candidate
// rejects such a template and the parse used to fall back to candidates that
// relocate the script. Only lowercase names count: `<Input>` is a component
// and may have children.
const HTML_VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr"
]);

const VUE_COMPILER_MACRO_SHIMS = `
declare function defineProps<T = any>(): T;
declare function defineEmits<T = any>(): T;
declare function defineExpose<T = any>(value?: T): void;
declare function defineSlots<T = any>(): T;
declare function defineModel<T = any>(
  options?: { required?: boolean; default?: T }
): import("vue").Ref<T>;
declare function defineModel<T = any>(
  name: string,
  options?: { required?: boolean; default?: T }
): import("vue").Ref<T>;
declare function withDefaults<T, D>(props: T, defaults: D): T & D;

declare module "vue" {
  export type Ref<T = any> = { value: T };
  export type ComputedRef<T = any> = { readonly value: T };
  export type InjectionKey<T> = symbol & { __type?: T };
  export function ref<T>(value: T): Ref<T>;
  export function ref<T = any>(): Ref<T | undefined>;
  export function shallowRef<T>(value: T): Ref<T>;
  export function computed<T>(getter: () => T): ComputedRef<T>;
  export function inject<T>(key: any, defaultValue?: T): T;
  export function provide<T>(key: any, value: T): void;
  export function watch(...args: any[]): void;
  export function watchEffect(effect: () => void): void;
  export function onMounted(cb: () => void): void;
  export function onUnmounted(cb: () => void): void;
}
`;

// Ambient declarations for the Svelte 5 runes and the most common `svelte` /
// `svelte/store` imports, so the TypeScript checker sees real declarations
// when it type-checks a virtual `.svelte.ts` source. This is a pragmatic
// starting set rather than a mirror of svelte's own types; grow it when a
// fixture needs more.
const SVELTE_RUNE_SHIMS = `
declare function $state<T>(initial?: T): T;
declare namespace $state { function raw<T>(initial?: T): T; function snapshot<T>(v: T): T; }
declare function $derived<T>(expression: T): T;
declare namespace $derived { function by<T>(fn: () => T): T; }
declare function $effect(fn: () => void | (() => void)): void;
declare namespace $effect {
  function pre(fn: () => void | (() => void)): void;
  function tracking(): boolean;
  function root(fn: () => void | (() => void)): () => void;
  function pending(): number;
}
declare function $props<T = any>(): T;
declare namespace $props { function id(): string; }
declare function $bindable<T>(fallback?: T): T;
declare function $inspect<T extends any[]>(...values: T): { with: (fn: (...args: any[]) => void) => void };
declare function $host<T = HTMLElement>(): T;

declare module "svelte" {
  export function onMount(fn: () => void | (() => void)): void;
  export function onDestroy(fn: () => void): void;
  export function tick(): Promise<void>;
  export function untrack<T>(fn: () => T): T;
  export function getContext<T>(key: any): T;
  export function setContext<T>(key: any, value: T): T;
  export function hasContext(key: any): boolean;
  export function createEventDispatcher<T = any>(): (type: string, detail?: any) => void;
  export function mount(component: any, options: any): any;
  export function unmount(component: any): Promise<void>;
  export type Component<P = any> = (...args: any[]) => any;
  export type Snippet<P extends any[] = any[]> = (...args: P) => any;
}
declare module "svelte/store" {
  export type Readable<T> = { subscribe(run: (value: T) => void): () => void };
  export type Writable<T> = Readable<T> & { set(value: T): void; update(fn: (value: T) => T): void };
  export function writable<T>(value?: T): Writable<T>;
  export function readable<T>(value?: T): Readable<T>;
  export function derived<T>(stores: any, fn: any, initial?: T): Readable<T>;
  export function get<T>(store: Readable<T>): T;
}
`;

const maskNonNewlineChars = (value) => value.replace(/[^\r\n]/g, " ");

// Vue directive attributes - `v-html="expr"`, `:prop="expr"`, `@event="expr"`
// - carry a JavaScript expression in a quoted string. Babel parses that value
// as a StringLiteral, which severs the data flow from the script binding into
// the template: `v-html="rawContent"` has no reference to the `rawContent`
// binding, so no source-to-sink path can ever be found for the most
// security-relevant Vue shape. Replacing the value's quotes with braces turns
// it into a JSX expression container - `v-html={rawContent}` - which parses to
// a real expression AST. The swap is length-preserving (`"x"` -> `{x}`), so
// every offset in the emitted AST still maps onto the original file.
//
// Only values that parse as an expression are converted, and `v-for`/`v-slot`
// directives are skipped by name before the parse is even attempted:
// `v-for="item in items"` DOES parse (`in` is a relational operator), but the
// resulting expression is meaningless for analysis and would synthesise a read
// of the loop variable `item` that the script never declares - a spurious
// reference. Those directives keep their string value.
//
// Scoped between the root `<template>` block's opening tag and the last
// `</template>` that lies OUTSIDE any `<script>` block: a script string could
// legitimately contain the literal text `</template>`, and rewriting inside
// `<script>` would change script semantics while still parsing - a silent
// corruption. That still narrows, not eliminates, the risk - a `</template>`
// inside a template-side attribute value could in principle swallow markup up
// to a later close - which is why the whole-file candidates remain as
// fallbacks for any file the converted candidate fails to parse.
const VUE_DIRECTIVE_ATTR_REGEX =
  /(\sv-[\w.:-]+|\s[:@.][\w.:-]*)=("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*')/g;
const VUE_TEMPLATE_OPEN_REGEX = /<template\b[^>]*>/i;
const VUE_TEMPLATE_CLOSE = "</template>";

// `v-for` and `v-slot` (incl. `v-slot:name`) values are not plain expressions.
const VUE_NON_EXPRESSION_DIRECTIVES = /^v-(for|slot)\b/i;

const DIRECTIVE_VALUE_PARSE_OPTIONS = {
  sourceType: "unambiguous",
  allowImportExportEverywhere: true,
  allowAwaitOutsideFunction: true,
  allowReturnOutsideFunction: true,
  allowSuperOutsideMethod: true,
  allowUndeclaredExports: true,
  errorRecovery: false,
  plugins: babelSyntaxPlugins
};

// Ranges of the file covered by `<script ...>...</script>` blocks, so the
// template-region search can ignore `</template>` text that only appears
// inside a script string.
const vueScriptRanges = (code) => {
  const ranges = [];
  let scriptMatch;
  vueScriptTagRegex.lastIndex = 0;
  while ((scriptMatch = vueScriptTagRegex.exec(code)) !== null) {
    ranges.push([scriptMatch.index, scriptMatch.index + scriptMatch[0].length]);
  }
  return ranges;
};

// Geometry is the invariant that makes Babel's `loc` the file's positions: a
// candidate buffer must have the same length as the file and every `\n` and
// `\r` at the same index (a Windows checkout has `\r\n`). Exported for the
// regression tests, which assert it for every candidate of every fixture.
const vueGeometryPreserved = (original, candidate) => {
  if (original.length !== candidate.length) {
    return false;
  }
  const isLineBreak = (c) => c === "\n" || c === "\r";
  for (let index = 0; index < original.length; index++) {
    const originalChar = original[index];
    const candidateChar = candidate[index];
    if (isLineBreak(originalChar) !== isLineBreak(candidateChar)) {
      return false;
    }
    if (isLineBreak(originalChar) && originalChar !== candidateChar) {
      return false;
    }
  }
  return true;
};

const isVueTagWhitespace = (c) =>
  c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";

// A JSX attribute name: an identifier that may contain `-`, optionally
// namespaced once with `:`.
const JSX_ATTRIBUTE_NAME_REGEX = /^[A-Za-z_$][\w$-]*(?::[A-Za-z_$][\w$-]*)?$/;

// Mask, inside one tag's attribute list, the attribute names that are not
// valid JSX attribute names, one character for one:
// - the slot shorthand, `#name` with or without a value and `#[expr]`, and a
//   bare `v-slot:name`: `#`, `[` and `]` become spaces and `:` (and `.`) a
//   dash, the same swap `vuePropRegex` applies to `#name=`. `v-slot` values
//   are not expressions (`VUE_NON_EXPRESSION_DIRECTIVES`), and a
//   `v-slot:name` that carries a value already parses as a JSX namespaced
//   name, so neither is rewritten.
// - any other name JSX rejects, such as the UnoCSS and Windi attributify
//   names `bg-black:90`, `md:90` or `w-1/2`, and a valueless `@submit.prevent`:
//   leading characters that cannot start a name become spaces and every other
//   character outside `[\w$-]` a dash (`bg-black-90`). A name JSX already
//   accepts is left as it is, so a file that parsed before keeps its json.
// A `#` in a quoted attribute value (`href="#top"`) is a value and is left
// alone: the walk below skips quoted values.
const maskVueAttributeNames = (out, code, from, to) => {
  let index = from;
  while (index < to) {
    const c = code[index];
    if (c === '"' || c === "'") {
      const close = code.indexOf(c, index + 1);
      index = close === -1 ? to : close + 1;
      continue;
    }
    if (isVueTagWhitespace(c)) {
      index++;
      continue;
    }
    // an attribute name token
    let nameEnd = index;
    while (
      nameEnd < to &&
      !isVueTagWhitespace(code[nameEnd]) &&
      code[nameEnd] !== "=" &&
      code[nameEnd] !== '"' &&
      code[nameEnd] !== "'"
    ) {
      nameEnd++;
    }
    const name = code.slice(index, nameEnd);
    // the value, if the name is followed by `=`
    let valueProbe = nameEnd;
    while (valueProbe < to && isVueTagWhitespace(code[valueProbe])) {
      valueProbe++;
    }
    const hasValue = code[valueProbe] === "=";
    if (name.startsWith("#")) {
      for (let k = index; k < nameEnd; k++) {
        if (code[k] === "#" || code[k] === "[" || code[k] === "]") {
          out[k] = " ";
        } else if (code[k] === ":" || code[k] === ".") {
          out[k] = "-";
        }
      }
    } else if (!hasValue && (name === "v-slot" || name.startsWith("v-slot:"))) {
      for (let k = index; k < nameEnd; k++) {
        if (code[k] === ":") {
          out[k] = "-";
        }
      }
    } else if (name && !JSX_ATTRIBUTE_NAME_REGEX.test(name)) {
      let k = index;
      for (; k < nameEnd && !/[A-Za-z_$]/.test(code[k]); k++) {
        out[k] = " ";
      }
      for (; k < nameEnd; k++) {
        if (!/[\w$-]/.test(code[k])) {
          out[k] = "-";
        }
      }
    }
    if (hasValue) {
      let valueStart = valueProbe + 1;
      while (valueStart < to && isVueTagWhitespace(code[valueStart])) {
        valueStart++;
      }
      if (code[valueStart] === '"' || code[valueStart] === "'") {
        const close = code.indexOf(code[valueStart], valueStart + 1);
        index = close === -1 ? to : close + 1;
      } else if (code[valueStart] === "{") {
        // an expression container value: skip to its matching `}` so its
        // text is never mistaken for attribute names
        let depth = 0;
        index = valueStart;
        while (index < to) {
          if (code[index] === "{") {
            depth++;
          } else if (code[index] === "}") {
            depth--;
            if (depth === 0) {
              index++;
              break;
            }
          }
          index++;
        }
      } else {
        index = valueStart;
        while (
          index < to &&
          !isVueTagWhitespace(code[index]) &&
          code[index] !== '"' &&
          code[index] !== "'"
        ) {
          index++;
        }
      }
    } else {
      index = nameEnd;
    }
  }
};

// Close, without changing the buffer's length, every HTML void element left
// unclosed in the template, and mask the attribute names JSX rejects (the
// slot shorthand among them). Both rewrites swap characters one for one, so
// every offset, line and column of the buffer still addresses the original
// file: that geometry is what makes Babel's `loc` the file's positions. A `<`
// that does not reach its `>` before the next `<` is text (an interpolation
// such as `{{ a < b }}`), not a tag, and is left alone.
//
// A small scanner instead of a `[^>]*` regex, because a `>` inside a quoted
// attribute value (`:disabled="a > b"`) does not end the tag. Script blocks
// are skipped through their ranges so the script bytes stay untouched; style
// blocks and comments are already masked to spaces by the time this runs. An
// unclosed void element is closed in place when a trailing whitespace can
// become the `/`; without one, its delimiters and name are masked and the
// attribute text stays as JSX text (see the branch below for why).
const maskVueTemplateTags = (code, skipRanges) => {
  const out = code.split("");
  const skipAhead = (index) => {
    for (const [start, end] of skipRanges) {
      if (index >= start && index < end) {
        return end;
      }
    }
    return index;
  };

  // Opening and closing tags of each void element name, outside script
  // blocks, so `<input></input>` is left alone. A closer belongs to the
  // nearest opener before it: in `<input> ... <input></input>` only the
  // second tag is explicitly closed.
  const voidTagPositions = (regex) => {
    const positions = new Map();
    let match;
    while ((match = regex.exec(code)) !== null) {
      if (
        HTML_VOID_ELEMENTS.has(match[1]) &&
        skipAhead(match.index) === match.index
      ) {
        if (!positions.has(match[1])) {
          positions.set(match[1], []);
        }
        positions.get(match[1]).push(match.index);
      }
    }
    return positions;
  };
  const voidOpeners = voidTagPositions(/<([a-z][\w-]*)(?=[\s/>])/g);
  const voidClosers = voidTagPositions(/<\/([a-z][\w-]*)/g);
  const hasExplicitCloser = (name, at) => {
    const closer = (voidClosers.get(name) || []).find((p) => p > at);
    if (closer === undefined) {
      return false;
    }
    const nextOpener = (voidOpeners.get(name) || []).find((p) => p > at);
    return nextOpener === undefined || closer < nextOpener;
  };

  let i = 0;
  while (i < code.length) {
    const skippedTo = skipAhead(i);
    if (skippedTo !== i) {
      i = skippedTo;
      continue;
    }
    if (code[i] !== "<") {
      i++;
      continue;
    }
    const next = code[i + 1];
    if (next === "!" || next === "/") {
      // a comment (masked when reached here) or a closing tag: its attribute
      // list is never rewritten, so jump past it
      const close = code.indexOf(">", i + 1);
      i = close === -1 ? code.length : close + 1;
      continue;
    }
    let nameEnd = i + 1;
    while (nameEnd < code.length && /[\w-]/.test(code[nameEnd])) {
      nameEnd++;
    }
    if (nameEnd === i + 1) {
      // `< ` or `<3`: text, not a tag
      i++;
      continue;
    }
    const name = code.slice(i + 1, nameEnd);
    // the tag's `>`, honoring quoted attribute values and the `{...}`
    // expression containers a directive value was converted into (both can
    // hold a `>` or a `<`); a nested `<` at depth zero before the `>` means
    // this `<` was text
    let tagEnd = -1;
    let quote = null;
    let braces = 0;
    for (let j = nameEnd; j < code.length; j++) {
      const c = code[j];
      if (quote !== null) {
        if (c === quote) {
          quote = null;
        }
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === "{") {
        braces++;
      } else if (c === "}" && braces > 0) {
        braces--;
      } else if (c === ">" && braces === 0) {
        tagEnd = j;
        break;
      } else if (c === "<" && braces === 0) {
        break;
      }
    }
    if (tagEnd === -1) {
      i++;
      continue;
    }
    // the attribute list ends before a self-closing `/`, which is not part
    // of the last attribute's name
    let attributesEnd = tagEnd;
    while (
      attributesEnd > nameEnd &&
      isVueTagWhitespace(code[attributesEnd - 1])
    ) {
      attributesEnd--;
    }
    if (code[attributesEnd - 1] === "/") {
      attributesEnd--;
    }
    maskVueAttributeNames(out, code, nameEnd, attributesEnd);
    if (HTML_VOID_ELEMENTS.has(name)) {
      // already self-closed (`<input/>`, `<input / >`)? The first non-space
      // character before `>` decides.
      let k = tagEnd - 1;
      while (k > nameEnd && isVueTagWhitespace(code[k])) {
        k--;
      }
      const selfClosed = code[k] === "/";
      if (!selfClosed && !hasExplicitCloser(name, i)) {
        if (k !== tagEnd - 1) {
          // whitespace before `>` becomes the `/` of a self-closing tag, the
          // one closing form where the element and every attribute keep
          // their exact offsets (`<input type="text" >` -> `<input
          // type="text"/>`), the move the removed `vueOpenImgTag` regex made
          // for `<img>`
          out[tagEnd - 1] = "/";
        } else {
          // no whitespace to spend. Deleting the tag name's last letter to
          // make room for the `/` shifts every attribute of the tag one
          // column left, which the geometry invariant forbids (verified: a
          // binding at offset 41 lands at 40). Instead the tag's delimiters
          // and name are masked to spaces and the attribute text stays as
          // JSX text, so the expression containers a directive value was
          // converted into (`:disabled={isDisabled}`) survive as real
          // expressions at their exact offsets. The element itself leaves
          // the graph, the same trade `<br>` makes today.
          for (let m = i; m < nameEnd; m++) {
            if (!isVueTagWhitespace(out[m])) {
              out[m] = " ";
            }
          }
          out[tagEnd] = " ";
        }
      }
    }
    i = tagEnd + 1;
  }
  return out.join("");
};

const vueDirectiveValueToExpression = (code) => {
  const templateOpen = code.match(VUE_TEMPLATE_OPEN_REGEX);
  if (!templateOpen) {
    return { code, changed: false };
  }
  const templateStart = templateOpen.index + templateOpen[0].length;
  const scriptRanges = vueScriptRanges(code);
  const inScript = (index) =>
    scriptRanges.some(([start, end]) => index >= start && index < end);
  let templateEnd = -1;
  let searchFrom = templateStart;
  let closeIndex;
  while (
    (closeIndex = code
      .toLowerCase()
      .indexOf(VUE_TEMPLATE_CLOSE, searchFrom)) !== -1
  ) {
    if (!inScript(closeIndex)) {
      templateEnd = closeIndex;
    }
    searchFrom = closeIndex + 1;
  }
  if (templateEnd < templateStart) {
    return { code, changed: false };
  }

  let changed = false;
  const convert = (templateSlice) =>
    templateSlice.replace(
      VUE_DIRECTIVE_ATTR_REGEX,
      (match, namePart, quoted) => {
        if (VUE_NON_EXPRESSION_DIRECTIVES.test(namePart.trim())) {
          return match;
        }
        const inner = quoted.slice(1, -1);
        // An empty value, or a `{{` opening (Vue ignores interpolations in
        // attribute values), is left alone.
        if (!inner.trim() || inner.includes("{{")) {
          return match;
        }
        try {
          parse(`(${inner})`, DIRECTIVE_VALUE_PARSE_OPTIONS);
        } catch {
          return match;
        }
        changed = true;
        return `${namePart}={${inner}}`;
      }
    );

  const converted =
    code.slice(0, templateStart) +
    convert(code.slice(templateStart, templateEnd)) +
    code.slice(templateEnd);
  return { code: converted, changed };
};

const cleanVueCodeForParsing = (code, { includeScripts = true } = {}) => {
  // script ranges of the file as it is now: every rewrite below (and the tag
  // pass after them) is length-preserving, so these offsets stay valid
  const scriptRanges = vueScriptRanges(code);
  let cleanedCode = code
    .replace(vueCommentRegex, (match) => maskNonNewlineChars(match))
    .replace(vueStyleBlockRegex, (match) => maskNonNewlineChars(match));

  if (includeScripts) {
    cleanedCode = cleanedCode.replace(vueScriptTagOnlyRegex, (match) => {
      const masked = maskNonNewlineChars(match);
      return masked.length > 0 ? `${masked.slice(1)};` : masked;
    });
  } else {
    cleanedCode = cleanedCode.replace(vueScriptBlockRegex, (match) =>
      maskNonNewlineChars(match)
    );
  }

  const tagMasked = maskVueTemplateTags(
    cleanedCode
      .replace(vueBrTagRegex, (match) => {
        const masked = maskNonNewlineChars(match);
        return masked.length > 0 ? `${masked.slice(1)};` : masked;
      })
      .replace(vueBindRegex, (match, grA, grB, grC) => {
        return maskNonNewlineChars(grA) + grB + maskNonNewlineChars(grC);
      })
      .replace(vuePropRegex, (match, grA, grB) => {
        return " " + grA.replace(/[.:@#]/g, " ") + grB.replace(/[.:]/g, "-");
      })
      .replace(vueDirectiveModifierRegex, (match, grA, grB, grC) => {
        const argument = grB.startsWith(":") ? grB.slice(0, 1) : "";
        return (
          grA +
          argument +
          grB.slice(argument.length).replace(/[.:]/g, "-") +
          grC
        );
      }),
    scriptRanges
  );

  return tagMasked.replace(vueTemplateRegex, (match, grA, grB, grC) => {
    return grA + grB.replaceAll("{{", "{ ").replaceAll("}}", " }") + grC;
  });
};

// The root template block: from after the first `<template ...>` opening tag
// outside any script block to the last `</template>` outside any script block.
// A `<template>` or `</template>` inside a script string is script content.
const vueRootTemplateRegion = (code) => {
  const scriptRanges = vueScriptRanges(code);
  const inScript = (index) =>
    scriptRanges.some(([start, end]) => index >= start && index < end);
  const openRegex = /<template\b[^>]*>/gi;
  let open = null;
  let match;
  while ((match = openRegex.exec(code)) !== null) {
    if (!inScript(match.index)) {
      open = match;
      break;
    }
  }
  if (!open) {
    return null;
  }
  const contentStart = open.index + open[0].length;
  let contentEnd = -1;
  const lowerCased = code.toLowerCase();
  let from = contentStart;
  let close;
  while ((close = lowerCased.indexOf("</template>", from)) !== -1) {
    if (!inScript(close)) {
      contentEnd = close;
    }
    from = close + 1;
  }
  if (contentEnd < contentStart) {
    return null;
  }
  return [contentStart, contentEnd];
};

// `script-in-place`: the `full` candidate with the root template block's
// content masked to spaces (newlines kept), so a component whose template
// still cannot be parsed keeps its script, at the right lines. It replaces the
// removed `combined` and `script-only` candidates, which put the script first
// and made every position wrong for the file.
const buildVueScriptInPlaceCandidate = (code, fullCandidate) => {
  const region = vueRootTemplateRegion(code);
  if (!region) {
    return null;
  }
  const out = fullCandidate.split("");
  for (let index = region[0]; index < region[1]; index++) {
    if (out[index] !== "\n" && out[index] !== "\r") {
      out[index] = " ";
    }
  }
  return out.join("");
};

const buildVueParseCandidates = (code) => {
  const fullCandidate = cleanVueCodeForParsing(code, { includeScripts: true });
  const templateOnlyCandidate = cleanVueCodeForParsing(code, {
    includeScripts: false
  });

  // Directive-expression candidate first: same masking, but `v-html="x"`
  // style values are expression containers, so template expressions keep
  // their references. The plain candidates below remain as fallbacks for the
  // (checked-per-attribute, but defensive) case of a converted file not
  // parsing as a whole.
  const directiveCandidates = (() => {
    const { code: directiveCode, changed } =
      vueDirectiveValueToExpression(code);
    if (!changed) {
      return [];
    }
    const directiveFull = cleanVueCodeForParsing(directiveCode, {
      includeScripts: true
    });
    return [{ name: "directive-full", code: directiveFull }];
  })();

  const scriptInPlaceCandidate = buildVueScriptInPlaceCandidate(
    code,
    fullCandidate
  );

  const candidates = [
    ...directiveCandidates,
    { name: "full", code: fullCandidate },
    ...(scriptInPlaceCandidate
      ? [{ name: "script-in-place", code: scriptInPlaceCandidate }]
      : []),
    { name: "template-only", code: templateOnlyCandidate }
  ];

  const seenCandidateCode = new Set();
  const kept = candidates.filter((candidate) => {
    if (!candidate.code || !candidate.code.trim()) {
      return false;
    }
    if (seenCandidateCode.has(candidate.code)) {
      return false;
    }
    seenCandidateCode.add(candidate.code);
    return true;
  });
  // no candidate may move the script or lose a line: that is the defect this
  // list exists to avoid, so it fails loudly here rather than silently
  for (const candidate of kept) {
    if (!vueGeometryPreserved(code, candidate.code)) {
      throw new Error(
        `Vue candidate "${candidate.name}" does not preserve the file's geometry`
      );
    }
  }
  return kept;
};

const parseVueAstWithFallback = (file, code) => {
  const candidates = buildVueParseCandidates(code);
  let lastError;
  for (const candidate of candidates) {
    try {
      const ast = codeToJsAst(file, candidate.code, "ts");
      // say in the json which candidate produced this AST: every candidate
      // keeps the file's geometry, but a consumer may still want to know the
      // template was masked (`script-in-place`) or dropped (`template-only`)
      ast.sfcCandidate = candidate.name;
      return ast;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error(`Unable to parse Vue file: ${file}`);
};

/**
 * Build the virtual type source for a single-file component (`.vue` or
 * `.svelte`): the file masked to spaces/newlines with only the `<script>`
 * contents left verbatim. Positions are preserved exactly, so type offsets
 * map back onto the original file. Works for both frameworks because it is
 * driven purely by the `<script>...</script>` regex.
 */
const createVirtualTypeSource = (code) => {
  const output = maskNonNewlineChars(code).split("");
  let hasScriptContent = false;
  let scriptMatch;
  vueScriptTagRegex.lastIndex = 0;
  while ((scriptMatch = vueScriptTagRegex.exec(code)) !== null) {
    const fullMatch = scriptMatch[0];
    const scriptContent = scriptMatch[1] || "";
    const contentStart = scriptMatch.index + fullMatch.indexOf(scriptContent);
    if (scriptContent.trim().length > 0) {
      hasScriptContent = true;
    }
    for (let index = 0; index < scriptContent.length; index++) {
      output[contentStart + index] = scriptContent[index];
    }
  }
  return {
    source: output.join(""),
    hasScriptContent
  };
};

const COMPONENT_MODULE_MARKER = "export{}";

/**
 * Make a virtual source a module, so that the declarations of one component do
 * not meet those of another in the global scope of a shared program. The marker
 * goes into blank text ahead of the first script, which moves no offset; a
 * source without such room gets it after its last character.
 */
const asModule = (virtual, code) => {
  vueScriptTagRegex.lastIndex = 0;
  const first = vueScriptTagRegex.exec(code);
  let limit = virtual.length;
  if (first) {
    const content = first.index + first[0].indexOf(first[1] || "");
    limit = content + virtual.slice(content).search(/[^ \r\n]|$/);
  }
  const blank = " ".repeat(COMPONENT_MODULE_MARKER.length);
  for (let from = 0; ;) {
    const at = virtual.indexOf(blank, from);
    const end = at + blank.length;
    if (at < 0 || end > limit) {
      return `${virtual}\n;${COMPONENT_MODULE_MARKER}`;
    }
    if (end === virtual.length || /[\r\n]/.test(virtual[end])) {
      return (
        virtual.slice(0, at) + COMPONENT_MODULE_MARKER + virtual.slice(end)
      );
    }
    if (virtual[end] === " ") {
      // the statement needs its semicolon on a line that goes on
      return `${virtual.slice(0, at)}${COMPONENT_MODULE_MARKER};${virtual.slice(end + 1)}`;
    }
    from = end;
  }
};

// An ambient module declaration wins over an installed package, so the shims'
// ones are only kept for a package the component cannot resolve.
const shimsWithout = (shim, installed) =>
  shim.replace(
    /^declare module "([^"/]+)[^"]*" \{[\s\S]*?^\}\n/gm,
    (block, name) => (installed.has(name) ? "" : block)
  );

/** Whether TypeScript's node_modules walk from `dir` finds the package. */
const isInstalled = (dir, name) => {
  let currentDir = dir;
  while (true) {
    const modules = join(currentDir, "node_modules");
    if (
      existsSync(join(modules, name, "package.json")) ||
      existsSync(join(modules, "@types", name, "package.json"))
    ) {
      return true;
    }
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      return false;
    }
    currentDir = parentDir;
  }
};

/**
 * The programs that type the components of a project: each script is a virtual
 * source at `<file>.ts`, held in memory, so that its imports resolve from the
 * component's directory with the project's options. A component whose
 * `<file>.ts` name is taken on disk is left out. Returns the program of every
 * other component, by file. There is one program per set of framework packages
 * the components' directories can resolve, which is one for most projects.
 */
const createComponentPrograms = (files, projectFiles, src, typeProject) => {
  const sources = new Map();
  const sets = new Map();
  for (const file of [...files].sort()) {
    const path = resolve(file);
    if ([".ts", ".tsx", ".d.ts"].some((ext) => existsSync(path + ext))) {
      continue;
    }
    let code;
    try {
      code = readFileSync(path, "utf-8");
    } catch {
      continue;
    }
    const virtual = createVirtualTypeSource(code);
    if (!virtual.hasScriptContent) {
      continue;
    }
    const virtualPath = `${path.replaceAll("\\", "/")}.ts`;
    sources.set(virtualPath, asModule(virtual.source, code));
    const installed = ["vue", "svelte"].filter((name) =>
      isInstalled(dirname(path), name)
    );
    const key = installed.join();
    if (!sets.has(key)) {
      sets.set(key, { installed: new Set(installed), components: [] });
    }
    sets.get(key).components.push({ file, virtualPath });
  }

  const programs = new Map();
  for (const { installed, components } of sets.values()) {
    const virtualFiles = new Map(sources);
    const roots = components.map(({ virtualPath }) => virtualPath);
    for (const [name, shim, extension] of [
      ["vue-shims.d.ts", VUE_COMPILER_MACRO_SHIMS, ".vue"],
      ["svelte-shims.d.ts", SVELTE_RUNE_SHIMS, ".svelte"]
    ]) {
      if (components.some(({ file }) => file.endsWith(extension))) {
        const path = `${resolve(src).replaceAll("\\", "/")}/.atom-parsetools.${name}`;
        virtualFiles.set(path, shimsWithout(shim, installed));
        roots.push(path);
      }
    }
    const program = createTsc(projectFiles, src, typeProject, {
      files: virtualFiles,
      roots
    });
    if (program) {
      for (const { file, virtualPath } of components) {
        programs.set(file, { program, virtualPath });
      }
    }
  }
  return programs;
};

/** The types of a component from its project's component program, if it has one. */
const collectComponentTypes = (file, tsInstance) => {
  try {
    tsInstance.componentPrograms ??= tsInstance.createComponentPrograms();
    const component = tsInstance.componentPrograms.get(file);
    const sourceFile = component?.program.program.getSourceFile(
      component.virtualPath
    );
    return sourceFile && component.program.collectTypes(sourceFile);
  } catch {
    return undefined;
  }
};

/**
 * Type-check the virtual source with a throwaway program: the virtual file
 * plus the framework's shim declarations, both under a temp directory.
 */
const collectTypesWithVirtualProgram = (
  file,
  virtualSource,
  shimFileName,
  shimSource
) => {
  const tempDir = mkdtempSync(join(tmpdir(), "atom-parsetools-sfc-"));
  const virtualFile = join(tempDir, `${basename(file)}.ts`);
  const shimFile = join(tempDir, shimFileName);
  try {
    writeFileSync(virtualFile, virtualSource, "utf8");
    writeFileSync(shimFile, shimSource, "utf8");
    const virtualTs = createTsc([virtualFile, shimFile], tempDir);
    const sourceFile = virtualTs?.program?.getSourceFile(virtualFile);
    if (!virtualTs || !sourceFile) {
      return new Map();
    }
    return virtualTs.collectTypes(sourceFile);
  } catch {
    return new Map();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
};

/**
 * Collect types for a single-file component. The project program is tried
 * first: a `.vue`/`.svelte` path is normally absent from it, but a tsconfig
 * that maps the extension can make it resolvable, and that mapping is more
 * accurate than the virtual source. Then the project's component program, and
 * when that cannot type the file, the position-preserving virtual source alone
 * against the framework's shims.
 *
 * `.vue` and `.svelte` differ only in which shim declarations the checker
 * needs, so both go through here rather than through near-identical copies
 * that would drift apart.
 */
const collectSfcSeenTypes = (
  file,
  code,
  tsInstance,
  shimFileName,
  shimSource
) => {
  let seenTypes;
  if (tsInstance?.program) {
    try {
      const tsSrc = tsInstance.program.getSourceFile(file);
      if (tsSrc) {
        seenTypes = tsInstance.collectTypes(tsSrc);
      }
    } catch {
      // Ignore and continue with virtual source fallback below.
    }
  }

  if ((!seenTypes || seenTypes.size === 0) && tsInstance) {
    seenTypes = collectComponentTypes(file, tsInstance);
  }

  if (!seenTypes || seenTypes.size === 0) {
    const virtualSource = createVirtualTypeSource(code);
    if (virtualSource.hasScriptContent) {
      seenTypes = collectTypesWithVirtualProgram(
        file,
        virtualSource.source,
        shimFileName,
        shimSource
      );
    }
  }

  return seenTypes;
};

const collectVueSeenTypes = (file, code, tsInstance) =>
  collectSfcSeenTypes(
    file,
    code,
    tsInstance,
    "vue-shims.d.ts",
    VUE_COMPILER_MACRO_SHIMS
  );

const collectSvelteSeenTypes = (file, code, tsInstance) =>
  collectSfcSeenTypes(
    file,
    code,
    tsInstance,
    "svelte-shims.d.ts",
    SVELTE_RUNE_SHIMS
  );

const TSC_FLAGS =
  tsc.TypeFormatFlags.NoTruncation |
  tsc.TypeFormatFlags.InTypeAlias |
  tsc.TypeFormatFlags.WriteArrayAsGenericType |
  tsc.TypeFormatFlags.GenerateNamesForShadowedTypeParams |
  tsc.TypeFormatFlags.WriteTypeArgumentsOfSignature |
  tsc.TypeFormatFlags.UseFullyQualifiedType |
  tsc.TypeFormatFlags.NoTypeReduction;

// The same flags with type aliases written by name, for a type too long to
// write out.
const TSC_FLAGS_BY_NAME = TSC_FLAGS & ~tsc.TypeFormatFlags.InTypeAlias;

// Longest type string astgen writes. NoTruncation alone sets no practical limit
// (Playwright's `expect` writes out to 1.7 million characters), and the checker
// keeps the nodes it built for each enclosing node it printed at, so one such
// type exhausts the heap after a few files. Real code stays far below this.
const MAX_TYPE_STRING_LENGTH = 4096;

// Most type nodes TypeScript may build while writing one type. Its node builder
// stops honouring the length limit in places once it is truncating: it keeps
// expanding substitution, conditional and template literal types, and a type
// that recurses through them runs on until the heap is gone. One
// `prisma.article.findMany` (Prisma 4.16) reached 17 million characters across
// 300,000 builder calls and exhausted 4 GB, taking every file's types and ASTs
// with it. The builder asks the checker's cancellation token once per node, so
// a token that cancels past this many ends such a write, which is then a type
// too long to write, as when the limit holds. A type astgen writes needs far
// fewer: across 37 projects (juice-shop, taxonomy, the Angular, React, Vue,
// Svelte and Solid realworld apps among them) none needed more than 305, and
// every type map came out byte for byte as before. ASTGEN_TYPE_TIMING reports
// the most a file's written types needed, and how many writes were cancelled.
const MAX_TYPE_BUILDER_CALLS = 16384;

/** A cancellation token that ends a type write past MAX_TYPE_BUILDER_CALLS. */
const typeWriteBudget = () => {
  const budget = {
    calls: 0,
    isCancellationRequested: () => budget.calls > MAX_TYPE_BUILDER_CALLS,
    throwIfCancellationRequested: () => {
      if (++budget.calls > MAX_TYPE_BUILDER_CALLS) {
        throw new tsc.OperationCanceledException();
      }
    }
  };
  return budget;
};

/**
 * Convert a single vue file to AST.
 * When `tsInstance` is present also collect type inference from TSC and return both AST & types.
 */
const toVueAst = (file, tsInstance) => {
  const code = readFileSync(file, "utf-8");
  return parseVueAstWithFallback(file, code);
};

const collectSeenTypesForFile = (file, ts, options) => {
  if (!options?.tsTypes || nativeTypesWritten || options.typesGivenUp) {
    return undefined;
  }

  if (file.endsWith(".vue")) {
    return collectVueSeenTypes(file, readFileSync(file, "utf-8"), ts);
  }

  if (file.endsWith(".svelte")) {
    return collectSvelteSeenTypes(file, readFileSync(file, "utf-8"), ts);
  }

  if (!ts?.program) {
    return undefined;
  }

  try {
    const tsAst = ts.program.getSourceFile(file);
    if (!tsAst) {
      return undefined;
    }
    return ts.collectTypes
      ? ts.collectTypes(tsAst)
      : (() => {
          tsc.forEachChild(tsAst, ts.addType);
          const collectedTypes = new Map(ts.seenTypes);
          ts.seenTypes.clear();
          return collectedTypes;
        })();
  } catch {
    return undefined;
  }
};

/**
 * Convert a single EJS file to AST.
 */
const toEjsAst = (file) => {
  const originalCode = readFileSync(file, "utf-8");
  let arr = originalCode.split("");
  const scriptRegex = /(<script>)([\s\S]*?)(<\/script>)/gi;
  let match;
  while ((match = scriptRegex.exec(originalCode)) !== null) {
    const openStart = match.index;
    const openLen = match[1].length;
    arr[openStart] = "<";
    arr[openStart + 1] = "%";
    for (let i = 2; i < openLen; i++) arr[openStart + i] = " ";
    const closeStart = match.index + match[0].length - match[3].length;
    const closeLen = match[3].length;
    arr[closeStart] = "%";
    arr[closeStart + 1] = ">";
    for (let i = 2; i < closeLen; i++) arr[closeStart + i] = " ";
    const content = match[2];
    const contentOffset = openStart + openLen;
    const innerRegex = /(<%[=\-_#]?)([\s\S]*?)([-_#]?%>)/g;
    let innerMatch;
    while ((innerMatch = innerRegex.exec(content)) !== null) {
      const innerAbsStart = contentOffset + innerMatch.index;
      if (innerMatch[1] === "<%" && innerMatch[3] === "-%>") {
        for (let k = 0; k < innerMatch[0].length; k++)
          arr[innerAbsStart + k] = " ";
      } else {
        for (let k = 0; k < innerMatch[1].length; k++)
          arr[innerAbsStart + k] = " ";
        const endDelimStart =
          innerAbsStart + innerMatch[0].length - innerMatch[3].length;
        for (let k = 0; k < innerMatch[3].length; k++)
          arr[endDelimStart + k] = " ";
      }
    }
  }

  const codeWithoutScriptTag = arr.join("");
  const out = new Array(codeWithoutScriptTag.length).fill(" ");
  for (let i = 0; i < codeWithoutScriptTag.length; i++) {
    const c = codeWithoutScriptTag[i];
    if (c === "\n" || c === "\r") out[i] = c;
  }

  const tagRegex = /(<%[=\-_#]?)([\s\S]*?)([-_#]?%>)/g;
  let tagMatch;
  while ((tagMatch = tagRegex.exec(codeWithoutScriptTag)) !== null) {
    const [fullMatch, openTag, content, closeTag] = tagMatch;
    if (openTag === "<%#" || content.trim().startsWith("include ")) continue;

    let processedContent = content.trim();
    let isTransformed = false;
    if (processedContent === "end") {
      processedContent = "}";
      isTransformed = true;
    } else if (processedContent === "else") {
      processedContent = "} else {";
      isTransformed = true;
    } else if (processedContent.startsWith("else if")) {
      let sub = processedContent.substring(4).trim();
      const controlMatch = sub.match(/^(if)\s+(?!\()(.+)$/);
      if (controlMatch) {
        sub = `if (${controlMatch[2]})`;
      }
      processedContent = `} else ${sub} {`;
      isTransformed = true;
    } else {
      const controlMatch = processedContent.match(
        /^(if|while|for)\s+(?!\()(.+)$/
      );
      if (controlMatch) {
        const keyword = controlMatch[1];
        const condition = controlMatch[2];
        processedContent = `${keyword} (${condition})`;
        isTransformed = true;
      }
      if (
        /^(if|while|for|try|switch|catch)/.test(processedContent) &&
        !processedContent.endsWith("{") &&
        !processedContent.endsWith("}") &&
        !processedContent.endsWith(";")
      ) {
        processedContent += " {";
        isTransformed = true;
      }
    }
    if (isTransformed) {
      const startIndex = tagMatch.index;
      const maxLen = fullMatch.length;
      const needsSemi =
        processedContent.length > 0 &&
        !processedContent.endsWith("{") &&
        !processedContent.endsWith("}") &&
        !processedContent.endsWith(";");
      if (needsSemi) processedContent += ";";

      for (let k = 0; k < processedContent.length; k++) {
        if (k < maxLen) {
          out[startIndex + k] = processedContent[k];
        }
      }
    } else {
      const startIndex = tagMatch.index + openTag.length;
      const endIndex = tagMatch.index + fullMatch.length - closeTag.length;

      for (let k = startIndex; k < endIndex; k++) {
        out[k] = codeWithoutScriptTag[k];
      }

      const needsSemi =
        processedContent.length > 0 &&
        !processedContent.endsWith("{") &&
        !processedContent.endsWith("}") &&
        !processedContent.endsWith(";");

      if (needsSemi) {
        out[endIndex] = ";";
      }
    }
  }

  return codeToJsAst(file, out.join(""), "ts");
};

const DEFAULT_TSC_OPTIONS = {
  target: tsc.ScriptTarget.ES2022,
  module: tsc.ModuleKind.CommonJS,
  moduleResolution: tsc.ModuleResolutionKind.Node10,
  allowImportingTsExtensions: false,
  allowArbitraryExtensions: false,
  allowSyntheticDefaultImports: true,
  allowUmdGlobalAccess: true,
  allowJs: true,
  checkJs: true,
  allowUnreachableCode: true,
  allowUnusedLabels: true,
  alwaysStrict: false,
  emitDecoratorMetadata: true,
  exactOptionalPropertyTypes: true,
  experimentalDecorators: true,
  ignoreDeprecations: "6.0",
  noStrictGenericChecks: true,
  noUncheckedIndexedAccess: false,
  noPropertyAccessFromIndexSignature: false,
  noEmit: true,
  skipLibCheck: true,
  resolveJsonModule: true,
  jsx: tsc.JsxEmit.Preserve,
  lib: ["lib.esnext.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"]
};

// The options every program gets whatever its configuration says: astgen
// types JavaScript as well as TypeScript and never emits.
const FORCED_TSC_OPTIONS = {
  allowJs: true,
  checkJs: true,
  noEmit: true,
  skipLibCheck: true,
  resolveJsonModule: true
};

const readJsonFileIfExists = (file) => {
  try {
    if (!file || !existsSync(file)) {
      return undefined;
    }
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

const findNearestPackageJson = (src) => {
  let currentDir = resolve(src);
  while (true) {
    const packageJsonPath = join(currentDir, "package.json");
    if (existsSync(packageJsonPath)) {
      return packageJsonPath;
    }
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      return undefined;
    }
    currentDir = parentDir;
  }
};

/**
 * Every `node_modules/@types` directory at or above `dir`, nearest first: where
 * TypeScript looks for type packages from a project directory.
 */
const findTypeRoots = (dir) => {
  const typeRoots = [];
  let currentDir = resolve(dir);
  while (true) {
    const typesDir = join(currentDir, "node_modules", "@types");
    if (existsSync(typesDir)) {
      typeRoots.push(typesDir);
    }
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      return typeRoots;
    }
    currentDir = parentDir;
  }
};

const detectDefaultTscOptions = (srcFiles, src) => {
  const nearPackageJson = findNearestPackageJson(src);
  const packageJson = nearPackageJson
    ? readJsonFileIfExists(nearPackageJson)
    : undefined;
  const usesNodeNextModuleResolution =
    packageJson?.type === "module" ||
    Boolean(packageJson?.exports) ||
    Boolean(packageJson?.imports) ||
    srcFiles.some((file) => /\.(?:mts|cts)$/.test(file));

  if (!usesNodeNextModuleResolution) {
    return DEFAULT_TSC_OPTIONS;
  }

  return {
    ...DEFAULT_TSC_OPTIONS,
    module: tsc.ModuleKind.NodeNext,
    moduleResolution: tsc.ModuleResolutionKind.NodeNext,
    resolvePackageJsonExports: true,
    resolvePackageJsonImports: true,
    allowImportingTsExtensions: true,
    verbatimModuleSyntax: true
  };
};

const hasExplicitTsCompilerOption = (config, optionName) =>
  Object.prototype.hasOwnProperty.call(
    config?.compilerOptions ?? {},
    optionName
  );

const normalizeImportedTypeSpecifier = (specifier, currentFileName) => {
  let normalizedSpecifier = String(specifier).replaceAll("\\", "/");
  const normalizedCurrentFileName = currentFileName?.replaceAll("\\", "/");

  if (normalizedSpecifier.startsWith("file://")) {
    try {
      normalizedSpecifier = fileURLToPath(normalizedSpecifier).replaceAll(
        "\\",
        "/"
      );
    } catch {
      // ignore malformed file URLs and leave the original specifier intact
    }
  }

  // A query or a fragment picks a representation of the module, not the module itself
  // (Vite's `./logo.svg?url`, `./worker.js?worker`, `./data.js?raw`): TypeScript prints the
  // suffix verbatim, where it would defeat the extension strip below and name a module that
  // exists on no filesystem. Node reads a specifier the same way, dropping the search and the
  // fragment before a file URL becomes a path. A leading `#` is no fragment: it names a subpath
  // the package's own `imports` field resolves, so the search starts past it.
  normalizedSpecifier = normalizedSpecifier.startsWith("#")
    ? `#${normalizedSpecifier.slice(1).split(/[?#]/, 1)[0]}`
    : normalizedSpecifier.split(/[?#]/, 1)[0];

  // A specifier that runs through node_modules names a file of a package.
  // TypeScript prints one when a `paths` alias covers the directory that holds
  // node_modules (`"@app/*": ["./*"]` prints `@app/node_modules/pkg/index`), so
  // the package path after the last node_modules is the specifier.
  const packageAt = normalizedSpecifier.lastIndexOf("/node_modules/");
  if (packageAt !== -1) {
    normalizedSpecifier = normalizedSpecifier.slice(
      packageAt + "/node_modules/".length
    );
  } else if (normalizedCurrentFileName && normalizedSpecifier.startsWith("/")) {
    const relativeSpecifier = relative(
      dirname(normalizedCurrentFileName),
      normalizedSpecifier
    ).replaceAll("\\", "/");
    normalizedSpecifier = relativeSpecifier.startsWith(".")
      ? relativeSpecifier
      : `./${relativeSpecifier}`;
  }

  return normalizedSpecifier.replace(
    /(\.d)?\.(tsx?|jsx?|mts|cts|mjs|cjs)$/,
    ""
  );
};

const normalizeTypeString = (typeStr, context) => {
  if (!typeStr || typeof typeStr !== "string") {
    return typeStr;
  }
  const currentFileName = context?.getSourceFile?.()?.fileName;
  return typeStr.replace(
    /import\("([^"]+)"(?:,\s*{\s*with:\s*{[^{}]*}\s*})?\)/g,
    (_, specifier) =>
      `import("${normalizeImportedTypeSpecifier(specifier, currentFileName)}")`
  );
};

const findTsConfig = (src) => {
  const searchRoot = resolve(src);
  return (
    tsc.findConfigFile(searchRoot, tsc.sys.fileExists, "tsconfig.json") ||
    tsc.findConfigFile(searchRoot, tsc.sys.fileExists, "jsconfig.json")
  );
};

/**
 * TypeScript 6 leaves every `node_modules/@types` package out of the program
 * unless `types` names it, which types Node built-ins (`node:fs`, `Buffer`,
 * `process`) as any. A project that does not set `types` gets them all, as
 * before TypeScript 6. TypeScript searches from the tsconfig's directory, or
 * else from the working directory, so without a tsconfig the search starts at
 * the source directory instead.
 */
const withAutomaticTypes = (options, src) => {
  if (options.types !== undefined) {
    return options;
  }
  if (options.configFilePath) {
    return { ...options, types: ["*"] };
  }
  const typeRoots = options.typeRoots ?? findTypeRoots(src);
  return typeRoots.length > 0
    ? { ...options, types: ["*"], typeRoots }
    : options;
};

// The configuration of the program that types components: the project's
// options, rooted at the components' virtual sources and the project's
// declaration files only.
const componentProgramConfig = (rootNames, options, roots) => ({
  rootNames: [
    ...rootNames.filter((file) => /\.d\.[cm]?ts$/i.test(file)),
    ...roots
  ],
  options:
    options.moduleResolution === tsc.ModuleResolutionKind.Node10
      ? {
          ...options,
          module: tsc.ModuleKind.ESNext,
          moduleResolution: tsc.ModuleResolutionKind.Bundler
        }
      : options
});

/**
 * The program configuration for `srcFiles` under `src`. `program` describes the
 * program when the run has nested projects (see findTypeProjects): its
 * `configPath` replaces the search from `src`, which cannot find a referenced
 * tsconfig.app.json, and a file its configuration lists that belongs to
 * another project of the run is left to that project's program.
 *
 * With `components`, the configuration is that of the program for the
 * project's components: the same options, rooted at `components.roots` and the
 * project's declaration files only.
 */
const createTscProgramConfig = (
  srcFiles,
  src,
  program = {},
  components = undefined
) => {
  // A component is only ever built by a bundler, so the NodeNext settings
  // astgen detects for a project that sets none do not apply to it.
  const detectedDefaultOptions = components
    ? DEFAULT_TSC_OPTIONS
    : detectDefaultTscOptions(srcFiles, src);
  const config = (rootNames, options) =>
    components
      ? componentProgramConfig(rootNames, options, components.roots)
      : { rootNames, options };
  const configPath = program.configPath ?? findTsConfig(src);
  if (!configPath) {
    return config(srcFiles, withAutomaticTypes(detectedDefaultOptions, src));
  }

  const configFile = tsc.readConfigFile(configPath, tsc.sys.readFile);
  if (configFile.error) {
    return config(srcFiles, withAutomaticTypes(detectedDefaultOptions, src));
  }

  const shouldRespectExplicitModuleSettings =
    hasExplicitTsCompilerOption(configFile.config, "module") ||
    hasExplicitTsCompilerOption(configFile.config, "moduleResolution");
  // The parser treats `existingOptions` as command-line flags, which win over
  // the configuration and everything its `extends` chain brings in. Only the
  // options forced below go there (`allowJs` also decides whether `include`
  // lists JavaScript files); astgen's defaults go underneath the parsed
  // options in the merge, so a project's own `lib`, `target` and
  // `moduleResolution` are the ones its program uses.
  const parsedConfig = tsc.parseJsonConfigFileContent(
    configFile.config,
    tsc.sys,
    dirname(configPath),
    FORCED_TSC_OPTIONS,
    configPath
  );
  // A tsconfig without `include` lists every file under its directory, so a
  // file discovery left out stays out of the program too, and so does a file
  // under the source root whose real path leaves it; files outside the source
  // root are other projects' and stay in.
  const srcRoot = resolve(src);
  const srcRealRoot = realPathOrUndefined(srcRoot);
  const configFileNames = parsedConfig.fileNames.filter(
    (file) =>
      (!isUnderRoot(file, srcRoot) ||
        (!isLeftOutByDiscovery(file, srcRoot) &&
          isRealFileUnder(file, srcRealRoot))) &&
      !isOtherProjectsFile(file, program)
  );
  const rootNames = [...new Set([...srcFiles, ...configFileNames])].sort();
  return config(
    rootNames,
    withAutomaticTypes(
      {
        ...DEFAULT_TSC_OPTIONS,
        ...(shouldRespectExplicitModuleSettings ? {} : detectedDefaultOptions),
        ...parsedConfig.options,
        ...FORCED_TSC_OPTIONS
      },
      src
    )
  );
};

// Per-file type-generation diagnostics, for finding which files and which
// checker calls dominate a typed run. Off by default; with ASTGEN_TYPE_TIMING=1
// each collectTypes call logs one stderr line with wall time, visited nodes and
// checker call counts, and ASTGEN_TYPE_TIMING_SLOW_MS=n also lists the queries
// slower than n ms. Purely observational: the type output does not change.
const TYPE_TIMING_ENABLED =
  process.env.ASTGEN_TYPE_TIMING === "1" ||
  process.env.ASTGEN_TYPE_TIMING === "true";
const TYPE_TIMING_SLOW_MS = Number(process.env.ASTGEN_TYPE_TIMING_SLOW_MS || 0);
const TYPE_TIMING_COUNTED = [
  "getSymbolAtLocation",
  "getSignatureFromDeclaration",
  "getReturnTypeOfSignature",
  "getResolvedSignature",
  "getSignaturesOfType",
  "getTypeFromTypeNode"
];

/**
 * Wraps the checker's methods with counters and returns the per-file state,
 * or undefined when ASTGEN_TYPE_TIMING is off.
 */
const instrumentTypeChecker = (typeChecker) => {
  if (!TYPE_TIMING_ENABLED) {
    return undefined;
  }
  const timing = { nodes: 0, calls: {}, ms: {} };
  const reset = () => {
    timing.nodes = 0;
    timing.calls = {};
    timing.ms = {};
    timing.kinds = new Map();
    timing.repeats = 0;
    timing.slow = [];
    timing.maxWrittenBuilderCalls = 0;
    timing.cancelledWrites = 0;
  };
  reset();
  // The builder calls a written type needed, and the writes cancelled for
  // running past MAX_TYPE_BUILDER_CALLS.
  timing.recordWrite = (builderCalls, written) => {
    if (written) {
      timing.maxWrittenBuilderCalls = Math.max(
        timing.maxWrittenBuilderCalls,
        builderCalls
      );
    }
    if (builderCalls > MAX_TYPE_BUILDER_CALLS) {
      timing.cancelledWrites++;
    }
  };
  const queried = new WeakSet();
  const wrap = (name, onCall) => {
    if (typeof typeChecker[name] !== "function") {
      return;
    }
    const original = typeChecker[name].bind(typeChecker);
    typeChecker[name] = (...args) => {
      const t0 = performance.now();
      try {
        return original(...args);
      } finally {
        const ms = performance.now() - t0;
        timing.calls[name] = (timing.calls[name] || 0) + 1;
        timing.ms[name] = (timing.ms[name] || 0) + ms;
        onCall?.(args[0], ms);
      }
    };
  };
  wrap("getTypeAtLocation", (node, ms) => {
    const kind = tsc.SyntaxKind[node.kind];
    timing.kinds.set(kind, (timing.kinds.get(kind) || 0) + 1);
    if (queried.has(node)) {
      timing.repeats++;
    } else {
      queried.add(node);
    }
    if (TYPE_TIMING_SLOW_MS > 0 && ms >= TYPE_TIMING_SLOW_MS) {
      const srcFile = node.getSourceFile();
      const { line } = srcFile.getLineAndCharacterOfPosition(node.getStart());
      timing.slow.push({ ms, at: `${kind} @${srcFile.fileName}:${line + 1}` });
    }
  });
  wrap("writeType");
  for (const name of TYPE_TIMING_COUNTED) {
    wrap(name);
  }
  timing.report = (fileName, ms) => {
    const count = (name) => timing.calls[name] || 0;
    const own = (name) => (timing.ms[name] || 0).toFixed(0);
    const topKinds = [...timing.kinds.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([kind, n]) => `${kind}:${n}`)
      .join(",");
    console.error(
      `[astgen-type-timing] file=${fileName} ms=${ms.toFixed(0)} nodes=${timing.nodes} getTypeAtLocation=${count("getTypeAtLocation")} (ms=${own("getTypeAtLocation")}) repeatQueries=${timing.repeats} writeType=${count("writeType")} (ms=${own("writeType")}) maxWrittenBuilderCalls=${timing.maxWrittenBuilderCalls} cancelledWrites=${timing.cancelledWrites} ${TYPE_TIMING_COUNTED.map((name) => `${name}=${count(name)}`).join(" ")} topKinds=${topKinds}`
    );
    for (const q of timing.slow.sort((a, b) => b.ms - a.ms).slice(0, 20)) {
      console.error(
        `[astgen-type-timing] slow-query ${q.at} ${q.ms.toFixed(0)}ms`
      );
    }
    reset();
  };
  return timing;
};

/** A compiler host that serves `files`, held in memory, on top of the disk. */
const createOverlayHost = (options, files) => {
  const host = tsc.createCompilerHost(options);
  const { fileExists, readFile, realpath } = host;
  host.fileExists = (file) => files.has(file) || fileExists(file);
  host.readFile = (file) => files.get(file) ?? readFile(file);
  if (realpath) {
    host.realpath = (file) => (files.has(file) ? file : realpath(file));
  }
  return host;
};

function createTsc(srcFiles, src, typeProject, components) {
  try {
    const tscConfig = createTscProgramConfig(
      srcFiles,
      src,
      typeProject,
      components
    );
    const program = tsc.createProgram(
      tscConfig.rootNames,
      tscConfig.options,
      components && createOverlayHost(tscConfig.options, components.files)
    );
    const typeChecker = program.getTypeChecker();
    const seenTypes = new Map();

    const typeTiming = instrumentTypeChecker(typeChecker);

    // Return-type inference below can re-walk the body of the *same* function
    // declaration once per referencing call site / initializer (e.g. a helper
    // called 50 times triggers 50 identical body walks). Since the checker
    // state is fixed for the lifetime of this program, the inferred string for
    // a given node is deterministic, so we memoize by node to remove the
    // redundant re-walks without changing any output. A sentinel distinguishes
    // "computed and produced undefined" from "not yet computed".
    const RETURN_TYPE_NOT_COMPUTED = Symbol("returnTypeNotComputed");
    const memoizeByNode = (fn) => {
      const cache = new WeakMap();
      return (node, ...rest) => {
        if (!node || typeof node !== "object" || rest.length > 0) {
          return fn(node, ...rest);
        }
        const cached = cache.get(node);
        if (cached !== undefined) {
          return cached === RETURN_TYPE_NOT_COMPUTED ? undefined : cached;
        }
        const result = fn(node);
        cache.set(
          node,
          result === undefined ? RETURN_TYPE_NOT_COMPUTED : result
        );
        return result;
      };
    };

    // The checker's writeType takes a maximum length and an object it marks
    // when it cut the type short, which typeToString does not pass on; the
    // public typings leave writeType out. A type cut short also stays cut short
    // in the checker's cache for that enclosing node, without the mark, so each
    // type that runs over is remembered and not written out in full again in
    // the same file. Starting afresh for each file keeps a file's type map
    // independent of the files before it, and of how files are shared out
    // between workers.
    const boundedTypeToString = (type, context, flags) => {
      const out = { canIncreaseExpansionDepth: false, truncated: false };
      const budget = typeWriteBudget();
      const write = () =>
        typeof typeChecker.writeType === "function"
          ? typeChecker.writeType(
              type,
              context,
              flags,
              undefined,
              MAX_TYPE_STRING_LENGTH,
              undefined,
              out
            )
          : typeChecker.typeToString(type, context, flags);
      let text;
      try {
        text = typeChecker.runWithCancellationToken
          ? typeChecker.runWithCancellationToken(budget, write)
          : write();
      } catch (err) {
        if (err instanceof tsc.OperationCanceledException) {
          typeTiming?.recordWrite(budget.calls, false);
          return undefined;
        }
        throw err;
      }
      const written = !out.truncated && text.length < MAX_TYPE_STRING_LENGTH;
      typeTiming?.recordWrite(budget.calls, written);
      return written ? text : undefined;
    };
    let oversizedTypes = new WeakMap();
    const typeToBoundedString = (type, context) => {
      if (!oversizedTypes.has(type)) {
        const text = boundedTypeToString(type, context, TSC_FLAGS);
        if (text !== undefined) {
          return text;
        }
        oversizedTypes.set(type, "byName");
      }
      if (oversizedTypes.get(type) === "byName") {
        const text = boundedTypeToString(type, context, TSC_FLAGS_BY_NAME);
        if (text !== undefined) {
          return text;
        }
        oversizedTypes.set(type, "unwritable");
      }
      return "any";
    };

    const safeTypeToString = (type, context) => {
      try {
        return normalizeTypeString(typeToBoundedString(type, context), context);
      } catch (err) {
        return "any";
      }
    };

    const safeTypeWithContextToString = (node, context) => {
      try {
        return normalizeTypeString(typeToBoundedString(node, context), context);
      } catch (err) {
        return "any";
      }
    };

    const getExplicitTypeAnnotationString = (typeNode) => {
      if (!typeNode) {
        return undefined;
      }
      try {
        return safeTypeToString(
          typeChecker.getTypeFromTypeNode(typeNode),
          typeNode
        );
      } catch {
        return undefined;
      }
    };

    const addTypeAtPosition = (currentSeenTypes, position, typeStr) => {
      const scoreTypeString = (value) => {
        if (!value || isUnresolvedTypeString(value)) {
          return 0;
        }
        if (value.includes("=>")) {
          return 3;
        }
        if (
          value.includes("import(") ||
          value.includes("{") ||
          value.includes("|")
        ) {
          return 2;
        }
        return 1;
      };
      if (
        Number.isInteger(position) &&
        position >= 0 &&
        typeStr &&
        ![
          "any",
          "unknown",
          "any[]",
          "unknown[]",
          "error",
          "/*unresolved*/ any"
        ].includes(typeStr)
      ) {
        const existingType = currentSeenTypes.get(position);
        if (!existingType) {
          currentSeenTypes.set(position, typeStr);
          return;
        }
        const existingScore = scoreTypeString(existingType);
        const nextScore = scoreTypeString(typeStr);
        if (
          nextScore > existingScore ||
          (nextScore === existingScore && typeStr.length >= existingType.length)
        ) {
          currentSeenTypes.set(position, typeStr);
        }
      }
    };

    const isUnresolvedTypeString = (typeStr) =>
      [
        "any",
        "unknown",
        "any[]",
        "unknown[]",
        "error",
        "/*unresolved*/ any",
        "Promise<any>",
        "Promise<unknown>"
      ].includes(typeStr);

    const collectReturnExpressionTypes = (node, collectedTypes = new Set()) => {
      if (!node || !node.kind) {
        return collectedTypes;
      }
      if (tsc.isReturnStatement(node) && node.expression) {
        const returnType = safeTypeWithContextToString(
          typeChecker.getTypeAtLocation(node.expression),
          node.expression
        );
        if (returnType && !isUnresolvedTypeString(returnType)) {
          collectedTypes.add(returnType);
        } else {
          const inferredSyntaxType = inferExpressionTypeFromSyntax(
            node.expression
          );
          if (
            inferredSyntaxType &&
            !isUnresolvedTypeString(inferredSyntaxType)
          ) {
            collectedTypes.add(inferredSyntaxType);
          }
        }
        return collectedTypes;
      }
      if (
        !tsc.isFunctionDeclaration(node) &&
        !tsc.isFunctionExpression(node) &&
        !tsc.isArrowFunction(node) &&
        !tsc.isMethodDeclaration(node)
      ) {
        tsc.forEachChild(node, (child) =>
          collectReturnExpressionTypes(child, collectedTypes)
        );
      }
      return collectedTypes;
    };

    const inferAsyncReturnTypeFromBodyImpl = (node) => {
      if (!node.body) {
        return undefined;
      }
      if (!tsc.isBlock(node.body)) {
        const bodyType = safeTypeWithContextToString(
          typeChecker.getTypeAtLocation(node.body),
          node.body
        );
        return bodyType && !bodyType.startsWith("Promise<")
          ? `Promise<${bodyType}>`
          : bodyType;
      }
      const collectedTypes = collectReturnExpressionTypes(node.body);
      if (collectedTypes.size === 0) {
        return undefined;
      }
      const unionType = [...collectedTypes].sort().join(" | ");
      return unionType.startsWith("Promise<")
        ? unionType
        : `Promise<${unionType}>`;
    };
    const inferAsyncReturnTypeFromBody = memoizeByNode(
      inferAsyncReturnTypeFromBodyImpl
    );

    const buildFunctionSignatureType = (node, returnTypeStr) => {
      if (!node.parameters) {
        return undefined;
      }
      const parameters = node.parameters.map((param) => {
        const parameterName = param.name?.getText?.() || "arg";
        const parameterType = safeTypeWithContextToString(
          typeChecker.getTypeAtLocation(param.name || param),
          param.name || param
        );
        return `${parameterName}: ${parameterType}`;
      });
      return `(${parameters.join(", ")}) => ${returnTypeStr}`;
    };

    const inferExpressionTypeFromSyntax = (expression) => {
      if (!expression) {
        return undefined;
      }
      if (
        tsc.isCallExpression(expression) &&
        expression.expression.kind === tsc.SyntaxKind.ImportKeyword &&
        expression.arguments.length > 0 &&
        tsc.isStringLiteralLike(expression.arguments[0])
      ) {
        return `Promise<typeof import("${normalizeImportedTypeSpecifier(
          expression.arguments[0].text,
          expression.getSourceFile().fileName
        )}")>`;
      }
      if (tsc.isAwaitExpression(expression)) {
        const awaitedType = inferExpressionTypeFromSyntax(
          expression.expression
        );
        return awaitedType?.startsWith("Promise<")
          ? awaitedType.slice(8, -1)
          : awaitedType;
      }
      if (tsc.isIdentifier(expression)) {
        const symbol = typeChecker.getSymbolAtLocation(expression);
        const declaration = symbol?.valueDeclaration;
        if (tsc.isVariableDeclaration(declaration) && declaration.initializer) {
          return inferExpressionTypeFromSyntax(declaration.initializer);
        }
      }
      if (tsc.isPropertyAccessExpression(expression)) {
        const baseType = inferExpressionTypeFromSyntax(expression.expression);
        if (baseType) {
          return `${baseType}.${expression.name.getText()}`;
        }
      }
      return undefined;
    };

    const inferFunctionDeclarationReturnTypeImpl = (declaration) => {
      const signature = typeChecker.getSignatureFromDeclaration(declaration);
      if (!signature) {
        return undefined;
      }
      let inferredType = safeTypeToString(
        typeChecker.getReturnTypeOfSignature(signature),
        declaration.name || declaration
      );
      if (
        isUnresolvedTypeString(inferredType) &&
        (tsc.getCombinedModifierFlags(declaration) &
          tsc.ModifierFlags.Async) !==
          0
      ) {
        inferredType =
          inferAsyncReturnTypeFromSyntaxBody(declaration) ||
          inferAsyncReturnTypeFromBody(declaration) ||
          inferredType;
      }
      return inferredType;
    };
    const inferFunctionDeclarationReturnType = memoizeByNode(
      inferFunctionDeclarationReturnTypeImpl
    );

    const inferAsyncReturnTypeFromSyntaxBodyImpl = (node) => {
      if (!node?.body) {
        return undefined;
      }
      const collectedTypes = new Set();
      const visit = (currentNode) => {
        if (!currentNode || !currentNode.kind) {
          return;
        }
        if (tsc.isReturnStatement(currentNode) && currentNode.expression) {
          const inferredType = inferExpressionTypeFromSyntax(
            currentNode.expression
          );
          if (inferredType) {
            collectedTypes.add(inferredType);
          }
          return;
        }
        if (
          !tsc.isFunctionDeclaration(currentNode) &&
          !tsc.isFunctionExpression(currentNode) &&
          !tsc.isArrowFunction(currentNode) &&
          !tsc.isMethodDeclaration(currentNode)
        ) {
          tsc.forEachChild(currentNode, visit);
        }
      };
      if (tsc.isBlock(node.body)) {
        visit(node.body);
      } else {
        const inferredType = inferExpressionTypeFromSyntax(node.body);
        if (inferredType) {
          collectedTypes.add(inferredType);
        }
      }
      if (collectedTypes.size === 0) {
        return undefined;
      }
      const unionType = [...collectedTypes].sort().join(" | ");
      return unionType.startsWith("Promise<")
        ? unionType
        : `Promise<${unionType}>`;
    };
    const inferAsyncReturnTypeFromSyntaxBody = memoizeByNode(
      inferAsyncReturnTypeFromSyntaxBodyImpl
    );

    const addType = (node, currentSeenTypes = seenTypes) => {
      if (typeTiming) {
        typeTiming.nodes++;
      }
      // STRUCTURAL/CONTAINER NODES
      if (
        node.kind === tsc.SyntaxKind.SourceFile ||
        node.kind === tsc.SyntaxKind.Block ||
        node.kind === tsc.SyntaxKind.ImportDeclaration ||
        node.kind === tsc.SyntaxKind.ImportClause ||
        node.kind === tsc.SyntaxKind.NamedImports ||
        node.kind === tsc.SyntaxKind.NamespaceImport ||
        node.kind === tsc.SyntaxKind.ExportDeclaration ||
        node.kind === tsc.SyntaxKind.NamedExports ||
        node.kind === tsc.SyntaxKind.TypeAliasDeclaration ||
        node.kind === tsc.SyntaxKind.InterfaceDeclaration ||
        node.kind === tsc.SyntaxKind.ModuleDeclaration
      ) {
        tsc.forEachChild(node, (child) => addType(child, currentSeenTypes));
        return;
      }

      let typeStr;
      const isDirectCalleeIdentifier =
        tsc.isIdentifier(node) &&
        tsc.isCallExpression(node.parent) &&
        node.parent.expression === node;

      try {
        // WRAPPER NODES
        if (
          (tsc.SyntaxKind.SatisfiesExpression &&
            node.kind === tsc.SyntaxKind.SatisfiesExpression) ||
          node.kind === tsc.SyntaxKind.AsExpression ||
          node.kind === tsc.SyntaxKind.TypeAssertionExpression ||
          node.kind === tsc.SyntaxKind.NonNullExpression
        ) {
          typeStr = safeTypeWithContextToString(
            typeChecker.getTypeAtLocation(node),
            node
          );
        }
        // FUNCTION/METHOD SIGNATURES - extract return type AND parameter types
        else if (
          tsc.isFunctionLike(node) ||
          tsc.isMethodDeclaration(node) ||
          tsc.isGetAccessor(node) ||
          tsc.isSetAccessor(node) ||
          tsc.isCallSignatureDeclaration(node) ||
          tsc.isConstructSignatureDeclaration(node)
        ) {
          const signature = typeChecker.getSignatureFromDeclaration(node);
          if (signature) {
            const returnType = typeChecker.getReturnTypeOfSignature(signature);
            typeStr = safeTypeToString(returnType, node.name || node);
            if (
              isUnresolvedTypeString(typeStr) &&
              (tsc.getCombinedModifierFlags(node) & tsc.ModifierFlags.Async) !==
                0
            ) {
              typeStr =
                inferAsyncReturnTypeFromSyntaxBody(node) ||
                inferAsyncReturnTypeFromBody(node) ||
                typeStr;
            }
            // Also extract parameter types
            if (node.parameters) {
              for (const param of node.parameters) {
                try {
                  const paramType = typeChecker.getTypeAtLocation(param);
                  const paramTypeStr = safeTypeToString(
                    paramType,
                    param.name || param
                  );
                  if (paramTypeStr && paramTypeStr !== "any") {
                    currentSeenTypes.set(param.getStart(), paramTypeStr);
                  }
                } catch {
                  // ignore parameter type errors
                }
              }
            }
            if (node.name) {
              addTypeAtPosition(
                currentSeenTypes,
                node.name.getStart(),
                buildFunctionSignatureType(node, typeStr)
              );
            }
          } else {
            const funcType = typeChecker.getTypeAtLocation(node);
            const callSignatures = typeChecker.getSignaturesOfType(
              funcType,
              tsc.SignatureKind.Call
            );
            if (callSignatures.length > 0) {
              typeStr = safeTypeToString(
                callSignatures[0].getReturnType(),
                node.name || node
              );
            }
          }
        }
        // CLASS PROPERTIES - extract types for property declarations
        else if (node.kind === tsc.SyntaxKind.PropertyDeclaration) {
          if (node.type) {
            const propType = typeChecker.getTypeFromTypeNode(node.type);
            typeStr = safeTypeToString(propType, node.type);
          } else if (node.initializer) {
            const initType = typeChecker.getTypeAtLocation(node.initializer);
            typeStr = safeTypeWithContextToString(initType, node.initializer);
          }
        }
        // VARIABLE DECLARATIONS - extract types for loop variables and destructuring
        else if (
          node.kind === tsc.SyntaxKind.VariableDeclaration &&
          node.name
        ) {
          const explicitDeclaredType = getExplicitTypeAnnotationString(
            node.type
          );
          const varType = typeChecker.getTypeAtLocation(node.name);
          typeStr =
            explicitDeclaredType &&
            !isUnresolvedTypeString(explicitDeclaredType)
              ? explicitDeclaredType
              : safeTypeWithContextToString(varType, node.name);
          if (node.initializer && !explicitDeclaredType) {
            const initializerTarget = tsc.isPropertyAccessExpression(
              node.initializer
            )
              ? node.initializer.name
              : tsc.isElementAccessExpression(node.initializer) &&
                  node.initializer.argumentExpression
                ? node.initializer.argumentExpression
                : node.initializer;
            const initializerType = safeTypeWithContextToString(
              typeChecker.getTypeAtLocation(initializerTarget),
              initializerTarget
            );
            if (
              !isUnresolvedTypeString(initializerType) &&
              (isUnresolvedTypeString(typeStr) ||
                initializerType.length > typeStr.length)
            ) {
              typeStr = initializerType;
            }
            if (
              isUnresolvedTypeString(typeStr) &&
              tsc.isCallExpression(node.initializer) &&
              tsc.isIdentifier(node.initializer.expression)
            ) {
              const symbol = typeChecker.getSymbolAtLocation(
                node.initializer.expression
              );
              const declaration = symbol?.declarations?.find(
                (candidate) =>
                  tsc.isFunctionDeclaration(candidate) ||
                  tsc.isMethodDeclaration(candidate) ||
                  tsc.isFunctionExpression(candidate) ||
                  tsc.isArrowFunction(candidate)
              );
              if (declaration) {
                typeStr =
                  inferFunctionDeclarationReturnType(declaration) || typeStr;
              }
            }
          }
          addTypeAtPosition(currentSeenTypes, node.name.getStart(), typeStr);
        }
        // BINDING ELEMENTS - capture destructured member types precisely
        else if (node.kind === tsc.SyntaxKind.BindingElement && node.name) {
          const bindingType = typeChecker.getTypeAtLocation(node.name);
          typeStr = safeTypeWithContextToString(bindingType, node.name);
        }
        // PARAMETERS - capture parameter types even when not covered by signature extraction
        else if (node.kind === tsc.SyntaxKind.Parameter && node.name) {
          const parameterType = typeChecker.getTypeAtLocation(node.name);
          typeStr = safeTypeWithContextToString(parameterType, node.name);
        }
        // OBJECT LITERAL PROPERTIES - extract property value types
        else if (
          node.kind === tsc.SyntaxKind.PropertyAssignment &&
          node.initializer
        ) {
          const propType = typeChecker.getTypeAtLocation(node.initializer);
          typeStr = safeTypeWithContextToString(propType, node.initializer);
        }
        // SHORTHAND OBJECT PROPERTIES - preserve referenced symbol type
        else if (node.kind === tsc.SyntaxKind.ShorthandPropertyAssignment) {
          const shorthandType = typeChecker.getTypeAtLocation(node.name);
          typeStr = safeTypeWithContextToString(shorthandType, node.name);
        }
        // IMPORT CALLS - preserve module namespace typing for dynamic import()
        else if (
          node.kind === tsc.SyntaxKind.CallExpression &&
          node.expression?.kind === tsc.SyntaxKind.ImportKeyword
        ) {
          const importType = typeChecker.getTypeAtLocation(node);
          typeStr = safeTypeWithContextToString(importType, node);
        }
        // CALL EXPRESSIONS - extract return types
        else if (node.kind === tsc.SyntaxKind.CallExpression) {
          const callSig = typeChecker.getResolvedSignature(node);
          if (callSig) {
            const retType = callSig.getReturnType();
            typeStr = safeTypeToString(retType, node);
            if (
              isUnresolvedTypeString(typeStr) &&
              tsc.isIdentifier(node.expression)
            ) {
              const symbol = typeChecker.getSymbolAtLocation(node.expression);
              const declaration = symbol?.declarations?.find(
                (candidate) =>
                  tsc.isFunctionDeclaration(candidate) ||
                  tsc.isMethodDeclaration(candidate) ||
                  tsc.isFunctionExpression(candidate) ||
                  tsc.isArrowFunction(candidate)
              );
              if (declaration) {
                typeStr =
                  inferFunctionDeclarationReturnType(declaration) || typeStr;
              }
            }
          }
        }
        // NEW EXPRESSIONS - extract constructor return types
        else if (node.kind === tsc.SyntaxKind.NewExpression) {
          const newSig = typeChecker.getResolvedSignature(node);
          if (newSig) {
            const retType = newSig.getReturnType();
            typeStr = safeTypeToString(retType, node);
          }
        }
        // PROPERTY ACCESS - extract property types
        else if (
          node.kind === tsc.SyntaxKind.PropertyAccessExpression ||
          node.kind === tsc.SyntaxKind.ElementAccessExpression
        ) {
          const propType = typeChecker.getTypeAtLocation(node);
          typeStr = safeTypeWithContextToString(propType, node);
          if (node.kind === tsc.SyntaxKind.PropertyAccessExpression) {
            addTypeAtPosition(currentSeenTypes, node.name.getStart(), typeStr);
          } else if (node.argumentExpression) {
            addTypeAtPosition(
              currentSeenTypes,
              node.argumentExpression.getStart(),
              typeStr
            );
          }
        }
        // BINARY EXPRESSIONS - extract result types
        else if (node.kind === tsc.SyntaxKind.BinaryExpression) {
          const binType = typeChecker.getTypeAtLocation(node);
          typeStr = safeTypeWithContextToString(binType, node);
        }
        // CONDITIONAL EXPRESSIONS - extract union types
        else if (node.kind === tsc.SyntaxKind.ConditionalExpression) {
          const condType = typeChecker.getTypeAtLocation(node);
          typeStr = safeTypeWithContextToString(condType, node);
        }
        // LOGICAL EXPRESSIONS - extract result types
        else if (node.kind === tsc.SyntaxKind.LogicalExpression) {
          const logType = typeChecker.getTypeAtLocation(node);
          typeStr = safeTypeWithContextToString(logType, node);
        }
        // ARROW FUNCTION EXPRESSIONS - extract return types
        else if (node.kind === tsc.SyntaxKind.ArrowFunction) {
          const arrowSig = typeChecker.getSignatureFromDeclaration(node);
          if (arrowSig) {
            const retType = arrowSig.getReturnType();
            typeStr = safeTypeToString(retType, node);
            // Also extract parameter types for arrow functions
            if (node.parameters) {
              for (const param of node.parameters) {
                try {
                  const paramType = typeChecker.getTypeAtLocation(param);
                  const paramTypeStr = safeTypeToString(
                    paramType,
                    param.name || param
                  );
                  if (paramTypeStr && paramTypeStr !== "any") {
                    currentSeenTypes.set(param.getStart(), paramTypeStr);
                  }
                } catch {
                  // ignore
                }
              }
            }
          }
        }
        // CLASS DECLARATIONS - extract class instance types
        else if (
          node.kind === tsc.SyntaxKind.ClassDeclaration ||
          node.kind === tsc.SyntaxKind.ClassExpression
        ) {
          const classType = typeChecker.getTypeAtLocation(node);
          const constructSigs = typeChecker.getSignaturesOfType(
            classType,
            tsc.SignatureKind.Construct
          );
          if (constructSigs.length > 0) {
            typeStr = safeTypeToString(constructSigs[0].getReturnType(), node);
          }
        }
        // ENUM MEMBERS - preserve literal enum member types for TypeScript projects
        else if (node.kind === tsc.SyntaxKind.EnumMember) {
          const enumMemberType = typeChecker.getTypeAtLocation(node);
          typeStr = safeTypeWithContextToString(enumMemberType, node);
        }
        // TEMPLATE EXPRESSIONS - extract string types
        else if (
          node.kind === tsc.SyntaxKind.TemplateExpression ||
          node.kind === tsc.SyntaxKind.NoSubstitutionTemplateLiteral
        ) {
          const tmplType = typeChecker.getTypeAtLocation(node);
          typeStr = safeTypeWithContextToString(tmplType, node);
        }
        // TAGGED TEMPLATE EXPRESSIONS - extract tagged template types
        else if (node.kind === tsc.SyntaxKind.TaggedTemplateExpression) {
          const tagType = typeChecker.getTypeAtLocation(node);
          typeStr = safeTypeWithContextToString(tagType, node);
        }
        // YIELD EXPRESSIONS - extract yielded types
        else if (node.kind === tsc.SyntaxKind.YieldExpression) {
          const yieldType = typeChecker.getTypeAtLocation(node);
          typeStr = safeTypeWithContextToString(yieldType, node);
        }
        // SPREAD ELEMENTS - extract spread element types
        else if (node.kind === tsc.SyntaxKind.SpreadElement) {
          const spreadType = typeChecker.getTypeAtLocation(node.expression);
          typeStr = safeTypeWithContextToString(spreadType, node.expression);
        }
        // DELETE EXPRESSIONS - extract result types
        else if (node.kind === tsc.SyntaxKind.DeleteExpression) {
          const delType = typeChecker.getTypeAtLocation(node);
          typeStr = safeTypeWithContextToString(delType, node);
        }
        // TYPEOF EXPRESSIONS - extract result types
        else if (node.kind === tsc.SyntaxKind.TypeOfExpression) {
          const typeofType = typeChecker.getTypeAtLocation(node);
          typeStr = safeTypeWithContextToString(typeofType, node);
        }
        // VOID EXPRESSIONS - extract result types
        else if (node.kind === tsc.SyntaxKind.VoidExpression) {
          const voidType = typeChecker.getTypeAtLocation(node);
          typeStr = safeTypeWithContextToString(voidType, node);
        }
        // STANDARD EXPRESSIONS & IDENTIFIERS
        else {
          let typeObj = typeChecker.getTypeAtLocation(node);
          if (
            typeObj.isLiteral() ||
            typeObj.flags & tsc.TypeFlags.BooleanLiteral
          ) {
            try {
              typeObj = typeChecker.getBaseTypeOfLiteralType(typeObj);
            } catch (e) {
              // ignore
            }
          }
          typeStr = safeTypeWithContextToString(typeObj, node);
        }
        if (
          !isDirectCalleeIdentifier &&
          typeStr &&
          ![
            "any",
            "unknown",
            "any[]",
            "unknown[]",
            "error",
            "/*unresolved*/ any"
          ].includes(typeStr)
        ) {
          addTypeAtPosition(currentSeenTypes, node.getStart(), typeStr);
        }
      } catch (err) {
        // Silently fail on type resolution errors
      }
      tsc.forEachChild(node, (child) => addType(child, currentSeenTypes));
    };

    const collectTypes = (sourceFile) => {
      const fileSeenTypes = new Map();
      oversizedTypes = new WeakMap();
      tsc.forEachChild(sourceFile, (node) => addType(node, fileSeenTypes));
      return fileSeenTypes;
    };

    const collectTypesWithTiming = typeTiming
      ? (sourceFile) => {
          const t0 = performance.now();
          const result = collectTypes(sourceFile);
          typeTiming.report(sourceFile.fileName, performance.now() - t0);
          return result;
        }
      : collectTypes;

    return {
      program: program,
      typeChecker: typeChecker,
      rootNames: tscConfig.rootNames,
      addType: addType,
      collectTypes: collectTypesWithTiming,
      seenTypes: seenTypes,
      createComponentPrograms: () =>
        createComponentPrograms(
          srcFiles.filter((file) => /\.(?:vue|svelte)$/.test(file)),
          srcFiles,
          src,
          typeProject
        )
    };
  } catch (err) {
    return undefined;
  }
}

/**
 * Expand the set of output files to include the source files that tsconfig
 * pulls in (that live under the source root, by real path as well as by name),
 * mirroring the program root names.
 * Computed from the parsed tsconfig alone so no TypeScript program has to be
 * built on the main thread.
 */
const expandSrcFilesWithRootNames = (srcFiles, rootNames, src) => {
  if (!rootNames) {
    return srcFiles;
  }
  const srcRoot = resolve(src);
  const srcRealRoot = realPathOrUndefined(srcRoot);
  const srcFileByResolvedPath = new Map(
    srcFiles.map((file) => [resolve(file), file])
  );
  // A configuration that reaches a file through an in-tree link (alias -> lib) names it a second
  // time; the file is already in the output under the name discovery gave it.
  const listedRealPaths = new Set(
    srcFiles.map((file) => realPathOrUndefined(file)).filter(Boolean)
  );
  for (const file of rootNames) {
    const resolvedFile = resolve(file);
    if (
      isUnderRoot(resolvedFile, srcRoot) &&
      isRealFileUnder(resolvedFile, srcRealRoot) &&
      /\.(?:js|jsx|cjs|mjs|ts|tsx|mts|cts)$/.test(file) &&
      !isExcludedTestFile(file) &&
      !isExcludedMinifiedFile(file) &&
      !srcFileByResolvedPath.has(resolvedFile) &&
      !listedRealPaths.has(realPathOrUndefined(resolvedFile))
    ) {
      listedRealPaths.add(realPathOrUndefined(resolvedFile));
      srcFileByResolvedPath.set(
        resolvedFile,
        join(src, relative(srcRoot, resolvedFile))
      );
    }
  }
  return [...srcFileByResolvedPath.values()].sort();
};

const readTypeConfig = (configPath) => {
  const { config, error } = tsc.readConfigFile(configPath, tsc.sys.readFile);
  return error ? undefined : (config ?? {});
};

// A solution-style configuration lists no files of its own and only
// references other configurations, as Angular and Vite generate one; its
// compiler options are not the ones its directory's files are built with.
const isSolutionStyleConfig = (config) =>
  Array.isArray(config.files) &&
  config.files.length === 0 &&
  config.include === undefined &&
  (config.references?.length ?? 0) > 0;

// When several configurations share a directory, the first in this order types
// it: one that lists files before a solution-style one, then tsconfig.json and
// jsconfig.json (the names findTsConfig looks for), then the alphabetically
// first name.
const typeConfigRank = ({ path, config }) => {
  const name = basename(path).toLowerCase();
  const canonical =
    name === "tsconfig.json" ? 0 : name === "jsconfig.json" ? 1 : 2;
  return `${isSolutionStyleConfig(config) ? 1 : 0}${canonical}\u0000${name}`;
};

const byRank = (a, b) => {
  const ra = typeConfigRank(a);
  const rb = typeConfigRank(b);
  return ra < rb ? -1 : ra > rb ? 1 : 0;
};

/**
 * The TypeScript projects of a run, for typing each file with the
 * configuration that owns it. A directory below the source root is a nested
 * project when it holds a tsconfig.json or jsconfig.json and some project file
 * of the run lies under it, so the directories discovery leaves out never hold
 * one. Without node_modules of its own a nested project is still one (a
 * workspace package): TypeScript resolves packages by walking up from the
 * importing file, whatever the program. `references` are followed the way
 * `tsc -b` follows them, so a configuration a solution-style one names
 * (Angular's src/tsconfig.app.json) is found, and `extends` chains are left to
 * the configuration parser. Returns the configuration the root program reads,
 * which differs from findTsConfig's only when that one is solution-style and
 * references a configuration beside it, and the nested projects sorted by
 * directory.
 */
const findTypeProjects = (projectFiles, src) => {
  const srcRoot = resolve(src);
  const rootConfig = findTsConfig(srcRoot);
  const rootConfigDir = rootConfig ? dirname(resolve(rootConfig)) : srcRoot;
  const configsByDir = new Map();
  const visited = new Set();
  const consider = (configPath) => {
    const path = resolve(configPath);
    if (visited.has(path) || !existsSync(path)) {
      return;
    }
    visited.add(path);
    const config = readTypeConfig(path);
    if (!config) {
      return;
    }
    const dir = dirname(path);
    if (dir === rootConfigDir || isUnderRoot(dir, srcRoot)) {
      configsByDir.set(dir, [
        ...(configsByDir.get(dir) ?? []),
        { path, config }
      ]);
    }
    for (const ref of Array.isArray(config.references)
      ? config.references
      : []) {
      if (typeof ref?.path === "string" && ref.path.trim() !== "") {
        // a reference names a configuration file, or a directory whose
        // tsconfig.json it means
        consider(
          tsc.resolveProjectReferencePath({ path: resolve(dir, ref.path) })
        );
      }
    }
  };
  if (rootConfig) {
    consider(rootConfig);
  }
  const fileDirs = new Set();
  for (const file of projectFiles) {
    let dir = dirname(resolve(file));
    while (isUnderRoot(dir, srcRoot) && !fileDirs.has(dir)) {
      fileDirs.add(dir);
      dir = dirname(dir);
    }
  }
  for (const dir of [...fileDirs].sort()) {
    consider(join(dir, "tsconfig.json"));
    consider(join(dir, "jsconfig.json"));
  }
  const chosen = (dir) => [...configsByDir.get(dir)].sort(byRank)[0].path;
  const rootChosen = configsByDir.has(rootConfigDir)
    ? chosen(rootConfigDir)
    : undefined;
  const projects = [...configsByDir.keys()]
    .filter((dir) => dir !== rootConfigDir && fileDirs.has(dir))
    .sort()
    .map((dir) => ({
      dir,
      configPath: chosen(dir),
      label: relative(srcRoot, dir).split(/[\\/]/).join("/")
    }));
  return {
    rootConfigPath:
      rootChosen && rootChosen !== resolve(rootConfig) ? rootChosen : undefined,
    projects
  };
};

// The directory of the deepest nested project that holds `file`, given the
// project directories deepest first, or undefined when the root program types
// it.
const typeProjectDirOf = (file, projectDirs) =>
  projectDirs.find((dir) => isUnderRoot(file, dir));

// Whether `file`, which a program's configuration lists, belongs to another
// project of the run and so is left to that project's program.
const isOtherProjectsFile = (file, program) =>
  Boolean(program.projectDirs) &&
  isUnderRoot(file, program.runRoot) &&
  typeProjectDirOf(file, program.projectDirs) !== program.dir;

/**
 * Split the run's files among the programs that type them: a file belongs to
 * the deepest nested project whose directory holds it, else to the root
 * program, and each group keeps discovery's order. Without nested projects
 * there is one group, typed exactly as before. With them, each group carries
 * the `program` its workers build: the directory its options are read from,
 * the configuration, a label for its budget records ("." for the root), and
 * the project directories that decide which listed files are another
 * program's. Separate programs also keep one project's module lookups from
 * deciding another's: TypeScript caches them per program.
 */
const partitionTypeGroups = (srcFiles, projectFiles, typeProjects, src) => {
  const { rootConfigPath, projects } = typeProjects;
  if (projects.length === 0) {
    const program = rootConfigPath ? { configPath: rootConfigPath } : undefined;
    return [{ files: srcFiles, projectFiles, program }];
  }
  const runRoot = resolve(src);
  const projectDirs = projects
    .map((project) => project.dir)
    .sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  const groups = new Map([
    [
      undefined,
      {
        files: [],
        projectFiles: [],
        program: {
          src,
          configPath: rootConfigPath,
          label: ".",
          runRoot,
          projectDirs,
          dir: undefined
        }
      }
    ]
  ]);
  for (const project of projects) {
    groups.set(project.dir, {
      files: [],
      projectFiles: [],
      program: {
        src: project.dir,
        configPath: project.configPath,
        label: project.label,
        runRoot,
        projectDirs,
        dir: project.dir
      }
    });
  }
  for (const file of srcFiles) {
    groups.get(typeProjectDirOf(file, projectDirs)).files.push(file);
  }
  for (const file of projectFiles) {
    groups.get(typeProjectDirOf(file, projectDirs)).projectFiles.push(file);
  }
  return [...groups.values()].filter((group) => group.files.length > 0);
};

const runGc = () => {
  if (typeof globalThis.gc === "function") {
    try {
      globalThis.gc();
    } catch (e) {
      // ignore
    }
  } else if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
    try {
      Bun.gc(true);
    } catch (e) {
      // ignore
    }
  }
};

/**
 * Process a list of files (AST + optional type generation) on the current
 * thread, in memory-bounded chunks. `ts` is the shared TypeScript program
 * instance (or undefined when type generation is disabled).
 */
const processFilesInline = async (srcFiles, options, ts, onFile) => {
  const CONCURRENCY_LIMIT = Math.max(
    1,
    Number.parseInt(process.env.ASTGEN_CONCURRENCY || "10", 10) || 10
  );
  for (let i = 0; i < srcFiles.length; i += CONCURRENCY_LIMIT) {
    const chunk = srcFiles.slice(i, i + CONCURRENCY_LIMIT);
    // processFile is synchronous, so each file is announced right before it is processed
    await Promise.all(
      chunk.map((file) => {
        onFile?.(file);
        return processFile(file, options, ts);
      })
    );
    runGc();
  }
};

// Budgets of the TypeScript 6 type phase. The checker asks its cancellation token only while it
// writes a type and around declarations, not in the flow analysis that grows exponentially on an
// untyped array reassigned in many `if` blocks (cdxgen's scanOnePathInner: 20 blocks take 12 s, 25
// would take minutes), and building the checker grows faster than quadratically on a bundle that
// redeclares the same names (2 s at 1 MB, 11 s at 2 MB, minutes at 10 MB). Neither can be cancelled
// from inside, so the phase runs in a worker thread that this thread stops when a file, or the
// program before the first file, runs past its budget.
const positiveMsFromEnv = (name, fallback) => {
  const v = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
const TYPE_FILE_BUDGET_MS = positiveMsFromEnv(
  "ASTGEN_TYPE_FILE_TIMEOUT_MS",
  60000
);
const TYPE_PROGRAM_BUDGET_MS = positiveMsFromEnv(
  "ASTGEN_TYPE_PROGRAM_TIMEOUT_MS",
  300000
);
const TYPE_BUDGET_POLL_MS = 100;

/**
 * Run `files` through the TypeScript 6 type phase in one worker thread, under the budgets above.
 * When a file runs past its budget the worker is stopped, the file keeps the AST it already wrote
 * and gets no types, a manifest record names it, and a new worker carries on with the files after
 * it (its fresh program can order a few union members differently, as sharding does). When the
 * program is not built within its budget, the files get their ASTs without types. Resolves to true
 * when every file was handled, false when a worker failed for another reason, so the caller can fall
 * back as before. `program`, when the run has nested projects, names the project whose program the
 * worker builds, and its budget records carry that project's label.
 */
const runSupervisedTypeWorker = async (
  files,
  projectFiles,
  options,
  index = 0,
  program
) => {
  const workerEntry = fileURLToPath(import.meta.url);
  const project = program?.label ? { project: program.label } : {};
  const record = (fields) => {
    try {
      writeManifestRecord(options.output, {
        kind: "type_budget",
        engine: "ts6",
        ...project,
        ...fields
      });
    } catch (err) {
      console.error("astgen: cannot write the manifest:", err?.message);
    }
  };
  let remaining = files;
  while (remaining.length > 0) {
    const outcome = await new Promise((resolvePromise) => {
      let settled = false;
      let current;
      let currentStart = 0;
      let phaseStart = Date.now();
      let worker;
      let timer;
      const settle = (value) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        resolvePromise(value);
      };
      // A budget stop settles only once the worker has exited. A worker still building its
      // checker keeps allocating, and a worker without resource limits of its own that runs
      // out of memory aborts the whole process, so the inline pass must not start beside it.
      let stopping;
      const stop = (value) => {
        if (settled || stopping) return;
        stopping = value;
        clearInterval(timer);
        worker
          .terminate()
          .catch(() => {})
          .finally(() => settle(value));
      };
      try {
        worker = new Worker(workerEntry, {
          workerData: {
            kind: "astgen-typegen",
            shard: remaining,
            projectFiles,
            options,
            index,
            announce: true,
            program
          }
        });
      } catch (err) {
        console.error("Unable to start astgen type worker:", err?.message);
        settle({ status: "failed" });
        return;
      }
      worker.on("message", (msg) => {
        if (msg?.file) {
          current = msg.file;
          currentStart = Date.now();
        } else if (msg?.done) {
          settle({ status: "done" });
        }
      });
      worker.on("error", (err) => {
        if (stopping) return;
        console.error("astgen type worker failed:", err?.message || err);
        settle({ status: "failed" });
      });
      worker.on("exit", (code) =>
        settle(stopping ?? { status: code === 0 ? "done" : "failed" })
      );
      timer = setInterval(() => {
        const now = Date.now();
        if (
          current === undefined &&
          now - phaseStart > TYPE_PROGRAM_BUDGET_MS
        ) {
          stop({ status: "program-timeout", ms: now - phaseStart });
        } else if (
          current !== undefined &&
          now - currentStart > TYPE_FILE_BUDGET_MS
        ) {
          stop({
            status: "file-timeout",
            file: current,
            ms: now - currentStart
          });
        }
      }, TYPE_BUDGET_POLL_MS);
    });
    if (outcome.status === "done") {
      return true;
    }
    if (outcome.status === "failed") {
      return false;
    }
    if (outcome.status === "program-timeout") {
      const of = program?.label ? ` of ${program.label}` : "";
      console.error(
        `astgen: the TypeScript 6 program${of} was not built within ${TYPE_PROGRAM_BUDGET_MS} ms (ASTGEN_TYPE_PROGRAM_TIMEOUT_MS); writing ASTs without types.`
      );
      record({
        reason: "program-wall-time",
        limit_ms: TYPE_PROGRAM_BUDGET_MS,
        files: remaining.length
      });
      // types stay on for the run's records (file_error); only the type collection is skipped
      await processFilesInline(
        remaining,
        { ...options, typesGivenUp: true },
        undefined
      );
      return true;
    }
    // file-timeout: the file's AST is written before its types are collected
    console.error(
      `astgen: typing ${outcome.file} took longer than ${TYPE_FILE_BUDGET_MS} ms (ASTGEN_TYPE_FILE_TIMEOUT_MS); it has no types.`
    );
    record({
      reason: "file-wall-time",
      file: outcome.file,
      limit_ms: TYPE_FILE_BUDGET_MS
    });
    remaining = remaining.slice(remaining.indexOf(outcome.file) + 1);
  }
  return true;
};

/**
 * Decide how many worker threads to use for the type-generation phase.
 * The TypeScript checker is single-threaded and CPU-bound, so real speedups
 * only come from running independent programs on separate threads. Each worker
 * builds its own full program (needed for cross-file type resolution).
 *
 * IMPORTANT: parallelism is OPT-IN. When files are sharded across workers,
 * TypeScript's per-program type-id assignment order changes, which reorders the
 * members of a small number of inferred union types (e.g. `A | B` -> `B | A`;
 * semantically identical, textually different). To keep the default output
 * byte-identical for downstream consumers, workers are only used when
 * ASTGEN_TYPE_WORKERS is set explicitly. Set it to the desired worker count
 * (e.g. number of cores) to trade that cosmetic reordering for speed; "auto"
 * derives the count from the available CPUs. Unset or 1 => single-threaded.
 */
const resolveTypeWorkerCount = (fileCount) => {
  const envValue = process.env.ASTGEN_TYPE_WORKERS;
  if (envValue === undefined || envValue === "") {
    return 1;
  }
  if (envValue.toLowerCase() === "auto") {
    let cores = 1;
    try {
      cores =
        typeof availableParallelism === "function"
          ? availableParallelism()
          : cpus().length;
    } catch (e) {
      cores = 1;
    }
    const autoCount = Math.max(cores - 1, 1);
    return Math.min(autoCount, Math.max(1, fileCount));
  }
  const requested = Number.parseInt(envValue, 10);
  if (!Number.isFinite(requested) || requested < 1) {
    return 1;
  }
  return Math.min(requested, Math.max(1, fileCount));
};

/**
 * Run the type-generation phase across worker threads. Files are sharded
 * round-robin so heavy files spread across workers. Each worker builds its own
 * program over `projectFiles`; the per-file AST and type set are identical to
 * the single-threaded path, except that a small number of inferred union types
 * may have their members printed in a different order (see resolveTypeWorkerCount).
 * Returns true only if every worker completed cleanly; on any failure the
 * caller falls back to inline processing (writes are idempotent, so
 * re-processing is safe).
 */
const runTypeGenerationInWorkers = (
  srcFiles,
  projectFiles,
  options,
  workerCount,
  program
) => {
  const shards = Array.from({ length: workerCount }, () => []);
  srcFiles.forEach((file, index) => shards[index % workerCount].push(file));
  return Promise.all(
    shards.map((shard, index) =>
      shard.length === 0
        ? Promise.resolve(true)
        : runSupervisedTypeWorker(shard, projectFiles, options, index, program)
    )
  ).then((results) => results.every(Boolean));
};

// The type phase: with native types (the default, or ASTGEN_TYPES=native) the type map comes
// from parsa, run once for the project, and this process only parses (Babel). Set once the native
// phase has written the .typemap files, so that collectSeenTypesForFile does not type anything a
// second time.
let nativeTypesWritten = false;

/**
 * The native type phase. Returns true when the native binary produced the type maps. On any problem
 * (no binary, a failing run) it reports once and returns false, and the caller carries on with the
 * TypeScript 6 path, so the user gets types either way. A run that asked for ts6, by environment or
 * because ASTGEN_TYPES holds an unknown value, never starts the binary. Every run with types on
 * appends one manifest record saying which engine was asked for, by whom, and which ran.
 */
const runNativeTypePhase = async (options) => {
  const warnOnce = (message) => console.error(`astgen: ${message}`);
  const { engine: requested, requestedBy } = requestedEngine(
    process.env,
    warnOnce
  );
  const writeRecord = (engine, fallbackReason, extra = {}) => {
    try {
      writeManifestRecord(
        options.output,
        typesRecord({
          engine,
          requested,
          requestedBy,
          fallbackReason,
          version: ASTGEN_VERSION,
          ...extra
        })
      );
    } catch (err) {
      console.error("astgen: cannot write the manifest:", err?.message);
    }
  };
  if (requested !== "native") {
    writeRecord("ts6");
    return false;
  }
  const found = findNativeBinary({
    env: process.env,
    astgenDir: onDiskDir(import.meta.url),
    excludeRoot: options.src
  });
  let outcome;
  if (found.error) {
    outcome = { ok: false, reason: found.error };
  } else {
    outcome = await runNativeTypes({
      bin: found.path,
      src: options.src,
      output: options.output,
      type: options.type,
      env: process.env,
      onFile: (rel, dest) => console.log("Converted types for", rel, "to", dest)
    });
  }
  writeRecord(
    outcome.ok ? "native" : "ts6",
    outcome.ok ? undefined : outcome.reason,
    {
      bin: found.path,
      report: outcome.report,
      files: outcome.files
    }
  );
  if (!outcome.ok) {
    warnOnce(
      requestedBy === "env"
        ? `ASTGEN_TYPES=native: ${outcome.reason}; falling back to TypeScript 6 for types.`
        : `${outcome.reason}; using TypeScript 6 for types.`
    );
    return false;
  }
  for (const w of outcome.report?.warnings ?? []) {
    console.error(`astgen: native types: warning: ${w}`);
  }
  for (const d of outcome.report?.diagnostics ?? []) {
    console.error(
      `astgen: native types: ${d.file}: ${d.reason}${d.detail ? ` (${d.detail})` : ""}`
    );
  }
  nativeTypesWritten = true;
  return true;
};

/** An input that cannot be read; main reports its message and exits non-zero. */
class InputError extends Error {}

/**
 * Runs the file discovery for `src`. Discovery throws when the input itself cannot be resolved or
 * read (a missing path, a file where a directory is expected, a directory without permission);
 * that ends the run with a message instead of an empty output.
 */
const discoverInput = async (discover, src) => {
  try {
    return await discover();
  } catch (err) {
    throw new InputError(
      `astgen: cannot read the input directory ${src}: ${err?.message || err}`
    );
  }
};

/**
 * Generate AST for JavaScript or TypeScript
 */
const createJSAst = async (options) => {
  const discovered = await discoverInput(
    () => getAllSrcJSAndTSFiles(options.src),
    options.src
  );
  try {
    let srcFiles = [...discovered].sort();

    if (!options.tsTypes) {
      await processFilesInline(srcFiles, options, undefined);
      return;
    }

    const projectFiles = !shouldIncludeNodeModulesBundles
      ? srcFiles.filter((file) => !file.includes("node_modules"))
      : srcFiles;
    const typeProjects = findTypeProjects(projectFiles, options.src);
    // Compute the program root names from the parsed tsconfig without building
    // a program on the main thread, then expand the output file set to match.
    const tscConfig = createTscProgramConfig(projectFiles, options.src, {
      configPath: typeProjects.rootConfigPath
    });
    srcFiles = expandSrcFilesWithRootNames(
      srcFiles,
      tscConfig?.rootNames,
      options.src
    );

    if (await runNativeTypePhase(options)) {
      // Babel parses the same files as on the TypeScript 6 path; the native binary has written the
      // type maps (see test-fixtures/astgen-native-types-regression.js for the file sets).
      await processFilesInline(srcFiles, options, undefined);
      return;
    }

    // A nested project with its own configuration (juice-shop's frontend/) is typed by a program
    // of its own. The groups run one after another, so no more programs are alive at once than
    // with one group.
    const groups = partitionTypeGroups(
      srcFiles,
      projectFiles,
      typeProjects,
      options.src
    );
    for (const { files, projectFiles: groupProjectFiles, program } of groups) {
      const workerCount = resolveTypeWorkerCount(files.length);
      if (workerCount > 1) {
        const ranInParallel = await runTypeGenerationInWorkers(
          files,
          groupProjectFiles,
          options,
          workerCount,
          program
        );
        if (ranInParallel) {
          continue;
        }
        console.error(
          "Falling back to single-threaded type generation after worker failure."
        );
      }

      // one worker over every file, in order, builds the same program the inline path would, so
      // the output is the same; the worker is there so that the budgets can stop it
      if (
        await runSupervisedTypeWorker(
          files,
          groupProjectFiles,
          options,
          0,
          program
        )
      ) {
        continue;
      }
      console.error(
        "Falling back to inline type generation, without its budgets, after a worker failure."
      );
      const ts = createTsc(
        groupProjectFiles,
        program?.src ?? options.src,
        program
      );
      await processFilesInline(files, options, ts);
    }
  } catch (err) {
    console.error(err);
  }
};

// The heap a file's AST needs, from its length in bytes. Babel's AST of a minified bundle, the
// densest case, takes about 125 bytes of heap per byte of source and the write's marks about 50
// more (a 10 MB bundle: 1.3 GB for the AST).
const AST_HEAP_BYTES_PER_SOURCE_BYTE = 180;
const MB = 1024 * 1024;

// Bun has no heap limit of the kind Node has: the figure it reports grows with the heap, and
// --max-old-space-size does not apply to an executable. An executable therefore budgets what a
// Node process gets by default on a large machine, 4 GB or half the memory if that is less.
const EXECUTABLE_HEAP_BUDGET = Math.min(4096 * MB, totalmem() / 2);

// Whether a file's AST is too large for the heap this process has left: past 60 percent of it,
// the parse and the write run in a child process of their own.
const needsLargeAstHeap = (bytes) => {
  let available = EXECUTABLE_HEAP_BUDGET;
  if (!IS_EXECUTABLE) {
    const { heap_size_limit, used_heap_size } = getHeapStatistics();
    available = heap_size_limit - used_heap_size;
  }
  return bytes * AST_HEAP_BYTES_PER_SOURCE_BYTE > 0.6 * available;
};

// The heap for that child: half again the estimate plus room for the parser, never less than
// this process has and never more than three quarters of the machine's memory, unless
// ASTGEN_LARGE_FILE_HEAP_MB names a figure.
const largeAstHeapMb = (bytes) => {
  const fromEnv = positiveMsFromEnv("ASTGEN_LARGE_FILE_HEAP_MB", 0);
  if (fromEnv > 0) {
    return fromEnv;
  }
  const wanted =
    Math.ceil((bytes * AST_HEAP_BYTES_PER_SOURCE_BYTE * 1.5) / MB) + 512;
  const current = Math.ceil(getHeapStatistics().heap_size_limit / MB);
  const ceiling = Math.floor((totalmem() * 0.75) / MB);
  return Math.max(current, Math.min(wanted, ceiling));
};

// Parse a file and write its AST in a child process with a larger heap. A file whose AST still
// does not fit ends that child, not astgen, and the caller records it as a file error. An
// executable starts itself again (see LARGE_FILE_FLAG); its heap takes no limit, so there the
// child is what keeps a file that exhausts memory from ending the run.
const writeAstInLargeHeap = (file, bytes, options) => {
  const heapMb = IS_EXECUTABLE ? undefined : largeAstHeapMb(bytes);
  console.error(
    `astgen: ${file} is ${Math.round(bytes / MB)} MB; parsing it in a process ${heapMb ? `with ${heapMb} MB of heap (ASTGEN_LARGE_FILE_HEAP_MB)` : "of its own"}.`
  );
  const job = JSON.stringify({
    file,
    type: options.type,
    src: options.src,
    output: options.output
  });
  const child = spawnSync(
    process.execPath,
    IS_EXECUTABLE
      ? [LARGE_FILE_FLAG, job]
      : [
          `--max-old-space-size=${heapMb}`,
          join(
            dirname(fileURLToPath(import.meta.url)),
            "lib",
            "largeFileAst.js"
          ),
          job
        ],
    {
      encoding: "utf8",
      env: { ...process.env, ATOM_PARENT_PID: String(process.pid) },
      stdio: ["ignore", "inherit", "pipe"],
      maxBuffer: 16 * MB
    }
  );
  if (child.status !== 0) {
    const stderr = child.stderr || "";
    if (heapMb && /heap out of memory/i.test(stderr)) {
      throw new Error(
        `the AST did not fit in ${heapMb} MB of heap; set ASTGEN_LARGE_FILE_HEAP_MB to allow more`
      );
    }
    throw new Error(
      `the large-file process ended with ${child.signal || `status ${child.status}`}: ${stderr.trim().split("\n").slice(-3).join(" ")}`
    );
  }
};

/**
 * The work of the large-file child process.
 *
 * @param {string} job JSON with the file, the project type and the input and output directories
 */
const writeLargeFileAst = (job) => {
  const { file, type, src, output } = JSON.parse(job);
  writeAstFile(file, fileToJsAst(file, type), { src, output });
};

const processFile = (file, options, ts) => {
  try {
    const bytes = statSync(file).size;
    if (needsLargeAstHeap(bytes)) {
      writeAstInLargeHeap(file, bytes, options);
    } else {
      const ast = fileToJsAst(file, options.type, ts);
      writeAstFile(file, ast, options);
    }

    const seenTypes = collectSeenTypesForFile(file, ts, options);
    if (seenTypes && seenTypes.size > 0) {
      writeTypesFile(file, seenTypes, options);
    }
  } catch (err) {
    console.error("Failure:", file, err?.message);
    // a file that yields nothing is part of the run's record, not only a line on stderr: the
    // manifest (written on runs with types on) says which file failed and why
    if (options.tsTypes) {
      try {
        writeManifestRecord(options.output, {
          kind: "file_error",
          file,
          reason: String(err?.message || err).slice(0, 500)
        });
      } catch {
        // a manifest that cannot be written must not turn a parse failure into a crash
      }
    }
  }
};

/**
 * Generate AST for .vue files
 */
const createVueAst = async (options) => {
  const srcFiles = await discoverInput(
    () => getAllFiles(options.src, ".vue"),
    options.src
  );
  for (const file of srcFiles) {
    try {
      const ast = toVueAst(file);
      if (ast) {
        writeAstFile(file, ast, options);
      }
    } catch (err) {
      console.error(file, err.message);
    }
  }
};

/**
 * Deal with cyclic reference in json
 */
// An object reached a second time is left out: Babel shares `Position` and `SourceLocation`
// objects and attached comments between nodes, and a later reference to one is written as
// nothing. One replacer serves one file. It marks each object it has seen with a symbol of its
// own instead of keeping a set: a set of every object in a large AST costs about twice the heap
// (on a 3 MB minified bundle, 4.6 million objects took 290 MB in a WeakSet and 151 MB as marks),
// and nothing reads the AST after it is written. An object that cannot take a property goes to a
// small set instead.
const getCircularReplacer = () => {
  const seenMark = Symbol("astgen-seen");
  const sealedSeen = new WeakSet();
  return (key, value) => {
    // Babel 8 emits BigIntLiteral/`extra.value` as a native bigint, which
    // JSON.stringify cannot serialize. Emit it as a string, which also matches
    // the Babel 7 shape (BigIntLiteral.value was already a string there).
    if (typeof value === "bigint") {
      return value.toString();
    }
    if (typeof value === "object" && value !== null) {
      if (Object.isExtensible(value)) {
        if (value[seenMark]) {
          return;
        }
        value[seenMark] = true;
      } else {
        if (sealedSeen.has(value)) {
          return;
        }
        sealedSeen.add(value);
      }
    }
    return value;
  };
};

/**
 * Write AST data to a json file
 */
const writeAstFile = (file, ast, options) => {
  const relativePath = relative(options.src, file);
  const outAstFile = join(options.output, relativePath + ".json");
  const data = {
    fullName: file,
    relativeName: relativePath,
    ast: ast
  };
  // a file rewritten before parsing: its offsets index the rewritten text
  if (ast?.loweredSource !== undefined) {
    data.source = ast.loweredSource;
    delete ast.loweredSource;
  }
  // a Vue single-file component: which parse candidate produced this AST
  // (see docs/OUTPUT_FORMATS.md for the candidate order)
  if (ast?.sfcCandidate !== undefined) {
    data.sfcCandidate = ast.sfcCandidate;
    delete ast.sfcCandidate;
  }
  mkdirSync(dirname(outAstFile), { recursive: true });
  // streamed, because the JSON of a large file's AST is longer than V8's largest string
  writeJsonStream(outAstFile, data, getCircularReplacer());
  console.log("Converted AST for", relativePath, "to", outAstFile);
};

const writeTypesFile = (file, seenTypes, options) => {
  const relativePath = relative(options.src, file);
  const outTypeFile = join(options.output, relativePath + ".typemap");
  mkdirSync(dirname(outTypeFile), { recursive: true });
  writeFileSync(
    outTypeFile,
    JSON.stringify(Object.fromEntries(seenTypes), undefined, undefined)
  );
  console.log("Converted types for", relativePath, "to", outTypeFile);
};

const createXAst = async (options) => {
  const src_dir = options.src;
  try {
    accessSync(src_dir, constants.R_OK);
  } catch (err) {
    console.error(src_dir, "is invalid");
    process.exit(1);
  }
  if (
    existsSync(join(src_dir, "package.json")) ||
    existsSync(join(src_dir, "rush.json"))
  ) {
    return await createJSAst(options);
  }
  console.error(src_dir, "unknown project type");
  process.exit(1);
};

/**
 * Method to start the ast generation process
 *
 * @args options CLI arguments
 */
const start = async (options) => {
  let { type } = options;
  if (!type) {
    type = "";
  }
  type = type.toLowerCase();
  switch (type) {
    case "nodejs":
    case "js":
    case "javascript":
    case "typescript":
    case "ts":
    case "flow":
      return await createJSAst(options);
    case "vue":
      return await createVueAst(options);
    default:
      return await createXAst(options);
  }
};

async function main(argvs) {
  const args = parseCliArgs(argvs);

  if (args.help) {
    console.log(HELP_TEXT);
    process.exit(0);
  }

  if (args.version) {
    console.log(ASTGEN_VERSION);
    process.exit(0);
  }

  try {
    if (args.output === "ast_out") {
      args.output = join(args.src, args.output);
    }
    await start(args);
  } catch (e) {
    console.error(e instanceof InputError ? e.message : e);
    process.exit(1);
  }
}

/**
 * Type-generation worker entry point. Runs in a worker thread spawned by
 * runTypeGenerationInWorkers: builds its own TypeScript program over the full
 * project file set and processes only its assigned shard, so cross-file type
 * resolution is identical to the single-threaded path. `program`, when set,
 * names the project the program is built for (see partitionTypeGroups).
 */
const runTypeGenWorker = async ({
  shard,
  projectFiles,
  options,
  announce,
  program
}) => {
  try {
    const ts = createTsc(projectFiles, program?.src ?? options.src, program);
    await processFilesInline(
      shard,
      options,
      ts,
      announce ? (file) => parentPort?.postMessage({ file }) : undefined
    );
    parentPort?.postMessage({ done: true });
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
};

export {
  buildVueParseCandidates,
  vueGeometryPreserved,
  fileToJsAst,
  writeAstFile,
  getCircularReplacer,
  makeBabelOptions,
  babelParserOptions,
  writeLargeFileAst
};

/** Runs the command line of astgen. */
export function runCli() {
  exitWithSupervisor();
  if (IS_EXECUTABLE && process.argv[2] === LARGE_FILE_FLAG) {
    writeLargeFileAst(process.argv[3]);
  } else {
    main(process.argv);
  }
}

// Only run when invoked directly, not when imported by tests (the regression
// suites import `buildVueParseCandidates` to check candidate geometry). The
// type-generation worker re-imports this file, so the thread check stays in
// front.
if (isMainThread && isEntryModule(import.meta.url, import.meta.main)) {
  runCli();
} else if (workerData?.kind === "astgen-typegen") {
  runTypeGenWorker(workerData);
}
