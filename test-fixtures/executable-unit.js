// The helper that tells a Bun executable from Node, and the dispatch of parsetools.js. The
// executable itself is built and compared with Node by executable-regression.js.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  adaptTypeScriptSystem,
  executableDir,
  IS_EXECUTABLE,
  isEmbeddedUrl,
  isEntryModule,
  onDiskDir,
  standaloneNames
} from "../lib/executable.js";
import { rubyPathArguments } from "../lib/rubyArguments.js";
import { findNativeBinary } from "../lib/typemap/native.mjs";
import { selectTool, USAGE } from "../parsetools.js";

const root = process.cwd();
const windows = process.platform === "win32";
const temp = realpathSync(mkdtempSync(join(tmpdir(), "executable-unit-")));

try {
  assert.equal(IS_EXECUTABLE, false);
  for (const url of [
    "file:///$bunfs/root/astgen.js",
    "/$bunfs/root/astgen.js",
    "file:///B:/~BUN/root/lib/executable.js",
    "file:///B:/%7EBUN/root/lib/executable.js",
    "B:\\~BUN\\root\\astgen.js"
  ]) {
    assert.ok(isEmbeddedUrl(url), url);
  }
  for (const url of [
    "file:///home/user/$bunfs/root/astgen.js",
    "file:///C:/work/~BUN/astgen.js",
    pathToFileURL(join(root, "astgen.js")).href
  ]) {
    assert.ok(!isEmbeddedUrl(url), url);
  }

  // the files of an executable are beside its real file, also when started through a link
  const install = join(temp, "install");
  mkdirSync(install);
  const binary = join(install, "parsetools");
  writeFileSync(binary, "");
  let execPath = binary;
  if (!windows) {
    execPath = join(temp, "astgen");
    symlinkSync(binary, execPath);
  }
  assert.equal(executableDir(execPath), install);
  const embedded = "file:///$bunfs/root/lib/scalasem/compiler.js";
  assert.equal(
    onDiskDir(embedded, join("lib", "scalasem"), execPath),
    join(install, "lib", "scalasem")
  );
  assert.equal(onDiskDir(embedded, "", execPath), install);
  const own = pathToFileURL(join(root, "rbastgen.js")).href;
  assert.equal(onDiskDir(own), root);

  // Node: the started script, through a link too; an executable: what Bun says
  const script = join(root, "phpastgen.js");
  const url = pathToFileURL(script).href;
  assert.equal(isEntryModule(url, undefined, script), true);
  assert.equal(isEntryModule(url, true, join(root, "astgen.js")), false);
  assert.equal(isEntryModule(url, undefined, undefined), false);
  if (!windows) {
    const link = join(temp, "phpastgen");
    symlinkSync(script, link);
    assert.equal(isEntryModule(url, undefined, link), true);
  }
  assert.equal(isEntryModule(embedded, true, "/$bunfs/root/x.js"), true);
  assert.equal(isEntryModule(embedded, false, "/$bunfs/root/x.js"), false);

  const system = {};
  adaptTypeScriptSystem(system);
  assert.ok(
    system.getExecutingFilePath().endsWith(join("old", "lib", "typescript.js"))
  );
  assert.equal(typeof system.useCaseSensitiveFileNames, "boolean");

  // dispatch: by the name first, else by the first argument
  assert.deepEqual(selectTool(["/x/astgen"], ["-i", "."]), {
    tool: "astgen",
    args: ["-i", "."]
  });
  assert.deepEqual(selectTool(["rbastgen.exe"], ["scalasem"]), {
    tool: "rbastgen",
    args: ["scalasem"]
  });
  assert.deepEqual(selectTool(["bun", "/x/scalasem.exe"], []), {
    tool: "scalasem",
    args: []
  });
  assert.deepEqual(selectTool(["/x/parsetools"], ["phpastgen", "--help"]), {
    tool: "phpastgen",
    args: ["--help"]
  });
  assert.equal(selectTool(["/x/parsetools"], []), undefined);
  assert.equal(selectTool(["/x/parsetools"], ["toString"]), undefined);
  assert.equal(selectTool(["/x/constructor"], ["--version"]), undefined);

  // a single file: the stub of caxa names it, and is believed only about its own program
  const unpacked = join(temp, "caxa", "apps", "id", "0");
  const other = join(temp, "caxa", "apps", "cdxgen", "0");
  for (const directory of [unpacked, other]) {
    mkdirSync(join(directory, "app"), { recursive: true });
  }
  const main = join(unpacked, "app", "main");
  const stub = (file, directory, name) =>
    standaloneNames(
      { CAXA_ARGV0: name, CAXA_EXECUTABLE: file, CAXA_APP_DIR: directory },
      main
    );
  assert.deepEqual(stub("/x/parsetools", unpacked, "astgen"), [
    "astgen",
    "/x/parsetools"
  ]);
  if (!windows) {
    symlinkSync(join(temp, "caxa"), join(temp, "linked"));
    assert.deepEqual(
      stub("/x/astgen", join(temp, "linked", "apps", "id", "0")),
      [undefined, "/x/astgen"]
    );
  }
  // inherited from another caxa program, or without a directory
  for (const directory of [other, join(temp, "missing"), undefined]) {
    assert.deepEqual(stub("/x/astgen", directory, "astgen"), []);
  }
  const started = (argv0, file, directory, args, name) =>
    selectTool([argv0, main, ...stub(file, directory, name)], args);
  // a symlink, which only the name shows, and a copy started through one of another name
  for (const [name, file] of [
    ["./astgen", "/x/parsetools"],
    ["/x/tools", "/x/astgen"]
  ]) {
    assert.deepEqual(started(main, file, unpacked, ["-i", "."], name), {
      tool: "astgen",
      args: ["-i", "."]
    });
  }
  assert.deepEqual(started(main, "/x/astgen", unpacked, ["-i", "."]), {
    tool: "astgen",
    args: ["-i", "."]
  });
  assert.deepEqual(
    started(main, "/x/parsetools-linux-amd64", unpacked, ["scalasem", "."]),
    { tool: "scalasem", args: ["."] }
  );
  assert.deepEqual(started(main, "/x/astgen", other, ["rbastgen"]), {
    tool: "rbastgen",
    args: []
  });
  assert.equal(started(main, "/x/astgen", other, []), undefined);
  assert.deepEqual(started("phpastgen", "/x/astgen", unpacked, []), {
    tool: "phpastgen",
    args: []
  });

  const entry = join(root, "parsetools.js");
  const parsetools = (args) =>
    spawnSync(process.execPath, [entry, ...args], { encoding: "utf-8" });
  for (const args of [[], ["nope"], ["--version"]]) {
    const usage = parsetools(args);
    assert.equal(usage.status, 1);
    assert.equal(usage.stderr.trim(), USAGE);
  }
  assert.equal(parsetools(["astgen", "--version"]).stdout.trim(), "4.9.0");
  assert.equal(parsetools(["phpastgen", "--version"]).stdout.trim(), "2.1.0");
  // exit codes pass through
  const missing = parsetools(["scalasem", join(temp, "missing")]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No such directory/);
  // an executable looks for parsa beside itself, never in a platform package: module
  // resolution would start from the scanned project there
  const name = windows ? "parsa.exe" : "parsa";
  const none = () => {
    throw new Error("the platform package was looked up");
  };
  const absent = findNativeBinary({
    env: { PATH: "" },
    astgenDir: install,
    executable: true
  });
  assert.match(absent.error, /beside the executable/);
  assert.doesNotMatch(absent.error, /@appthreat/);
  writeFileSync(join(install, name), "");
  chmodSync(join(install, name), 0o755);
  assert.deepEqual(
    findNativeBinary({
      env: { PATH: "" },
      astgenDir: install,
      executable: true,
      packaged: none
    }),
    { path: join(install, name) }
  );
  // Dir.glob of Ruby needs forward slashes and the names on disk; a pattern keeps its backslashes
  const onDisk = {
    "C:\\USERS~1\\b": "C:\\Users Long\\b",
    "c:\\users\\me": "C:\\Users\\Me",
    "J:\\link": "D:\\elsewhere"
  };
  const realpath = (path) => {
    assert.ok(onDisk[path], "ENOENT");
    return onDisk[path];
  };
  const forRuby = (...args) => rubyPathArguments(args, true, realpath);
  assert.deepEqual(forRuby("-i", "C:\\USERS~1\\b", "-e", "\\.rb$"), [
    "-i",
    "C:/Users Long/b",
    "-e",
    "\\.rb$"
  ]);
  assert.deepEqual(forRuby("--input=c:\\users\\me", "-o", "D:\\new"), [
    "--input=C:/Users/Me",
    "-o",
    "D:/new"
  ]);
  assert.deepEqual(forRuby("-i", "J:\\link"), ["-i", "J:/link"]);
  assert.deepEqual(rubyPathArguments(["-i", "a\\b"], false), ["-i", "a\\b"]);

  console.log("executable-unit: ok");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
