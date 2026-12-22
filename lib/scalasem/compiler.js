// Compiler resolution: the TASTy header names the exact compiler that wrote a file, and that
// is the compiler whose inspector reads it. The jars come from the build first, then from the
// local Coursier and Maven caches, and only when installs are allowed from a throwaway sbt
// project. The debug printer is never used: it crashes on TASTy newer than the compiler.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import process from "node:process";

import { onDiskDir } from "../executable.js";
import {
  PATH_LIST_SEPARATOR,
  javaCommand,
  readHead,
  run,
  runSbt,
  scratchDir
} from "./util.js";

const TASTY_MAGIC = Buffer.from([0x5c, 0xa1, 0xab, 0x1f]);
// The Scala compiler reads this file, so in an executable it is shipped beside it.
const HELPER_SOURCE = join(
  onDiskDir(import.meta.url, join("lib", "scalasem")),
  "inspector",
  "ScalasemInspector.scala"
);

/**
 * Read one TASTy natural number: big endian base 128, the last byte has the high bit set.
 *
 * @param {Buffer} buf File head
 * @param {number} offset Read position
 * @returns {[number, number]} Value and the position after it
 */
function tastyNat(buf, offset) {
  let value = 0;
  let i = offset;
  while (i < buf.length) {
    const byte = buf[i];
    value = value * 128 + (byte & 0x7f);
    i += 1;
    if (byte & 0x80) {
      return [value, i];
    }
  }
  return [value, i];
}

/**
 * Read the header of a `.tasty` file: the TASTy version triplet and the tooling string that
 * names the compiler release, for example `Scala 3.3.7`.
 *
 * @param {string} file TASTy file
 * @returns {{ major: number, minor: number, experimental: number, toolVersion?: string }|undefined}
 */
export function readTastyHeader(file) {
  const head = readHead(file, 96);
  if (!head || !head.subarray(0, 4).equals(TASTY_MAGIC)) {
    return undefined;
  }
  const [major, afterMajor] = tastyNat(head, 4);
  const [minor, afterMinor] = tastyNat(head, afterMajor);
  const [experimental, afterExperimental] = tastyNat(head, afterMinor);
  const result = { major, minor, experimental };
  if (afterExperimental + 1 < head.length) {
    const [length, stringStart] = tastyNat(head, afterExperimental);
    if (length > 0 && stringStart + length <= head.length) {
      const tooling = head
        .subarray(stringStart, stringStart + length)
        .toString("utf-8");
      const version = /^Scala ([0-9][0-9A-Za-z.\w-]*)$/.exec(tooling)?.[1];
      if (version) {
        result.toolVersion = version;
      }
    }
  }
  return result;
}

/**
 * Local artifact caches, most specific first. Coursier caches keep one directory per
 * repository (`https/repo1.maven.org/maven2/...`); a Maven local repository is the layout itself.
 *
 * @returns {{ root: string, layout: "coursier"|"maven" }[]}
 */
function cacheRoots() {
  const roots = [];
  const home = homedir();
  if (process.env.COURSIER_CACHE) {
    roots.push(process.env.COURSIER_CACHE);
  }
  if (process.platform === "darwin") {
    roots.push(join(home, "Library", "Caches", "Coursier", "v1"));
  } else if (process.platform === "win32") {
    roots.push(
      join(
        process.env.LOCALAPPDATA || join(home, "AppData", "Local"),
        "Coursier",
        "Cache",
        "v1"
      )
    );
  } else {
    roots.push(join(home, ".cache", "coursier", "v1"));
  }
  return [
    ...roots.map((root) => ({ root, layout: "coursier" })),
    { root: join(home, ".m2", "repository"), layout: "maven" }
  ];
}

/**
 * Locate an artifact in the caches by its repository relative path, for example
 * `org/scala-lang/scala3-compiler_3/3.3.7`.
 *
 * @param {string} relPath Repository path without the version
 * @param {string[]} versions Acceptable versions, first hit wins
 * @returns {string|undefined} Jar path
 */
