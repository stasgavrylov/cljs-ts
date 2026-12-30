---
name: cljs-ts-integrate
description: Integrate, configure, and verify cljs_ts on an existing ClojureScript codebase so it compiles to CommonJS JavaScript and strict TypeScript .d.ts declarations without a JVM. Use when setting up cljs_ts in a shadow-cljs or deps.edn repository, writing cljs-ts.edn, shimming host-JVM macro helpers with :macro-paths, wiring custom Malli defn/registry wrappers or runtime schema registrars, or running export and TypeScript 7 verification.
---

# Integrating `cljs_ts` into a ClojureScript project

Set up `cljs_ts` on an existing `shadow-cljs` or `deps.edn` repository with the smallest configuration that compiles every reachable namespace cleanly and passes export and TypeScript 7 checks.

## Workflow

1. **Install `cljs_ts` (if needed) and run a zero-config compile first.**
   If `cljs_ts` is not already on `PATH`, add `"github:stasgavrylov/cljs-ts" = "latest"` under `[tools]` in `mise.toml` (or run `mise use github:stasgavrylov/cljs-ts@latest`). Inspect `shadow-cljs.edn` (`:builds`) and `deps.edn`, then run `cljs_ts` directly:
   ```bash
   cljs_ts compile --project <project-dir> --out <out-dir> --timings
   # Or run an incremental watch loop (defaults to --mode dev):
   cljs_ts watch --project <project-dir> --out <out-dir> --source-map
   ```
   Pass `--build <id>` when `shadow-cljs.edn` has multiple builds without `:app`, `--mode dev` to merge `:dev` `:reader-features` and `:closure-defines` (both `release` and `dev` emit `.d.ts` by default; pass `--no-dts` to skip declarations on JS-only test runs or `--dts-out <dir>` to separate them), `--features <f1,f2>` or `--define <k=v>` for explicit CLI overrides, or `--entry <ns>` when `shadow-cljs.edn` is absent. Standard ClojureScript projects and pure Clojure `.clj`/`.cljc` `defmacro` definitions on the classpath compile with zero configuration.

2. **Fix `MacroExpand` host-JVM diagnostics with focused `.cljc` shims.**
   `cljs_ts` interprets `.clj` and `.cljc` `defmacro` definitions in Blood with no JVM. When a macro or a compile-time helper calls a Java class, constructor, or host-only library (`System/nanoTime`, `clojure.lang.RT`, `java.util.*`, `potemkin`), compilation stops with a `MacroExpand` error naming the caller, entry macro, leaf namespace (`in macro (<leaf-ns>)`), and offending host construct.
   - Add `:macro-paths ["cljs/macro-shims"]` (or similar directory) to `cljs-ts.edn`.
   - Shim the **leaf helper namespace** named in `in macro (<leaf-ns>)` rather than duplicating every macro that calls it: place a pure-Clojure `.cljc` override at `<macro-path>/<leaf_ns_path>.cljc` implementing only the compile-time functions or macros of that namespace using `clojure.core`, `clojure.string`, `clojure.walk`, or `clojure.set`.
   - `:macro-paths` applies only during compile-time macro and schema evaluation; runtime JS codegen still compiles the project's real `.cljs`/`.cljc` source paths unchanged.

