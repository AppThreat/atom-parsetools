// The tools run under Node, under Bun and as one Bun executable (`bun compile`). An executable
// serves its modules from a virtual root that no other process can read and that holds no
// symlinks, so two questions have their own answers there: whether a module is the one the user
// started, and where the files of the package are on disk.

import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// `/$bunfs/root/` on POSIX, `B:\~BUN\root\` on Windows, as a path or as a file URL.
const EMBEDDED_ROOT =
  /^(?:file:\/\/\/?)?(?:\/?\$bunfs|[a-z](?::|%3a)[\\/](?:~|%7e)bun)[\\/]/i;

/**
 * First argument with which the executable starts itself to parse one large file. It takes the
 * place of running lib/largeFileAst.js, because an executable cannot run a script.
 */
export const LARGE_FILE_FLAG = "--atom-parsetools-large-file";

/**
 * Whether a module URL or path is inside a Bun executable.
 *
 * @param {string} moduleUrl `import.meta.url` of a module
 * @returns {boolean}
 */
export function isEmbeddedUrl(moduleUrl) {
  return EMBEDDED_ROOT.test(moduleUrl);
}

/** Whether this process is a Bun executable. */
export const IS_EXECUTABLE = isEmbeddedUrl(import.meta.url);

/**
 * The directory that holds the real file of the executable, so that a symlink to it (astgen,
 * rbastgen) finds the files shipped beside the target.
 *
 * @param {string} [execPath] path of the executable
 * @returns {string}
 */
export function executableDir(execPath = process.execPath) {
  return dirname(realpathSync(execPath));
}

/**
 * The directory on disk that holds the files a module expects beside itself: its own directory
 * under Node and Bun, and in an executable the same place below the directory of the
 * executable. Other programs (ruby, php, the Scala compiler) read these files.
 *
 * @param {string} moduleUrl `import.meta.url` of the module
 * @param {string} [packageDir] directory of the module relative to the package root
 * @param {string} [execPath] path of the executable
 * @returns {string}
 */
export function onDiskDir(moduleUrl, packageDir = "", execPath) {
  return isEmbeddedUrl(moduleUrl)
    ? join(executableDir(execPath), packageDir)
    : dirname(fileURLToPath(moduleUrl));
}

/**
 * What the user started, when this executable was unpacked from a single file by the stub of
 * caxa: the name it was started by, which can be a symlink, and the path of the file with symlinks
 * resolved. The stub starts `app/main` under that name, and gives the two in CAXA_ARGV0 and
 * CAXA_EXECUTABLE.
 *
 * Every program that a caxa application starts inherits the variables, and cdxgen is one that
 * starts these tools. They are therefore believed only when CAXA_APP_DIR, which the stub sets with
 * them, is the directory this executable runs from.
 *
 * @param {Object} [env] environment of the process
 * @param {string} [execPath] path of the executable
 * @returns {(string|undefined)[]}
 */
export function standaloneNames(
  env = process.env,
  execPath = process.execPath
) {
  const { CAXA_APP_DIR: appDir, CAXA_ARGV0: name, CAXA_EXECUTABLE: file } = env;
  if (!appDir) {
    return [];
  }
  try {
    const own = realpathSync.native(dirname(execPath));
    return realpathSync.native(join(appDir, "app")) === own ? [name, file] : [];
  } catch {
    return [];
  }
}

/**
 * Where the build embeds the standard library declarations of TypeScript 6, relative to the
 * package root.
 */
export const TYPESCRIPT_LIB = "node_modules/@typescript/old/lib";

const swapCase = (path) =>
  path.replace(/\p{L}/gu, (c) =>
    c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()
  );

/**
 * Corrects TypeScript's view of the system inside an executable. TypeScript asks two questions
 * about its own file, and the executable answers both with the path on the build machine: where
 * the standard library is, which would be read from that path whenever something exists there,
 * and whether file names are case sensitive, which is wrong on macOS once the build tree is gone.
 *
 * @param {{ getExecutingFilePath: () => string, useCaseSensitiveFileNames: boolean }} system
 *   `ts.sys`
 */
export function adaptTypeScriptSystem(system) {
  const own = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    TYPESCRIPT_LIB,
    "typescript.js"
  );
  system.getExecutingFilePath = () => own;
  system.useCaseSensitiveFileNames =
    process.platform !== "win32" && !existsSync(swapCase(process.execPath));
}

/**
 * Whether a module is the script that was started, as opposed to one that was imported.
 *
 * Under Node and Bun the two paths are compared with their symlinks resolved, because a global
 * install starts the tool through a symlink. `import.meta.main` is not used there, since not
 * every Node release this package supports has it. An executable has no such paths on disk, and
 * Bun's `import.meta.main` answers instead.
 *
 * @param {string} moduleUrl `import.meta.url` of the module
 * @param {boolean|undefined} importMetaMain `import.meta.main` of the module
 * @param {string|undefined} [script] the path the runtime was asked to run
 * @returns {boolean}
 */
export function isEntryModule(
  moduleUrl,
  importMetaMain,
  script = process.argv[1]
) {
  if (isEmbeddedUrl(moduleUrl)) {
    return importMetaMain === true;
  }
  if (!script) {
    return false;
  }
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