function cachedArtifact(relPath, versions) {
  for (const cache of cacheRoots()) {
    const root = cache.root;
    for (const repo of repoPrefixes(cache)) {
      for (const version of versions) {
        const artifact = relPath.split("/").pop();
        const jar = join(
          root,
          ...repo,
          ...relPath.split("/"),
          version,
          `${artifact}-${version}.jar`
        );
        if (existsSync(jar)) {
          return jar;
        }
      }
    }
  }
  return undefined;
}

/**
 * Locate the POM of an artifact in the caches, which sits beside its jar in every
 * repository layout this package searches.
 *
 * @param {string} relPath Repository path without the version
 * @param {string} version Exact version
 * @returns {string|undefined} POM path
 */
function cachedPom(relPath, version) {
  for (const cache of cacheRoots()) {
    for (const repo of repoPrefixes(cache)) {
      const artifact = relPath.split("/").pop();
      const pom = join(
        cache.root,
        ...repo,
        ...relPath.split("/"),
        version,
        `${artifact}-${version}.pom`
      );
      if (existsSync(pom)) {
        return pom;
      }
    }
  }
  return undefined;
}

function repoPrefixes({ root, layout }) {
  if (layout === "maven") {
    return [[]];
  }
  // The default repository prefix of a Coursier cache for Maven Central.
  const prefixes = [["https", "repo1.maven.org", "maven2"]];
  try {
    const protocols = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    for (const protocol of protocols) {
      for (const host of readdirSync(join(root, protocol), {
        withFileTypes: true
      })) {
        if (!host.isDirectory()) {
          continue;
        }
        if (host.name === "repo1.maven.org") {
          continue;
        }
        // The repository path under a host varies: `maven2` for Central mirrors, `maven`,
        // `nexus`, `repository` and friends for the rest. The directories under the host
        // name the bases, one level deep; a base that is itself a group directory only
        // adds a lookup that finds nothing.
        for (const base of readdirSync(join(root, protocol, host.name), {
          withFileTypes: true
        })) {
          if (base.isDirectory()) {
            prefixes.push([protocol, host.name, base.name]);
          }
        }
      }
    }
  } catch (_err) {
    // cache without the usual layout
  }
  return prefixes;
}

/**
 * The full compiler toolchain for a Scala 3 version, from the build or the caches.
 *
 * @param {Object} module Module inventory entry
 * @param {Object} opts `{ installDeps }`
 * @returns {{ compilerJars: string[], libraryJars: string[], inspectorJar?: string, version: string, source: string }|undefined}
 */
export function resolveToolchain(module, opts = {}) {
  const version = module.scalaVersion;
  if (!version || !version.startsWith("3.")) {
    return undefined;
  }
  if (module.compilerJars?.length) {
    return {
      compilerJars: module.compilerJars,
      libraryJars: module.libraryJars?.length
        ? module.libraryJars
        : module.compilerJars.filter((p) =>
            /scala3-library_3|^scala-library-2/.test(basename(p))
          ),
      // Mill and Maven builds do not resolve the tasty inspector, so the caches fill the gap.
      inspectorJar:
        module.inspectorJar ||
        module.compilerJars.find((p) =>
          basename(p).startsWith("scala3-tasty-inspector")
        ) ||
        cachedArtifact("org/scala-lang/scala3-tasty-inspector_3", [version]) ||
        (opts.installDeps !== false ? fetchInspector(version) : undefined),
      version,
      source: module.buildTool || "cache"
    };
  }
  let toolchain = toolchainFromCaches(version);
  if (!toolchain?.inspectorJar && opts.installDeps !== false) {
    // The throwaway project resolves the inspector together with the compiler, its runtime
    // classpath and the library it depends on, so a cache that held none of them is complete
    // afterwards.
    const fetched = fetchInspector(version);
    toolchain = toolchainFromCaches(version);
    if (toolchain && !toolchain.inspectorJar) {
      toolchain.inspectorJar = fetched;
    }
  }
  return toolchain;
}

/** The text of the first `<name>` element of a fragment, without nested elements. */
function pomElement(text, name) {
  return new RegExp(`<${name}>([^<]*)</${name}>`).exec(text)?.[1]?.trim();
}

/**
 * The project coordinates, properties, managed versions and direct dependencies of a POM, as
 * far as the toolchain resolution needs them. A `${name}` that only a parent POM defines stays
 * unresolved, which makes the resolution incomplete rather than wrong.
 *
 * @param {string} text POM content
 * @returns {{ groupId?: string, version?: string, properties: Object, managed: Object<string, string>, dependencies: Object[] }}
 */
