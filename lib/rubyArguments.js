import process from "node:process";

/**
 * The arguments with forward slashes in the input and output paths, on Windows only. ruby_ast_gen
 * searches the input with Dir.glob, where a backslash escapes the character after it, so a Windows
 * path matched nothing and the run ended successfully without a syntax tree. Other values, such as
 * the exclude pattern, are regular expressions and keep their backslashes.
 *
 * @param {string[]} argvs arguments forwarded to ruby_ast_gen
 * @param {boolean} [isWindows]
 * @returns {string[]}
 */
export function rubyPathArguments(
  argvs,
  isWindows = process.platform === "win32"
) {
  if (!isWindows) {
    return argvs;
  }
  const options = ["-i", "--input", "-o", "--output"];
  return argvs.map((arg, i) =>
    options.includes(argvs[i - 1]) ||
    options.some((option) => arg.startsWith(`${option}=`))
      ? arg.replaceAll("\\", "/")
      : arg
  );
}
