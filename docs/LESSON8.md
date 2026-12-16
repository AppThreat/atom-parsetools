# Lesson 8: Scala semantic slices

## Learning Objective

Run `scalasem` over a Play application, understand why it reads the compiler's TASTy output and SemanticDB instead of parsing source, and read the facts, tags and routes it extracts.

## Pre-requisites

```text
a JDK (JAVA_HOME), for scalasem's inspector helper
a build tool run for the project: sbt, mill, or Maven with the scala plugin
a Scala 3 project, or a Scala 2 project whose build can produce SemanticDB
```

`scala` and `scalac` on the `PATH` are not needed: scalasem never runs a compiler from the `PATH`. The project's build tool supplies the compiler and the module inventory; when the build output already contains `.tasty` files or SemanticDB, no build tool runs at all.

## Why TASTy and not source

Parsing Scala source with an external parser is a losing game: the language's grammar is entangled with its type system, macros, and given/using resolution. `scalasem` therefore reads what the compiler itself wrote. Scala 3 compilation emits `.tasty` files next to the class files, and a small helper built on the TASTy Inspector API reads them: definitions, calls, references and constants per file, with the compiler version every TASTy header records resolved first. The debug printer behind `scalac -print-tasty` is never used: it crashes on TASTy newer than the compiler that reads it, and one crash would end the whole batch. Scala 2 writes class files only, so its facts come from SemanticDB, which the build is asked for without touching a build file. What you get reflects what the compiler actually resolved, not what a foreign parser guessed.

```text
  source (.scala)
       |
       |  build tool  (skipped when .tasty / SemanticDB already exist)
       v
  .tasty ---------- TASTy inspector helper ----------+
  .scala   ------ SemanticDB ------------------------+
       |                                             |
       |                          definitions -> per-file defs
       |                          calls        -> calls with resolved targets
       |                          references   -> references and constants
       |                          routes file  -> config.routes
       v
  slices.json   (schema scalasem/2)
```

## Getting started

Use the official Play seed template (or any Play project you have; an existing build works as-is because compilation is skipped when `.tasty` files are present):

```shell
sbt new playframework/play-scala-seed.g8 --name=play-demo
cd play-demo
scalasem "$(pwd)" slices.json
```

The tool logs the build step (version selection from `build.sbt` or `SCALA_VERSION`, or the default `compile` command overridden by `SBT_COMPILE_COMMAND`), then the number of TASTy files read, and finally:

```text
Slices file slices.json created with N entries (X TASTy files read into Y sources).
```

Inspect the shape:

```shell
python3 -c "
import json
s = json.load(open('slices.json'))
print('config routes:', len(s.get('config', {}).get('routes', [])))
for key in list(s)[1:4]:
    print(key, '->', s[key].get('tags', []))
"
```

## Reading a slice

A v2 entry describes one source file. `definitions` lists what it declares, `calls` the calls with their resolved targets, `references` the references and constants it reads, and `module` and `platform` say which build module and platform the file belongs to. `factsSource` says where the facts came from (`tasty` or `semanticdb`), and `scope` the compiler scope that produced them. `tags` is the framework knowledge, derived from the types the compiler recorded:

| Tag                | Triggered by                                                        |
| ------------------ | ------------------------------------------------------------------- |
| `framework`        | any `play.api.` usage                                               |
| `framework-input`  | `play.api.data.Form`, `play.api.mvc.Request`, `play.twirl.api`      |
| `framework-output` | `play.twirl.api.Html`, `play.api.mvc.Result`, `play.api.mvc.Action` |
| `framework-route`  | `play.api.routing.`, `play.core.routing`, `router.RoutesPrefix`     |
| `database`         | `slick.sql.`, `slick.jdbc.`, `play.db.`                             |
| `generated`        | file lives under `target/`                                          |

A consumer grading attack surface reads these tags directly: `framework-input` marks where request data enters, `database` marks where it lands, and the routes table says which URLs reach which controller methods.

## The routes table

The reserved `config` entry holds the parsed Play `routes` file. Each verb line becomes `{method, pattern, controllerMethod}`. Comments are dropped, `/webjars` asset routes are dropped, and a `->` splat, which forwards every verb, is expanded into GET, PATCH, POST, DELETE, and PUT entries so reachability matching has concrete methods to work with. If your project has no routes file, `config.routes` is simply empty.

## Compile trouble

The compile step is a real build-tool run and fails the way builds fail; its stderr is printed. Two knobs help in CI: `SCALA_VERSION` skips the `build.sbt` version detection (the tool prefixes the command with `++<version>`), and `ATOM_TIMEOUT` bounds each subprocess. When the build succeeded but a slice entry is missing, the run report says which files were skipped and why: `tasty-unreadable` (no inspector for that compiler version, the file falls back to SemanticDB), `semanticdb-unavailable` (no build tool, none cached), or `semanticdb-missing` (the build ran without the SemanticDB compiler plugin).

## Where to go next

[Lesson 9](LESSON9.md) returns to the AST tools and shows how to consume their output from your own code.