function readPom(text) {
  const withoutManagement = text.replace(
    /<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g,
    ""
  );
  const parent = /<parent>([\s\S]*?)<\/parent>/.exec(text)?.[1];
  // The coordinates of the project come after its parent block, whose own coordinates would
  // otherwise answer first.
  const head = pomElement(
    withoutManagement.replace(/<parent>[\s\S]*?<\/parent>/, ""),
    "groupId"
  );
  const properties = {};
  const propertiesBlock = /<properties>([\s\S]*?)<\/properties>/.exec(
    text
  )?.[1];
  for (const match of (propertiesBlock || "").matchAll(
    /<([A-Za-z0-9_.-]+)>([^<]*)<\/\1>/g
  )) {
    properties[match[1]] = match[2].trim();
  }
  const managed = {};
  for (const block of text.matchAll(
    /<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g
  )) {
    for (const match of block[0].matchAll(
      /<dependency>([\s\S]*?)<\/dependency>/g
    )) {
      const group = pomElement(match[1], "groupId");
      const artifact = pomElement(match[1], "artifactId");
      const version = pomElement(match[1], "version");
      if (group && artifact && version) {
        managed[`${group}:${artifact}`] = version;
      }
    }
  }
  const dependencies = [];
  for (const match of withoutManagement.matchAll(
    /<dependency>([\s\S]*?)<\/dependency>/g
  )) {
    const entry = match[1];
    const exclusions = [];
    for (const excluded of entry.matchAll(
      /<exclusion>([\s\S]*?)<\/exclusion>/g
    )) {
      exclusions.push({
        groupId: pomElement(excluded[1], "groupId"),
        artifactId: pomElement(excluded[1], "artifactId")
      });
    }
    dependencies.push({
      groupId: pomElement(entry, "groupId"),
      artifactId: pomElement(entry, "artifactId"),
      version: pomElement(entry, "version"),
      scope: pomElement(entry, "scope"),
      optional: pomElement(entry, "optional") === "true",
      classifier: pomElement(entry, "classifier"),
      exclusions
    });
  }
  return {
    groupId: head || pomElement(parent || "", "groupId"),
    version:
      pomElement(
        withoutManagement.replace(/<parent>[\s\S]*?<\/parent>/, ""),
        "version"
      ) || pomElement(parent || "", "version"),
    properties,
    managed,
    dependencies,
    parent: parent
      ? {
          groupId: pomElement(parent, "groupId"),
          artifactId: pomElement(parent, "artifactId"),
          version: pomElement(parent, "version")
        }
      : undefined
  };
}

/**
 * Resolve the `${name}` references of a POM value against the properties of its project and
 * its parent chain.
 */
function pomPropertyValue(value, poms) {
  return (value || "").replace(
    /\$\{([^}]+)\}/g,
    (_match, name) =>
      poms.find((pom) => pom.properties[name] !== undefined)?.properties[
        name
      ] ??
      (name === "project.version"
        ? poms[0].version
        : name === "project.groupId"
          ? poms[0].groupId
          : undefined) ??
      ""
  );
}

/**
 * Whether an exclusion of `g:a`, or a wildcard over it, covers the dependency.
 */
function isExcluded(exclusions, group, artifact) {
  return exclusions.some(
    (exclusion) =>
      (exclusion.groupId === group || exclusion.groupId === "*") &&
      (exclusion.artifactId === artifact || exclusion.artifactId === "*")
  );
}

/**
 * The jars of a POM's compile and runtime dependencies, resolved transitively from the local
 * caches the way Maven resolves them: the nearest declaration of an artifact wins, optional
 * and test or provided dependencies stay out, and the exclusions declared along the path to a
 * dependency remove it and its subtree. A dependency whose jar the caches do not hold leaves
 * the resolution incomplete, which the caller makes up through the sbt resolved classpath.
 *
 * @param {string} relPath Repository path of the artifact, for example `org/scala-lang/scala3-compiler_3`
 * @param {string} version Exact version of the artifact
 * @returns {{ jars: Object[], complete: boolean }|undefined} undefined when the caches hold no POM
 */