3. **Configure custom Malli wrappers, schema registrars, open unions, and opaques only where needed.**
   Create `<project-dir>/cljs-ts.edn` (or put the same map under `:cljs-ts` in `shadow-cljs.edn`) only for project conventions that cannot be inferred from standard Malli alone:
   ```clojure
   {:macro-paths ["cljs/macro-shims"]
    :malli {:defn-namespaces [acme.util.malli]
            :registry-namespaces [acme.util.malli.registry]}
    :schema-registrars [acme.schema.clause/define-clause
                        acme.schema.clause/define-tuple-clause]
    :open-unions [{:target :acme.schema/clause
                   :member-ns "acme.clause"}
                  {:target :acme.schema/event
                   :member-ns "acme.event"
                   :dispatch-key :type}]
    :opaque [acme.schema/query]
    :features [:cljs :cljs-release]
    :closure-defines {goog.debug.LOGGING_ENABLED true}
    :dts {:enabled true
          :module-prefix "cljs"
          :shared-dts "cljs.shared.d.ts"
          :readonly false}
    :source-map false}
   ```
   - `:malli`: registers custom macro namespaces that use `defn Name :- Ret [arg :- Schema]` or `(def ::k Schema)` syntax alongside `malli.experimental` and `malli.registry`.
   - `:schema-registrars`: names top-level helper functions (including calls inside `doseq`) that compute and register Malli schemas at load time; `cljs_ts` evaluates them in pure ClojureScript mode and captures their registrations into the `.d.ts` index.
   - `:open-unions`: synthesizes a discriminated union at `:target` from all registered schemas in `:member-ns` (omit `:dispatch-key` for tuple-tag unions; set `:dispatch-key` for map unions).
   - `:opaque`: marks registered schemas that cross into JS as unconverted ClojureScript structures so `.d.ts` emits unique-symbol branded handles instead of plain object shapes.
   - `:features` and `:closure-defines`: override reader-conditional feature sets (`:cljs-dev`, `:cljs-test`) and compile-time constants (`goog.DEBUG`, `goog.debug.LOGGING_ENABLED`, `(goog-define ...)` vars) when not already specified in `shadow-cljs.edn` for the selected `--mode`.
   - `:dts`: controls declaration output (`:enabled`, `:module-prefix`, `:shared-dts`, `:readonly`, and optional `:out-dir` when `.d.ts` files must live in a separate directory from `--out`).

4. **Verify runtime exports, TypeScript 7 declarations, and Node execution.**
   Load the compiled entry modules in Node and type-check the emitted `.d.ts` declarations:
   ```bash
   NODE_PATH=<project-dir>/node_modules node -e 'const m = require("<out-dir>/<entry>.js"); console.log(Object.keys(m));'
   ```
   When the `cljs-ts` repository is available locally (or cloned from `https://github.com/stasgavrylov/cljs-ts`), run the bundled export-parity and TypeScript 7 declaration verifiers sequentially (if `:dts {:out-dir ...}` or `--dts-out` separates declarations from `<out-dir>`, pass `<dts-out-dir>` to `check_dts.mjs` and compile with `--dts-out <out-dir>` for `check_exports.mjs`):
   ```bash
   node <cljs-ts-repo>/verify/check_exports.mjs <out-dir> --node-modules <project-dir>/node_modules
   node <cljs-ts-repo>/verify/check_dts.mjs <out-dir> --project <project-dir>
   ```
   To verify discriminant narrowing or opaque handle rejection, write a consumer `.ts` test with `// @ts-expect-error [TSxxxx]` directives and pass `--consumer <consumer.ts>` to `check_dts.mjs`.

## Next steps and related skills

- **Malli schema authoring skill.** Run `cljs_ts --skill schemas` to print the bundled `cljs-ts-schemas` guide (`skills/cljs-ts-schemas/SKILL.md`) for typing `^:export` vars and replacing `unknown` slots in emitted `.d.ts` files.
- **Reference docs and verifier scripts:**
  - Project configuration reference: [`docs/project-configuration.md`](https://github.com/stasgavrylov/cljs-ts/blob/main/docs/project-configuration.md)
  - Malli-to-TypeScript syntax reference: [`docs/malli-typescript.md`](https://github.com/stasgavrylov/cljs-ts/blob/main/docs/malli-typescript.md)
  - Schema audit and verifier scripts (`skills/cljs-ts-schemas/scripts/audit_unknowns.mjs`, `verify/check_exports.mjs`, `verify/check_dts.mjs`): [`https://github.com/stasgavrylov/cljs-ts`](https://github.com/stasgavrylov/cljs-ts)
