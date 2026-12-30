# Agent instructions for `cljs_ts`

`cljs_ts` is a native ClojureScript-to-JavaScript and TypeScript declaration compiler written in [Blood](https://github.com/anomalyco/blood) (`blood 0.0.25`).

## Blood workflow

Before editing `.blood` files, inspect the installed toolchain's offline guides rather than guessing syntax (Blood is not Rust):

```bash
blood guide overview
blood guide language
blood guide ownership
blood guide traps
blood map --sig 'std.text.*'   # look up exact stdlib signatures
blood show std.sys.Fs.stat     # inspect a specific symbol or struct
```

Common traps to avoid in `.blood` code:
- Mutability is implicit on locals (`let i: u64 = 0; i += 1`, not `let mut`).
- Pass `mut x` and `move x` explicitly at call sites (dot-call `mut` receivers are automatic).
- Use `.Some(v)` / `.None`, `.len()`, `get_view` / `get_cloned` (plain `get` fails, `[i]` traps), `//` comments only (`/* */` is refused), and `$$` for a literal `$` inside interpolated strings.
- Closures are second-class: pass closure literals directly as call arguments, and parenthesize trailing-brace closures in `if`/`while`/`for` headers.

Development loop:
- Inner loop: `blood test src/<module>.blood` (fast; checks touched tests and reachable code).
- Finish gate before handing off:
  ```bash
  blood check
  blood test
  blood lint
  blood build --release --opt 3 -o /tmp/cljs_ts_check
  ```
- Keep `blood lint` at `0 lint findings` and all tests passing with `0 failed, 0 skipped, 0 refused`.

## Compiler architecture

Every compilation pass flows through a single shared semantic IR (`cljs_ts.ir.NsIr`):

1. `src/reader.blood`, `src/edn.blood`, `src/span.blood`: EDN/CLJS reader, reader conditionals (`#?`, `#?@`), and source spans.
2. `src/classpath.blood`, `src/zip_reader.blood`, `src/shadow_config.blood`, `src/project_config.blood`, `src/ns_graph.blood`: `.cpcache/*.cp` discovery, pure-Blood `deps.edn` / `shadow-cljs.edn` + `~/.m2/repository` POM/JAR resolution, optional `cljs-ts.edn` (`:cljs-ts` in `shadow-cljs.edn` / `--config`) loading, `--build` and `--mode release|dev` target planning (`:reader-features` and `:closure-defines`), and cycle-checked topological CLJS + Closure `.js` (`goog.provide`) namespace loading.
3. `src/clj_val.blood`, `src/clj_eval.blood`, `src/macro_expand.blood`: per-namespace cached pure-Blood `.clj`/`.cljc` `defmacro` and pure schema-builder evaluation (with `:macro-paths` overrides and bounded step/recursion budgets), `goog-define` override expansion, plus built-in fast expanders for `cljs.core`, `cljs.test`, `cljs.pprint`, `cljs.core.async`, `malli.experimental`, `malli.registry`, `shadow.resource`, and common CLJS libraries.
4. `src/analyzer.blood`, `src/ir.blood`: `:schema-registrars` capture, lexical pre-expansion, destructuring, JS host interop (`Math/*`, imported statics, dotted interop, `js*`), and `NsIr` construction.
5. `src/local_js.blood`, `src/js_codegen.blood`, `src/cljs_rt_js.blood`, `src/source_map.blood`: local relative CJS/ESM, `"goog:*"`, and classpath Closure `.js` bridging, CommonJS emission, runtime library (`goog.log`, `goog.math.Long`, `:closure-defines`), and Source Map v3 (Base64 VLQ, UTF-16 columns, embedded `sourcesContent`).
6. `src/ts_schema.blood`, `src/ts_refs.blood`, `src/ts_type.blood`, `src/ts_dts.blood`: Malli schema evaluation (including `:open-unions` and pure `.cljc` schema builders), transitive alias closure, and `.d.ts` emission.
7. `src/incremental.blood`, `src/skill_manual.blood`, `src/main.blood`: CLI (`--skill`, `--help`, `--mode`, `--features`, `--define`, `--no-dts`, `--dts-out`, `--version`), embedded agent skill manuals, `write_if_changed`, and `.cljs-ts-manifest.txt` / `.cljs-ts-dts-manifest.txt` stale-artifact cleanup.

## Invariants

- **No JVM dependency.** Never shell out to `java`, `clojure`, or `shadow-cljs`. Classpath resolution and compilation stay pure Blood.
- **Single semantic IR.** Both JS emission (`js_codegen.blood`) and `.d.ts` emission (`ts_dts.blood`) consume `NsIr`. Do not re-parse source files independently in codegen or schema passes.
- **Macro hygiene and runtime semantics.** Emit `fn*`, `let*`, and `loop*` in `macro_expand.blood` so local parameters (such as `fn`) cannot shadow expanded forms. In `cljs_rt_js.blood`, use `function(...)` instead of arrow functions wherever `arguments` is read, and keep sequence operations lazy so infinite sequences do not OOM.
- **Project-agnostic compiler and verifiers.** Never hardcode application-specific namespace names, schema keywords, suffix heuristics, or `node_modules` package workarounds in `src/` or `verify/`. Project extensions go through zero-config classpath `defmacro` / pure `.cljc` evaluation or `cljs-ts.edn` (`src/project_config.blood`). Unshimmed host-JVM interop inside a macro must record a `Severity.Error` (`Phase.MacroExpand`) diagnostic and abort compilation rather than emitting broken runtime calls or silently widening `.d.ts` types to `unknown`.
- **TypeScript declaration contract.** Never emit explicit `any`, `Set<T>`, or `ReadonlySet<T>`. Preserve `exactOptionalPropertyTypes: true` compatibility, deterministic sorted export order, escaped `*/` in prose-only JSDoc, no tabs, and a trailing newline. When changing supported Malli forms, `cljs-ts.edn` keys, or TypeScript annotations, update [docs/project-configuration.md](docs/project-configuration.md), [docs/malli-typescript.md](docs/malli-typescript.md), [skills/cljs-ts-integrate/SKILL.md](skills/cljs-ts-integrate/SKILL.md), [skills/cljs-ts-schemas/SKILL.md](skills/cljs-ts-schemas/SKILL.md), and the matching embedded skill manuals in `src/skill_manual.blood` (enforced by `blood test src/skill_manual.blood`).
- **Incremental output hygiene.** Write artifacts through `write_if_changed` and register every emitted file kind (`.js`, `.js.map`, `.d.ts`) in `incremental.blood` so removed entries or toggled flags (`--no-source-map`) delete stale outputs cleanly.
- **Self-contained repository.** Keep all unit tests self-contained using `std.sys.MemFs` or `std.r#test.with_temp_dir`. Never commit hardcoded user paths, local caches (`.blood/`, `out/`, binaries), or proprietary test fixtures. Create isolated Git worktrees inside `.worktrees/<name>` (`wta --feature <name>`).

## Optional Node verification

When verifying compiled output against a target CLJS project:

```bash
node verify/check_exports.mjs <out-dir> --node-modules <project>/node_modules
node verify/check_dts.mjs <out-dir> --project <project>
```