function pomRuntimeJars(relPath, version) {
  const pomFile = cachedPom(relPath, version);
  if (!pomFile) {
    return undefined;
  }
  const jars = new Map();
  let complete = true;
  // Breadth first, so the nearest declaration of an artifact is met first and decides its
  // version; the farther declarations are ignored whole, subtree included.
  const queue = [{ relPath, version, excluded: [], chain: [], depth: 0 }];
  // A dependency cycle in a well formed POM resolves to the artifacts it already named, and
  // the bound keeps a peculiar repository POM from walking without end.
  for (let visited = 0; queue.length && visited < 512; visited++) {
    const {
      relPath: current,
      version: currentVersion,
      excluded,
      chain,
      depth
    } = queue.shift();
    if (depth > 16) {
      continue;
    }
    const pomLocation = cachedPom(current, currentVersion);
    if (!pomLocation) {
      // A jar without its POM is a leaf: nothing more is knowable structurally.
      continue;
    }
    const pom = readPom(readFileSync(pomLocation, "utf-8"));
    const nextChain = [
      {
        properties: pom.properties,
        version: pom.version,
        groupId: pom.groupId
      },
      ...chain
    ];
    for (const dependency of pom.dependencies) {
      const group = pomPropertyValue(dependency.groupId, [pom, ...chain]);
      const artifact = pomPropertyValue(dependency.artifactId, [pom, ...chain]);
      if (
        dependency.optional ||
        dependency.classifier ||
        dependency.scope === "test" ||
        dependency.scope === "provided" ||
        dependency.scope === "system" ||
        isExcluded(excluded, group, artifact) ||
        jars.has(`${group}:${artifact}`)
      ) {
        continue;
      }
      const rawVersion =
        pomPropertyValue(dependency.version, [pom, ...chain]) ||
        pomPropertyValue(pom.managed[`${group}:${artifact}`], [pom, ...chain]);
      if (!rawVersion || !/^\d/.test(rawVersion)) {
        complete = false;
        continue;
      }
      const dependencyPath = `${group.split(".").join("/")}/${artifact}`;
      const jar = cachedArtifact(dependencyPath, [rawVersion]);
      if (!jar) {
        complete = false;
        continue;
      }
      jars.set(`${group}:${artifact}`, {
        jar,
        group,
        artifact,
        version: rawVersion
      });
      queue.push({
        relPath: dependencyPath,
        version: rawVersion,
        excluded: [...excluded, ...dependency.exclusions],
        chain: nextChain,
        depth: depth + 1
      });
    }
  }
  return { jars: [...jars.values()], complete };
}

