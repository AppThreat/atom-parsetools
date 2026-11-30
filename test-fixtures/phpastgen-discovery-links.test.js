import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverFiles } from "../phpastgen.js";

// Discovery must not let a link carry files from another tree into the run. A link
// counts only when it resolves back under the input, a symlinked directory is never descended,
// and a dangling link is skipped without failing the walk.

const tempRoots = [];

function makeTempRoot() {
  const root = mkdtempSync(join(tmpdir(), "phpastgen-links-"));
  tempRoots.push(root);
  return root;
}

function write(root, relPath, contents = "<?php\n") {
  const full = join(root, relPath);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, contents);
  return full;
}

const sorted = (arr) => [...arr].sort();
const isWin = process.platform === "win32";

test.after(() => {
  for (const root of tempRoots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

test("a file link out of the input is not collected", { skip: isWin }, () => {
  const root = makeTempRoot();
  const input = join(root, "input");
  const keep = write(input, "app.php");
  write(root, "outside/secret.php");
  symlinkSync(join(root, "outside", "secret.php"), join(input, "helper.php"));
  const { included, excludedCount, skippedNonPhpCount } = discoverFiles(
    input,
    /^__never__/
  );
  assert.deepEqual(sorted(included), [keep], "only the real file is included");
  assert.equal(excludedCount, 0);
  assert.equal(skippedNonPhpCount, 0, "the outside file counts nowhere");
});

test("a link to a file inside the input is collected", { skip: isWin }, () => {
  const root = makeTempRoot();
  const input = join(root, "input");
  const keep = write(input, "src/app.php");
  write(input, "src/lib.php");
  symlinkSync(join(input, "src", "lib.php"), join(input, "alias.php"));
  const { included } = discoverFiles(input, /^__never__/);
  assert.ok(included.includes(keep), "the real file is included");
  assert.equal(
    included.filter((f) => f.endsWith("alias.php")).length,
    1,
    "the in-tree link is kept as a file of the input"
  );
});

test("a symlinked directory is never descended", { skip: isWin }, () => {
  const root = makeTempRoot();
  const input = join(root, "input");
  const keep = write(input, "src/app.php");
  // An in-tree link to a directory of the input, and a link out of the input: neither is walked.
  write(input, "lib/inner.php");
  symlinkSync(join(input, "lib"), join(input, "alias"));
  write(root, "outside/more.php");
  symlinkSync(join(root, "outside"), join(input, "shared"));
  const { included } = discoverFiles(input, /^__never__/);
  assert.deepEqual(
    sorted(included),
    sorted([keep, join(input, "lib", "inner.php")]),
    "the link targets are reached only through their real path"
  );
  assert.equal(
    included.filter((f) => f.includes("alias") || f.includes("shared")).length,
    0,
    "no file is reported under a symlinked directory name"
  );
});

test("a dangling link is skipped without throwing", { skip: isWin }, () => {
  const root = makeTempRoot();
  const input = join(root, "input");
  const keep = write(input, "app.php");
  symlinkSync(join(root, "nowhere.php"), join(input, "broken.php"));
  symlinkSync(join(root, "no-dir"), join(input, "broken-dir"));
  const { included, excludedCount, skippedNonPhpCount } = discoverFiles(
    input,
    /^__never__/
  );
  assert.deepEqual(sorted(included), [keep]);
  assert.equal(excludedCount, 0);
  assert.equal(skippedNonPhpCount, 0);
});

test("normal discovery is unchanged on a tree without links", () => {
  const root = makeTempRoot();
  const a = write(root, "src/a.php");
  const b = write(root, "src/nested/b.phtml");
  write(root, "tests/Skip.php");
  write(root, "src/notes.txt", "hi\n");
  write(root, "vendor/lib/V.php");
  const { included, excludedCount, skippedNonPhpCount } = discoverFiles(
    root,
    new RegExp("^(tests?|vendor|Tests?)")
  );
  assert.deepEqual(sorted(included), sorted([a, b]));
  assert.equal(excludedCount, 1);
  assert.equal(skippedNonPhpCount, 1);
});

test(
  "an input given as a link to a directory is walked",
  { skip: isWin },
  () => {
    const root = makeTempRoot();
    const real = join(root, "real");
    write(real, "app.php");
    write(real, "lib/inner.php");
    symlinkSync(real, join(root, "root-link"));
    const { included } = discoverFiles(join(root, "root-link"), /^$/);
    assert.deepEqual(sorted(included), [
      join(root, "root-link", "app.php"),
      join(root, "root-link", "lib", "inner.php")
    ]);
  }
);

test(
  "an input given as a link to a single file is parsed",
  { skip: isWin },
  () => {
    const root = makeTempRoot();
    const real = write(root, "real/app.php");
    symlinkSync(real, join(root, "app-link.php"));
    const { included } = discoverFiles(join(root, "app-link.php"), /^$/);
    assert.deepEqual(included, [join(root, "app-link.php")]);
  }
);

test(
  "a file link into a skipped vendor tree is not collected",
  { skip: isWin },
  () => {
    const root = makeTempRoot();
    const input = join(root, "input");
    const keep = write(input, "app.php");
    write(input, "vendor/pkg/lib.php");
    symlinkSync(join("vendor", "pkg", "lib.php"), join(input, "lib.php"));
    const { included } = discoverFiles(input, /^$/);
    assert.deepEqual(included, [keep]);
  }
);
