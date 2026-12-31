#!/usr/bin/env node
// Every tool of the package behind one entry, the one a Bun executable is built from. The tool is
// named by the file name the executable was started under (a link or a copy called astgen,
// phpastgen, rbastgen or scalasem), else by the first argument. Only the chosen tool is loaded.

import { basename } from "node:path";
import process from "node:process";

import {
  IS_EXECUTABLE,
  isEntryModule,
  LARGE_FILE_FLAG,
  standaloneFile
} from "./lib/executable.js";

// The specifiers are literals, so that the executable includes every tool.
const TOOLS = {
  astgen: async () => (await import("./astgen.js")).runCli(),
  phpastgen: async () => (await import("./phpastgen.js")).runCli(),
  // these two run as soon as they are imported
  rbastgen: () => import("./rbastgen.js"),
  scalasem: () => import("./scalasem.js")
};

export const USAGE = `usage: parsetools <tool> [arguments]

tools: ${Object.keys(TOOLS).join(", ")}

Pass the name of the tool as the first argument. A copy or a hard link of the executable that
has the name of a tool runs that tool without it; a symlink may not.`;

const toolName = (path) => {
  const name = basename(path || "").replace(/\.exe$/i, "");
  const key = process.platform === "win32" ? name.toLowerCase() : name;
  return Object.hasOwn(TOOLS, key) ? key : undefined;
};

/**
 * Which tool a command line asks for.
 *
 * @param {(string|undefined)[]} invokedAs paths the program was started under, the preferred
 *   one first
 * @param {string[]} args arguments of the program
 * @returns {{ tool: string, args: string[] }|undefined} the tool and the arguments it receives
 */
export function selectTool(invokedAs, args) {
  for (const path of invokedAs) {
    const tool = toolName(path);
    if (tool) {
      return { tool, args };
    }
  }
  const [first, ...rest] = args;
  return Object.hasOwn(TOOLS, first) ? { tool: first, args: rest } : undefined;
}

async function run() {
  const args = process.argv.slice(2);
  // astgen starting its own executable again, see writeAstInLargeHeap
  if (IS_EXECUTABLE && args[0] === LARGE_FILE_FLAG) {
    await TOOLS.astgen();
    return;
  }
  // An executable sees the invoked name in argv0 (a symlink) or in its own path (a copy). In a
  // single file packed by caxa both name the unpacked program, and the file itself is asked; its
  // path has symlinks resolved, so there only a copy or a hard link names a tool. Run as a
  // script, the tool is named by the first argument: the package's bin entries are the tools'
  // own scripts.
  const invokedAs = IS_EXECUTABLE
    ? [process.argv0, process.execPath, standaloneFile()]
    : [];
  const selected = selectTool(invokedAs, args);
  if (!selected) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  // the tools read their arguments from process.argv
  process.argv.splice(2, args.length, ...selected.args);
  await TOOLS[selected.tool]();
}

if (isEntryModule(import.meta.url, import.meta.main)) {
  await run();
}