/** The compiler, library and inspector jars of one Scala 3 release from the local caches. */
function toolchainFromCaches(version) {
  const compilerJars = [];
  // The compiler, its interfaces and tasty-core share the release version.
  for (const relPath of [
    "org/scala-lang/scala3-compiler_3",
    "org/scala-lang/scala3-interfaces",
    "org/scala-lang/tasty-core_3"
  ]) {
    const jar = cachedArtifact(relPath, [version]);
    if (jar) {
      compilerJars.push(jar);
    }
  }
  // The rest of the compiler's runtime classpath comes from its own POM, whatever shape the
  // release gives it: the shaded assembler of the older releases, the upstream ASM artifacts
  // of the newer ones. Nothing is fetched for a POM the caches cannot fully satisfy: the jars
  // it did resolve stay, the two artifacts every release has shared fill in their own
  // coordinates, and a helper that still cannot compile reports the class it missed.
  const pom = pomRuntimeJars("org/scala-lang/scala3-compiler_3", version);
  const toolchainArtifacts = new Set([
    "org.scala-lang:scala3-compiler_3",
    "org.scala-lang:scala3-interfaces",
    "org.scala-lang:tasty-core_3",
    "org.scala-lang:scala3-library_3",
    "org.scala-lang:scala-library"
  ]);
  const claimed = new Set();
  for (const dependency of pom?.jars || []) {
    const coordinate = `${dependency.group}:${dependency.artifact}`;
    if (toolchainArtifacts.has(coordinate) || claimed.has(coordinate)) {
      continue;
    }
    claimed.add(coordinate);
    if (!compilerJars.includes(dependency.jar)) {
      compilerJars.push(dependency.jar);
    }
  }
  if (!pom?.complete) {
    // The assembler and the sbt bridge version independently of the release.
    const shared = [
      ["org/scala-lang/modules/scala-asm", "org.scala-lang.modules:scala-asm"],
      ["org/scala-sbt/compiler-interface", "org.scala-sbt:compiler-interface"]
    ];
    for (const [relPath, coordinate] of shared) {
      if (claimed.has(coordinate)) {
        continue;
      }
      const jar = cachedArtifact(relPath, [version]) || newestCached(relPath);
      if (jar) {
        claimed.add(coordinate);
        compilerJars.push(jar);
      }
    }
  }
  const libraryJars = [];
  const scala3Library = cachedArtifact("org/scala-lang/scala3-library_3", [
    version
  ]);
  if (scala3Library && isRealJar(scala3Library)) {
    // Before the congruent library switch, `scala3-library_3` holds the classes and the
    // Scala 2 library of the matching 2.13 line completes them.
    libraryJars.push(scala3Library);
    const scala2 = newestCached("org/scala-lang/scala-library", "2.13.0");
    if (scala2) {
      libraryJars.push(scala2);
    }
  } else {
    // Since the switch, `scala3-library_3` is an empty redirect and the classes live in the
    // artifact named like the Scala 2 library.
    const congruent = cachedArtifact("org/scala-lang/scala-library", [version]);
    if (congruent) {
      libraryJars.push(congruent);
    }
  }
  if (!compilerJars.length || !libraryJars.length) {
    return undefined;
  }
  const inspectorJar = cachedArtifact(
    "org/scala-lang/scala3-tasty-inspector_3",
    [version]
  );
  return { compilerJars, libraryJars, inspectorJar, version, source: "cache" };
}

function isRealJar(file) {
  try {
    return statSync(file).size > 1024;
  } catch (_err) {
    return false;
  }
}

/**
 * Compare dotted versions, epoch and pre release qualifiers included.
 *
 * @param {string} a First version
 * @param {string} b Second version
 * @returns {number} Negative when a is older
 */
function compareVersions(a, b) {
  const key = (v) =>
    v.split(/[.-]/).map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  const left = key(a);
  const right = key(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const l = left[i];
    const r = right[i];
    if (l === r) {
      continue;
    }
    if (l === undefined) {
      return -1;
    }
    if (r === undefined) {
      return 1;
    }
    if (typeof l !== typeof r) {
      return typeof l === "number" ? -1 : 1;
    }
    return l < r ? -1 : 1;
  }
  return 0;
}

/**
 * The newest cached version of an artifact that is at least `minimum`.
 *
 * @param {string} relPath Repository path of the artifact
 * @param {string} [minimum] Minimum acceptable version
 * @returns {string|undefined} Jar path
 */
function newestCached(relPath, minimum) {
  let best;
  for (const cache of cacheRoots()) {
    for (const repo of repoPrefixes(cache)) {
      const artifactDir = join(cache.root, ...repo, ...relPath.split("/"));
      if (!existsSync(artifactDir)) {
        continue;
      }
      const artifact = relPath.split("/").pop();
      for (const version of readdirSync(artifactDir, { withFileTypes: true })) {
        if (!version.isDirectory() || !/^\d/.test(version.name)) {
          continue;
        }
        if (minimum && compareVersions(version.name, minimum) < 0) {
          continue;
        }
        if (minimum?.startsWith("2.13") && !version.name.startsWith("2.13")) {
          continue;
        }
        const jar = join(
          artifactDir,
          version.name,
          `${artifact}-${version.name}.jar`
        );
        if (!isRealJar(jar)) {
          continue;
        }
        if (!best || compareVersions(version.name, best.version) > 0) {
          best = { version: version.name, jar };
        }
      }
    }
  }
  return best?.jar;
}

// One lookup per Scala version and run, and a Maven Central that could not be reached is not
// asked again, so a build with many modules waits for the network once at most.
const pluginVersions = new Map();
const unreachableCentrals = new Set();

const CENTRAL_URLS = [
  "https://repo1.maven.org/maven2",
  "https://repo.maven.apache.org/maven2"
];

