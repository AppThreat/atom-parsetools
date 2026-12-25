// The script of a `.vue` or `.svelte` file is typed at its own place in the
// project: imports resolve from the component's directory with the project's
// options and packages, under TypeScript 6 and, when a binary is built, under
// TypeScript 7 (`parsa`).

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = dirname(here);
const exe = process.platform === "win32" ? ".exe" : "";
const builtBinary = join(repo, "parsa", "_deps", "bin", `parsa${exe}`);
const root = mkdtempSync(join(tmpdir(), "astgen-sfc-project-"));

const component = (body) =>
  `<template><p/></template>\n<script setup lang="ts">\n${body}</script>\n`;
const fakePackage = (name, dts) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({
    name,
    version: "1.0.0",
    types: "index.d.ts"
  }),
  [`node_modules/${name}/index.d.ts`]: dts
});

const files = {
  "package.json": '{"name":"sfc","type":"module"}',
  "tsconfig.json": JSON.stringify({
    compilerOptions: { strict: true, paths: { "@/*": ["./src/*"] } },
    include: ["src"]
  }),
  ...fakePackage(
    "vue",
    "export interface RealRef<T> { real: T }\nexport declare function ref<T>(v: T): RealRef<T>;\n"
  ),
  ...fakePackage(
    "vue-router",
    "export interface Router { push(to: string): void }\nexport declare function useRouter(): Router;\n"
  ),
  "src/globals.d.ts": "declare const APP_NAME: string;\n",
  "src/cache.ts":
    "export class Cache { set(k: string) {} }\nexport function makeCache(): Cache { return new Cache(); }\n",
  "src/App.vue": component(
    "import { ref } from 'vue';\nimport { useRouter } from 'vue-router';\nimport { makeCache } from './cache';\n" +
      "const cache = makeCache();\nconst router = useRouter();\nconst count = ref(1);\n" +
      "const props = defineProps<{ a: number }>();\nconst title = APP_NAME;\n"
  ),
  "src/Alias.vue": component(
    "import { makeCache } from '@/cache';\nconst aliased = makeCache();\n"
  ),
  "src/Store.svelte":
    "<script lang=\"ts\">\nimport { writable } from 'svelte/store';\nimport { makeCache } from './cache';\n" +
    "const store = writable(1);\nconst held = makeCache();\nconst n = $state(1);\n</script>\n",
  // no import or export: its declarations must not meet another component's
  "src/A.vue": component("const value = 1;\n"),
  "src/B.vue": "<script>const value = 'b';</script>\n",
  "src/First.vue":
    "<script lang=\"ts\">\nimport Second from './Second.vue';\nimport { makeCache } from './cache';\n" +
    "export const first = makeCache();\nexport default { components: { Second } };\n</script>\n",
  "src/Second.vue":
    "<script lang=\"ts\">\nimport { first } from './First.vue';\nexport const second = first;\n" +
    "export default { name: 'Second' };\n</script>\n",
  "src/Taken.vue": component(
    "import { makeCache } from './cache';\nconst alone = makeCache();\nconst one = 1;\n"
  ),
  "src/Taken.vue.ts": "export const fromDisk = 1;\n"
};

const project = join(root, "project");
for (const [name, content] of Object.entries(files)) {
  mkdirSync(dirname(join(project, name)), { recursive: true });
  writeFileSync(join(project, name), content);
}

const listing = () => readdirSync(project, { recursive: true }).sort();

const run = (env) => {
  const out = mkdtempSync(join(root, "out-"));
  const before = listing();
  const result = spawnSync(
    process.execPath,
    [join(repo, "astgen.js"), "-i", project, "-o", out, "-t", "ts"],
    { env: { ...process.env, ...env }, encoding: "utf8", timeout: 110000 }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(listing(), before, "the project was written to");
  return out;
};

const check = (out, engine) => {
  const typeOf = (file, marker) => {
    const map = JSON.parse(
      readFileSync(join(out, `src/${file}.typemap`), "utf8")
    );
    return map[files[`src/${file}`].indexOf(marker)];
  };
  const expect = (file, marker, pattern) =>
    assert.match(
      typeOf(file, marker) ?? "",
      pattern,
      `${engine}: ${file} at ${marker}`
    );
  expect("App.vue", "cache = makeCache", /Cache$/);
  expect("App.vue", "router = useRouter", /Router$/);
  expect("App.vue", "count = ref", /RealRef<number>$/);
  expect("App.vue", "props = defineProps", /^\{ a: number; \}$/);
  expect("App.vue", "title = APP_NAME", /^string$/);
  expect("Alias.vue", "aliased", /Cache$/);
  // svelte is not installed: the shim stands in for it
  expect("Store.svelte", "store = writable", /Writable<number>|set\(value/);
  expect("Store.svelte", "held", /Cache$/);
  expect("Store.svelte", "n = $state", /^number$/);
  expect("A.vue", "value = 1", /^number$/);
  expect("B.vue", "value = 'b'", /^string$/);
  expect("Second.vue", "second = first", /Cache$/);
  expect("Taken.vue", "one = 1", /^number$/);
  assert.equal(typeOf("Taken.vue", "alone = makeCache"), undefined, engine);
};

let failures = 0;
const engines = [["ts6", { ASTGEN_TYPES: "ts6" }]];
if (existsSync(builtBinary)) {
  engines.push([
    "native",
    { ASTGEN_TYPES: "native", ASTGEN_NATIVE_BIN: builtBinary }
  ]);
} else if (process.env.ASTGEN_NATIVE_REQUIRED) {
  engines.push(["native", { ASTGEN_NATIVE_BIN: builtBinary }]);
} else {
  console.log(`skip - native (no binary at ${builtBinary})`);
}
for (const [engine, env] of engines) {
  try {
    check(run(env), engine);
    console.log(`ok - ${engine}: components are typed with their project`);
  } catch (err) {
    failures++;
    console.error(
      `not ok - ${engine}: components are typed with their project\n${err.stack}`
    );
  }
}
rmSync(root, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
