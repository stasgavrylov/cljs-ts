# cljs_ts

A ClojureScript-to-JavaScript and TypeScript declaration compiler written in [Blood](https://github.com/anomalyco/blood).

## Why

Compiling ClojureScript to JavaScript normally requires a JVM, Clojure, and `shadow-cljs`, and `shadow-cljs` has no built-in TypeScript declaration compiler. Teams consuming ClojureScript from TypeScript either maintain `.d.ts` files by hand or bolt a separate declaration generator onto a JVM build hook.

`cljs_ts` compiles `.cljs` and `.cljc` sources plus local Maven JARs into runnable CommonJS JavaScript, optional Source Map v3 files, and strict TypeScript `.d.ts` declarations from a single native binary with no JVM. Both emitters read one semantic IR, so exported names, function-versus-constant kinds, Malli schemas, and `.d.ts` signatures come from the same analysis pass.

## What it produces

Given a project with a `shadow-cljs.edn` (`:builds {:app {:entries [...]}}`), `cljs_ts` writes to `--out`:

- `cljs_rt.js`, the ClojureScript runtime for persistent collections, keywords, symbols, protocols, multimethods, and core functions
- `<module>.js`, one CommonJS module per reachable namespace
- `<module>.js.map`, Source Map v3 files with embedded `sourcesContent` and Base64 VLQ mappings (when `--source-map` is passed)
- `<entry>.d.ts`, strict TypeScript declarations for each entry namespace (zero explicit `any`, compatible with `strict: true` and `exactOptionalPropertyTypes: true`)
- `cljs.shared.d.ts` (configurable via `--shared-dts`), shared type aliases and opaque brand declarations reachable from entry modules
- `cljs-dts-modules.txt`, sorted manifest of emitted entry declaration modules
- `.cljs-ts-manifest.txt`, incremental build manifest used to skip unchanged file writes and remove stale `.js`, `.js.map`, and `.d.ts` outputs

## Install

### With `mise` (prebuilt binary, no Blood toolchain needed)

Prebuilt native binaries are published on [GitHub Releases](https://github.com/stasgavrylov/cljs-ts/releases) for macOS arm64 (`darwin-arm64`), macOS x86_64 (`darwin-x86_64`), Linux x86_64 (`linux-x86_64`), and Linux arm64 (`linux-arm64`).

Add `cljs_ts` to your project's `mise.toml`:

```toml
[tools]
"github:stasgavrylov/cljs-ts" = "latest"
```

Or install it globally from the terminal:

```bash
mise use -g github:stasgavrylov/cljs-ts@latest
cljs_ts --version
cljs_ts --skill
```

`cljs_ts --skill` prints the built-in project integration manual (`cljs_ts --skill schemas` prints the Malli schema authoring manual), so coding agents in another repository can set up `cljs_ts` without cloning this repo.

`mise`'s `github:` backend extracts release archives without running bundled install scripts. If you want `mise install` to print a short CLI overview automatically after installing `cljs_ts`, add `postinstall` to the tool entry in `mise.toml`:

```toml
[tools]
"github:stasgavrylov/cljs-ts" = { version = "latest", postinstall = "cljs_ts --help" }
```

### Build from source

Building `cljs_ts` from source requires:

- Blood toolchain (`blood 0.0.25` or compatible; requires Clang 16+ on macOS 15+ arm64, Linux x86-64-v3, or Linux arm64)
- Node.js (only needed to run compiled JavaScript or the `verify/` scripts, not to compile)
- Local Maven/gitlibs cache (`~/.m2/repository`, optionally overridden via `M2_REPO`, and `~/.gitlibs/libs`) when resolving third-party ClojureScript dependencies from `deps.edn` or a `.cp` file

Install Blood using the instructions in the [Blood repository](https://github.com/anomalyco/blood), then build:

```bash
git clone https://github.com/stasgavrylov/cljs-ts.git
cd cljs-ts

# Type-check, run unit tests, and lint
blood check
blood test
blood lint

# Build an optimized native binary
blood build --release --opt 3 -o ./cljs_ts
```

## Usage

```bash
# One-shot compile (defaults to --mode release)
./cljs_ts compile \
  --project /path/to/cljs-project \
  --out /path/to/output-dir \
  --source-map \
  --timings

# Incremental watch mode (defaults to --mode dev; keeps classpath/JARs and IRs warm in memory)
./cljs_ts watch \
  --project /path/to/cljs-project \
  --out /path/to/output-dir \
  --source-map
```

### CLI flags

| Flag | Default | Description |
|---|---|---|
| `--project DIR` | `.` | Project root containing `shadow-cljs.edn` (and optional `deps.edn`). Aliases: `--root`, `--worktree`. |
| `--build ID` | `:app` or sole build | Select a build from `:builds` in `shadow-cljs.edn`. Supports `:entries`, `:main`, `:init-fn`, `:exports`, `:exports-var`, `:modules`, and `:node-test` (which discovers matching test namespaces and emits `node-test-runner.js`). |
| `--mode MODE` | `release` (`dev` in `watch`) | Build mode (`release` or `dev`). Merges `:release` or `:dev` `:reader-features` and `:closure-defines` overlays from `shadow-cljs.edn`, sets default `goog.DEBUG` (`false` in `release`, `true` in `dev`), and sets `:shadow.build/mode` in macro `&env`. `.d.ts` emission stays enabled by default in both modes. |
| `--features LIST` | from build/mode | Comma-separated reader conditional features (for example, `cljs-dev` or `cljs-dev,cljs-test`), overriding `:reader-features` from `shadow-cljs.edn` and `cljs-ts.edn`. `:cljs` is always included. |
| `--define KEY=VAL` | from build/mode | Override a `:closure-defines` / `goog-define` value (for example, `goog.debug.LOGGING_ENABLED=true` or `acme.app/BANNER="dev"`). Repeatable. |
| `--entry NS` | none | Compile explicit entry namespace(s) instead of reading entries from a build target. Repeatable. |
| `--config FILE` | `<project>/cljs-ts.edn` | Load project extension config from `FILE` (merged over optional `:cljs-ts` in `shadow-cljs.edn`). |
| `--out DIR` | `./out` | Output directory for generated `.js`, `.js.map`, `.d.ts` (unless `--dts-out` is set), and manifests. Created if missing. |
| `--dts`, `--no-dts` | `--dts` | Enable or skip TypeScript `.d.ts` declaration emission. Passing `--no-dts` removes stale `.d.ts` and `cljs-dts-modules.txt` files tracked in `--out`. |
| `--dts-out DIR` | same as `--out` | Write `.d.ts` files and `cljs-dts-modules.txt` to a separate directory from `--out`. |
| `--cp FILE` | auto | Colon-separated classpath file (such as Clojure's `.cpcache/*.cp`). When omitted, `cljs_ts` picks the newest CLJS `.cp` file under `<project>/.cpcache/`, or resolves `<project>/deps.edn` or standalone `shadow-cljs.edn` (`:source-paths` and `:dependencies`) against `~/.m2/repository` and `~/.gitlibs/libs`. |
| `--shared-dts FILE` | `cljs.shared.d.ts` | Filename for the shared TypeScript declarations module. |
| `--opaque SCHEMA` | none | Mark a registered Malli schema keyword (such as `my.app/handle`) as an opaque branded TypeScript type. Repeatable. |
| `--readonly-dts` | off | Emit `readonly` arrays and `Readonly<...>` objects in `.d.ts` files. Also enabled when `CLJS_TS_READONLY=1` is set. |
| `--source-map`, `--no-source-map` | off | Enable or disable `<module>.js.map` Source Map v3 files and `//# sourceMappingURL=...` trailers. Disabling removes stale `.js.map` files tracked in `.cljs-ts-manifest.txt`. |
| `--timings` | off | Print namespace counts, written/skipped/stale file counts, and per-phase millisecond timings. |
| `--poll-ms MS` | `150` | Watch polling interval in milliseconds (`watch` subcommand only). |
| `--debounce-ms MS` | `50` | Debounce window in milliseconds for coalescing rapid saves (`watch` subcommand only). |
| `--max-cycles N` | unlimited | Exit cleanly after `N` rebuild cycles (`watch` subcommand only; `0` runs only the initial build). |
| `--skill [TOPIC]` | `integrate` | Top-level command (`cljs_ts --skill [integrate\|schemas]`). Print the built-in Markdown agent skill for project setup (`integrate`) or Malli schema authoring (`schemas`) and exit. |
| `--help`, `-h` | — | Print the CLI usage summary (including `compile` options and `--skill` topics) and exit. |
| `--version`, `-V` | — | Print the `cljs_ts` version and exit. |

### Running compiled output in Node

If `--out` is inside the target project (such as `<project>/target/cljs_dev`), Node resolves `<project>/node_modules` automatically. If `--out` is outside the project, set `NODE_PATH`:

```bash
NODE_PATH=/path/to/cljs-project/node_modules \
  node --enable-source-maps -e 'const m = require("./out/example.app.js"); console.log(Object.keys(m));'
```

If `--out` already holds files generated by `shadow-cljs`, clear that directory once before the first `cljs_ts` run so untracked files do not remain. Subsequent runs skip unchanged writes and clean up stale outputs automatically.

### Project configuration (`cljs-ts.edn`)

Standard `shadow-cljs` and `deps.edn` projects compile with zero configuration, including pure Clojure `.clj`/`.cljc` `defmacro` definitions and pure `.cljc` schema-builder functions on the classpath.

When a codebase defines custom Malli `defn`/`registry` wrapper namespaces, load-time schema registrar functions, extensible namespace-grouped schema unions, opaque ClojureScript handles, or compile-time macro helpers that call JVM classes, add an optional `cljs-ts.edn` at the project root (or a `:cljs-ts` map inside `shadow-cljs.edn`):

```clojure
{:macro-paths ["cljs/macro-shims"]
 :malli {:defn-namespaces [acme.util.malli]
         :registry-namespaces [acme.util.malli.registry]}
 :schema-registrars [acme.schema.clause/define-clause]
 :open-unions [{:target :acme.schema/clause
                :member-ns "acme.clause"}]
 :opaque [acme.schema/query]
 :features [:cljs-release]
 :closure-defines {goog.debug.LOGGING_ENABLED true}
 :dts {:enabled true
       :module-prefix "cljs"
       :shared-dts "cljs.shared.d.ts"
       :readonly false}
 :source-map false}
```

`:macro-paths` overrides namespaces during compile-time macro and schema evaluation only; runtime JavaScript emission still compiles the project's real `.cljs`/`.cljc` files. CLI flags (`--mode`, `--features`, `--define`, `--dts`, `--no-dts`, `--dts-out`, `--shared-dts`, `--opaque`, `--readonly-dts`, `--source-map`, `--no-source-map`) override matching `shadow-cljs.edn` and `cljs-ts.edn` defaults.

See [docs/project-configuration.md](docs/project-configuration.md) for the step-by-step setup guide, `:macro-paths` shimming walkthrough, configuration precedence rules, and troubleshooting table.

### Malli schemas and custom TypeScript syntax

`cljs_ts` extracts TypeScript signatures from `malli.experimental/defn` (and custom `:malli {:defn-namespaces [...]}` wrappers), `malli.registry/def`, `.cljs`-local `def` schemas, pure `.cljc` schema-builder functions, and `^:export` vars with `:schema` metadata. Standard Malli schemas (`:string`, `:int`, `:boolean`, `:maybe`, `:or`, `:and`, `:merge`, `:map`, `:map-of`, `:vector`, `:sequential`, `:tuple`, `:enum`, `:multi`, `:cat`/`:catn`, `:function`, `:ref`, uninhabited `{:json-schema {:not {}}}` -> `never`, and bare predicates such as `string?`, `pos-int?`, and `boolean?`) compile directly, and `:set` emits `T[]` (never `Set<T>`; mark unconverted CLJS sets `{:ts/opaque true}`).

For JS conversions and TypeScript-only relationships, `cljs_ts` supports both lean constructors and property-map annotations:

| Category | Syntax | TypeScript output |
|---|---|---|
| JS arrays | `[:js/array T]` or `[:any {:ts/array-of T}]` | `T[]` (`readonly T[]` under `--readonly-dts`) |
| JS objects and key transforms | `[:js/object {:keys :camelCase} [:map ...]]` or `[:any {:ts/object-of ... :ts/key-transform :camelCase}]` | Plain JS object with `:camelCase`, `:snake_case`, or `:none` keys |
| Promises and JS values | `[:js/promise T]`, `[:any {:ts/promise-of T}]`, `[:js/value S]` | `Promise<T>`, JS-converted `S` |
| Opaque CLJS handles | `[:map {:ts/opaque true} ...]`, `[:ts/opaque "Brand"]`, or `--opaque ns/name` | Unique-symbol branded opaque type |
| Explicit host types | `{:ts/type "RegExp"}` or `{:typescript "RegExp"}` | Verbatim TypeScript type string |
| Type predicates | `[:boolean {:ts/predicate-of S}]` or `{:param n :schema S}` | `arg is S` type guard |
| Discriminated unions | `[:multi {:dispatch :k} ...]` or `:ts/dispatch-key :k` | Discriminated union + `Extract<>` branch aliases |
| Generics and overloads | `:ts/same-as`, `:ts/generic-bound`, `^{:ts/preserves-kind true}`, `:ts/overloads` | `<T extends Bound>(x: T): T` or overloaded `export function` |
| Permissive registry refs | `[:any {:ts/ref :ns/name}]` | `Shared.Ns_Name` |

Example:

```clojure
(ns example.api
  (:require [malli.experimental :as mx]
            [malli.registry :as mr]))

(mr/def ::handle [:map {:ts/opaque true} [:id :int]])

(mx/defn ^:export summarize
  :- [:js/object {:keys :camelCase}
      [:map {:closed true}
       [:display-name :string]
       [:tag-ids [:set :int]]]]
  [h :- ::handle]
  #js {:displayName "ok" :tagIds #js [1 2]})
```

See [docs/project-configuration.md](docs/project-configuration.md) for configuring an existing project and [docs/malli-typescript.md](docs/malli-typescript.md) for the complete Malli-to-TypeScript reference, rules, and examples. Two agent skills ship in `skills/` and are also compiled into the binary for standalone `mise` installs:
- [skills/cljs-ts-integrate](skills/cljs-ts-integrate/SKILL.md) (`cljs_ts --skill`) guides coding agents through setting up, configuring (`cljs-ts.edn` / `:macro-paths`), and verifying `cljs_ts` on an existing ClojureScript repository.
- [skills/cljs-ts-schemas](skills/cljs-ts-schemas/SKILL.md) (`cljs_ts --skill schemas`) guides coding agents through adding or tightening Malli JS/TS boundary schemas on `^:export` definitions.

### Verification helpers

The `verify/` directory contains standalone Node scripts for checking compiled output (requires TypeScript `7.x` installed as `typescript` or `typescript7` in `--node-modules` or `<project>/node_modules`):

```bash
# Check runtime JS exports against emitted .d.ts declarations (names and function vs const kinds)
node verify/check_exports.mjs ./out --node-modules /path/to/project/node_modules

# Check .d.ts formatting, zero explicit `any` / `Set<`, and strict TS 7 `tsc` compilation
node verify/check_dts.mjs ./out --project /path/to/project
```

Pass `--shared-dts <file>` to `check_exports.mjs` if you used a custom `--shared-dts` name. Pass `--consumer <file.ts>` to `check_dts.mjs` to type-check a consumer test file (including `@ts-expect-error [TSxxxx]` assertions), `--module-prefix <prefix>` to override the import prefix (auto-detected from `:dts {:module-prefix ...}` in `cljs-ts.edn`, default `"cljs"`), and `--node-modules <dir>` when TypeScript 7 is installed outside `<project>/node_modules`.

`cljs_ts` also passes all runnable ClojureScript tests and standalone build targets in [`thheller/shadow-cljs`](https://github.com/thheller/shadow-cljs), including `test-project --build test-node` (`cljs.test` sync/async tests, `:once`/`:each` fixtures, local CJS/ES6 bridging, `"goog:*"` imports, and `$default` / `$nested` property-path requires), `test-project --build reagent`, all 13 self-contained root builds, and all negative compile, syntax, and circular-dependency fixtures.

## Benchmarks

Measured on an Apple M3 Max compiling a 249-namespace ClojureScript application (18 entry modules, 349 exports, 19 `.d.ts` files, 448-JAR / 393 MB classpath) with `blood build --release --opt 3`. Release timings include whole-program dead-code elimination, constant folding, internal var mangling, cross-module keyword/literal interning, and runtime pruning.

### Cold and warm compile benchmarks (wall-clock time)

| Scenario | `shadow-cljs compile app` | Blood `cljs_ts` (`--release --opt 3`) | Speedup |
|---|---:|---:|---:|
| **True cold** *(no daemon, no `.shadow-cljs` cache, empty output dir)* | **20,529 ms** *(20.53 s; build 11.77 s + JVM ~8.76 s)* | **354 ms** *(median of 10: 346-409 ms; `--mode dev`: 296 ms)* | **58.0x** *(33.2x ex-JVM)* |
| **Cold JVM + warm cache** *(no daemon, `.shadow-cljs` cached, empty output dir)* | **14,167 ms** *(14.17 s; build 8.30 s + JVM ~5.87 s)* | **354 ms** *(fresh process, no disk cache)* | **40.0x** |
| **Warm daemon, empty output dir** *(after 6.33 s daemon startup)* | **3,320 ms** *(3.32 s; build 3.26 s)* | **354 ms** *(no daemon)* | **9.4x** |
| **Warm, no-change (populated dir)** | **3,219 ms** *(median of 3: 3.11-3.37 s; build 3.06 s)* | **305 ms** *(0 files rewritten; median of 10: 301-319 ms)* | **10.6x** |
| **Watch single-file edit** *(dev mode + source map)* | **~3,300 ms** | **3 ms** *(median of 5: 3-4 ms)* | **~1,100x** |

Enabling `--source-map` (242 `.js.map` files with embedded `sourcesContent`) takes `415 ms` (`+61 ms`, median of 10: `407-447 ms`) on a clean release build. Resolving the classpath directly from `deps.edn`, `~/.m2/repository`, and `~/.gitlibs/libs` without a `.cpcache` file takes `362 ms` (median of 10: `354-379 ms`) and produces byte-identical output.

To measure timings on your own project, pass `--timings` (or wrap the command in `hyperfine`):

```bash
./cljs_ts compile --project /path/to/cljs-project --out ./out --source-map --timings
```

## Scope and limitations

- Emits CommonJS JavaScript modules using the selected build's `:reader-features` and `--mode` (`#{:cljs :cljs-release}` by default, `#{:cljs :cljs-dev}` under `--mode dev`, or explicit `--features`), plus `node-test-runner.js` for `:node-test` builds.
- Evaluates pure Clojure `.clj` and `.cljc` `defmacro` definitions from the classpath natively in Blood (cached once per macro namespace), along with built-in expanders for `cljs.core`, `cljs.test`, `cljs.pprint`, `cljs.core.async`, `malli.experimental`, `malli.registry`, `shadow.resource/inline`, and common CLJS libraries (`better-cond`, `camel-snake-kebab`, `taoensso.encore`/`truss`, `lambdaisland.glogi`, `borkdude.dynaload`, `net.cgrand.macrovich`, `cljs.cache`). Macros that call JVM host classes or constructors fail with a structured `MacroExpand` diagnostic and can be overridden via `:macro-paths` in `cljs-ts.edn`.
- The built-in `deps.edn` and `shadow-cljs.edn` classpath resolvers read already-cached JARs and POMs from `~/.m2/repository` (or `$M2_REPO`) and `~/.gitlibs/libs`; they do not download artifacts over the network.
