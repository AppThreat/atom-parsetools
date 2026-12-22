import { realpathSync } from "node:fs";
import process from "node:process";

/**
 * A Windows path the way Dir.glob of Ruby reports the files below it: with forward slashes, since
 * a backslash escapes the character after it, and with the names spelled as they are on disk.
 * Ruby answers `C:/Users/RUNNER~1` and `c:/users/me` with the long name in its own case.
 *
 * @param {string} path
 * @param {(path: string) => string} realpath
 * @returns {string}
 */
function globPath(path, realpath) {
  let spelled = path;
  try {
    const real = realpath(path);
    // Another directory, reached through a junction or a mapped drive, keeps the path as given.
    if (/~\d/.test(path) || real.toLowerCase() === path.toLowerCase()) {
      spelled = real;
    }
  } catch {
    // The path does not exist; the generator reports that.
  }
  return spelled.replaceAll("\\", "/");
}

/**
 * The arguments for ruby_ast_gen, on Windows with the input and output paths rewritten. It finds
 * the input files with Dir.glob and cuts the input path off each result, so another spelling of
 * the path matched nothing, or excluded every file, and the run ended successfully without a
 * syntax tree. Other values, such as the exclude pattern, keep their backslashes.
 *
 * @param {string[]} argvs arguments forwarded to ruby_ast_gen
 * @param {boolean} [isWindows]
 * @param {(path: string) => string} [realpath]
 * @returns {string[]}
 */
export function rubyPathArguments(
  argvs,
  isWindows = process.platform === "win32",
  realpath = realpathSync.native
) {
  if (!isWindows) {
    return argvs;
  }
  const options = ["-i", "--input", "-o", "--output"];
  return argvs.map((arg, i) => {
    if (options.includes(argvs[i - 1])) {
      return globPath(arg, realpath);
    }
    const option = options.find((name) => arg.startsWith(`${name}=`));
    return option
      ? `${option}=${globPath(arg.slice(option.length + 1), realpath)}`
      : arg;
  });
}