/**
 * The Maven Central base URL to ask: MAVEN_CENTRAL_URL when set, otherwise the mirror a
 * Coursier mirror file (COURSIER_MIRRORS) gives Central, which is where sbt and Mill resolve
 * the plugin from, otherwise Central itself.
 *
 * @param {Object} env Environment
 * @returns {string} Base URL ending in a slash
 */
export function mavenCentralBase(env = process.env) {
  const base =
    env.MAVEN_CENTRAL_URL ||
    coursierCentralMirror(env.COURSIER_MIRRORS) ||
    CENTRAL_URLS[0];
  return base.replace(/\/?$/, "/");
}

/**
 * The mirror a Coursier mirror file sets for Maven Central. Each mirror is a `<name>.from` list
 * of repository URLs, separated by semicolons, and a `<name>.to` URL.
 *
 * @param {string} file Path of the mirror file
 * @returns {string|undefined} Mirror URL
 */
function coursierCentralMirror(file) {
  if (!file) {
    return undefined;
  }
  let text;
  try {
    text = readFileSync(file, "utf-8");
  } catch (_err) {
    return undefined;
  }
  const props = new Map();
  for (const line of text.split(/\r?\n/)) {
    const entry = line.trim();
    const eq = entry.indexOf("=");
    if (eq > 0 && !entry.startsWith("#") && !entry.startsWith("!")) {
      props.set(entry.slice(0, eq).trim(), entry.slice(eq + 1).trim());
    }
  }
  for (const [key, from] of props) {
    if (!key.endsWith(".from")) {
      continue;
    }
    const to = props.get(`${key.slice(0, -".from".length)}.to`);
    const coversCentral = from
      .split(";")
      .some((url) => CENTRAL_URLS.includes(url.trim().replace(/\/+$/, "")));
    if (coversCentral && /^https?:\/\//.test(to || "")) {
      return to;
    }
  }
  return undefined;
}

/**
 * The semanticdb-scalac release to compile a Scala 2 version with: the newest one the local
 * caches hold for that exact Scala version, or, when installs are allowed, the release Maven
 * Central lists for it. A plugin built for another Scala version cannot load, so there is no
 * fallback.
 *
 * @param {string} scalaVersion Exact Scala 2 version
 * @param {Object} opts `{ installDeps }`
 * @returns {Promise<string|undefined>} Plugin version
 */
export function semanticdbPluginVersion(scalaVersion, opts = {}) {
  if (!/^2\.1[0-3]\.\d+$/.test(scalaVersion || "")) {
    return Promise.resolve(undefined);
  }
  const key = `${scalaVersion}:${opts.installDeps !== false}`;
  if (!pluginVersions.has(key)) {
    pluginVersions.set(key, lookupPluginVersion(scalaVersion, opts));
  }
  return pluginVersions.get(key);
}

async function lookupPluginVersion(scalaVersion, opts) {
  const relPath = `org/scalameta/semanticdb-scalac_${scalaVersion}`;
  const cached = newestCached(relPath);
  if (cached) {
    return basename(dirname(cached));
  }
  const central = mavenCentralBase();
  if (opts.installDeps === false || unreachableCentrals.has(central)) {
    return undefined;
  }
  try {
    const res = await fetch(`${central}${relPath}/maven-metadata.xml`, {
      signal: AbortSignal.timeout(20000)
    });
    if (!res.ok) {
      return undefined;
    }
    const release = /<release>([^<]+)<\/release>/.exec(await res.text())?.[1];
    return /^\d+\.\d+\.\d+$/.test(release || "") ? release : undefined;
  } catch (_err) {
    unreachableCentrals.add(central);
    return undefined;
  }
}

/**
 * The semanticdb-scalac jar the local caches hold for an exact Scala 2 version.
 *
 * @param {string} scalaVersion Exact Scala 2 version
 * @returns {string|undefined} Jar path
 */
export function semanticdbPluginJar(scalaVersion) {
  if (!/^2\.1[0-3]\.\d+$/.test(scalaVersion || "")) {
    return undefined;
  }
  return newestCached(`org/scalameta/semanticdb-scalac_${scalaVersion}`);
}

/**
 * Fetch the tasty inspector jar with a throwaway sbt project. Only called when installs are
 * allowed.
 */
function fetchInspector(version) {
  if (!/^3\.[0-9A-Za-z.-]+$/.test(version)) {
    return undefined;
  }
  let tmp;
  try {
    tmp = scratchDir("scalasem-inspector-");
    writeFileSync(
      join(tmp, "build.sbt"),
      `ThisBuild / scalaVersion := "${version}"\nlibraryDependencies += "org.scala-lang" %% "scala3-tasty-inspector" % "${version}"\n`
    );
    mkdirSync(join(tmp, "project"), { recursive: true });
    writeFileSync(
      join(tmp, "project", "build.properties"),
      "sbt.version=1.10.11\n"
    );
    const sbt = process.env.SBT_CMD || "sbt";
    // A private global base keeps the user's global plugins, which may not resolve, out of
    // the throwaway build.
    const result = runSbt(
      sbt,
      [
        "-batch",
        "-no-colors",
        `-Dsbt.global.base=${join(tmp, "global")}`,
        "export Compile/dependencyClasspath"
      ],
      { cwd: tmp, timeout: 600000 }
    );
    // Windows ends the lines with \r\n, which would leave the last jar unmatched.
    const line = (result.stdout || "")
      .split(/\r?\n/)
      .find((l) => l.includes("scala3-tasty-inspector_3"));
    if (line) {
      const jar = line
        .split(PATH_LIST_SEPARATOR)
        .filter((p) => p.endsWith(".jar"))
        .find((p) => basename(p).startsWith("scala3-tasty-inspector_3"));
      if (jar && existsSync(jar)) {
        return jar;
      }
    }
    // The module falls back with a diagnostic, which cannot say why sbt failed.
    const output = `${result.stdout || ""}\n${result.stderr || ""}`.trim();
    console.error(
      `scalasem: sbt did not provide the tasty inspector ${version}: ${
        result.error?.message ||
        output.split(/\r?\n/).slice(-5).join("\n") ||
        `exit code ${result.status}`
      }`
    );
  } catch (_err) {
    // fetch failed, the module falls back with a diagnostic
  } finally {
    if (tmp) {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return undefined;
}

/**
 * Compile the inspector helper with the given toolchain, once per compiler version and helper
 * content, into a cache directory.
 *
 * @param {{ compilerJars: string[], libraryJars: string[], inspectorJar?: string, version: string }} toolchain
 * @returns {{ dir?: string, missingClass?: string }|undefined} The compiled helper directory,
 *   or the class the compiler could not load when the compile failed
 */
export function compileHelper(toolchain) {
  if (!toolchain.inspectorJar) {
    return undefined;
  }
  // A build may list the empty redirect jar the congruent library switch introduced; it
  // contributes nothing and only confuses the compiler, so it stays off every classpath.
  const jars = (list) => (list || []).filter((j) => isRealJar(j));
  const hash = createHash("sha256")
    .update(readFileSync(HELPER_SOURCE, "utf-8"))
    .update(toolchain.version)
    .digest("hex")
    .slice(0, 16);
  const outDir = join(
    helperCacheRoot(),
    `inspector-${toolchain.version}-${hash}`
  );
  if (existsSync(join(outDir, ".complete"))) {
    return { dir: outDir };
  }
  // Compile into a private directory and move it into place, so concurrent runs never see or
  // remove each other's half written output.
  const workDir = `${outDir}.${process.pid}.tmp`;
  try {
    rmSync(workDir, { recursive: true, force: true });
    mkdirSync(workDir, { recursive: true });
    const classpath = [
      ...new Set([...jars(toolchain.libraryJars), toolchain.inspectorJar])
    ].join(PATH_LIST_SEPARATOR);
    const toolchainClasspath = [
      ...new Set([
        ...jars(toolchain.compilerJars),
        ...jars(toolchain.libraryJars)
      ])
    ].join(PATH_LIST_SEPARATOR);
    const result = run(
      javaCommand(),
      [
        "-cp",
        toolchainClasspath,
        "dotty.tools.dotc.Main",
        "-classpath",
        classpath,
        "-d",
        workDir,
        HELPER_SOURCE
      ],
      { timeout: 600000 }
    );
    if (result.status !== 0) {
      const log = `${result.stderr || ""}\n${result.stdout || ""}`;
      console.error(log.split("\n").filter(Boolean).slice(-5).join("\n"));
      return { missingClass: missingClassOf(log) };
    }
    writeFileSync(join(workDir, ".complete"), toolchain.version);
    try {
      renameSync(workDir, outDir);
    } catch (_err) {
      // Another run finished first; its output is identical.
      if (!existsSync(join(outDir, ".complete"))) {
        return {};
      }
    }
    return { dir: outDir };
  } catch (_err) {
    return {};
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * The class a failed helper compile could not load, from the `ClassNotFoundException` or
 * `NoClassDefFoundError` the compiler names as the cause. The deepest cause in the log is the
 * class that was actually missing.
 *
 * @param {string} log Compiler output
 * @returns {string|undefined} Dotted class name
 */
function missingClassOf(log) {
  let missing;
  for (const line of log.split("\n")) {
    const cause =
      /(?:ClassNotFoundException|NoClassDefFoundError):[ \t]*(\S+)/.exec(line);
    if (cause) {
      missing = cause[1].replaceAll("/", ".");
    }
  }
  return missing;
}

/**
 * Where compiled helpers are kept: `SCALASEM_CACHE_DIR`, else `$XDG_CACHE_HOME/scalasem`, else
 * `~/.cache/scalasem`, and the system temporary directory when none of those is writable.
 *
 * @returns {string}
 */
/**
 * The directory scalasem keeps its compiled helpers and other build outputs in.
 *
 * @returns {string}
 */
export function scalasemCacheDir() {
  return helperCacheRoot();
}

function helperCacheRoot() {
  const candidates = [
    process.env.SCALASEM_CACHE_DIR,
    process.env.XDG_CACHE_HOME && join(process.env.XDG_CACHE_HOME, "scalasem"),
    join(homedir(), ".cache", "scalasem")
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      mkdirSync(candidate, { recursive: true });
      const probe = join(candidate, `.probe-${process.pid}`);
      writeFileSync(probe, "");
      rmSync(probe, { force: true });
      return candidate;
    } catch (_err) {
      // not writable, try the next one
    }
  }
  return join(tmpdir(), "scalasem");
}

/**
 * Run the helper over a batch of TASTy files and return its JSON lines.
 *
 * @param {{ compilerJars: string[], libraryJars: string[], inspectorJar?: string }} toolchain
 * @param {string} helperDir Directory holding the compiled helper
 * @param {string[]} classpath Dependency classpath entries
 * @param {string[]} tastyFiles TASTy files of the batch
 * @returns {string[]} JSON lines
 */
export function runInspector(toolchain, helperDir, classpath, tastyFiles) {
  const scratch = scratchDir("scalasem-cp-");
  const cpFile = join(scratch, "classpath.txt");
  // A zero length jar, which an interrupted download leaves behind, makes the compiler reject
  // every file of the batch.
  const usable = classpath.filter((entry) => {
    try {
      return !entry.endsWith(".jar") || statSync(entry).size > 0;
    } catch (_err) {
      return false;
    }
  });
  writeFileSync(cpFile, usable.join(PATH_LIST_SEPARATOR));
  const realJars = (list) => (list || []).filter((j) => isRealJar(j));
  const runClasspath = [
    ...new Set([
      ...realJars(toolchain.compilerJars),
      ...realJars(toolchain.libraryJars),
      toolchain.inspectorJar,
      helperDir
    ])
  ].join(PATH_LIST_SEPARATOR);
  const result = run(
    javaCommand(),
    [
      "-cp",
      runClasspath,
      "ScalasemInspector",
      `--classpath-file=${cpFile}`,
      ...tastyFiles
    ],
    { timeout: 1200000 }
  );
  rmSync(scratch, { recursive: true, force: true });
  if (result.error) {
    console.error(result.error.message);
    return [];
  }
  if (result.status !== 0) {
    const lines = (result.stderr || result.stdout || "")
      .split("\n")
      .filter(Boolean);
    console.error(lines.slice(0, 3).join("\n"));
  }
  return (result.stdout || "")
    .split("\n")
    .filter((l) => l.trim().startsWith("{"));
}
