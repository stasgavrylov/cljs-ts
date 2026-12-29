# Configuring a ClojureScript Project for `cljs_ts`

Most `shadow-cljs` and `deps.edn` projects compile with `cljs_ts` without adding a configuration file. Add a `cljs-ts.edn` file (or a `:cljs-ts` map inside `shadow-cljs.edn`) only when your project uses custom Malli macro namespaces, load-time schema registration helpers, extensible namespace-grouped schema unions, opaque ClojureScript handles, or compile-time macro helpers that call JVM classes.

---

## 1. What Works with Zero Configuration

Before creating `cljs-ts.edn`, run `cljs_ts` directly against your project:

```bash
cljs_ts compile \
  --project /path/to/your-project \
  --out /path/to/your-project/target/cljs_ts \
  --timings
```

Out of the box, `cljs_ts` handles:

- **Build, mode & entry discovery:** Reads `<project>/shadow-cljs.edn` and selects `:app` (or the sole build in `:builds`; pass `--build <id>` to pick another build, `--mode dev|release` to merge `:dev` or `:release` overlays, or `--entry <ns>` when you do not use `shadow-cljs.edn`). Supports `:entries`, `:main`, `:init-fn`, `:exports`, `:exports-var`, `:modules`, `:node-test`, `:compiler-options {:reader-features ...}`, and `:closure-defines` (`goog-define` vars, `goog.DEBUG`, and `goog.debug.LOGGING_ENABLED`). `.d.ts` emission stays enabled by default in both `release` and `dev` modes (pass `--no-dts` to skip declarations or `--dts-out DIR` to emit them into a separate folder).
- **Classpath resolution without a JVM:** Uses the best-scoring CLJS `.cp` file in `<project>/.cpcache/` when present; otherwise resolves `<project>/deps.edn` or standalone `shadow-cljs.edn` (`:source-paths`, `:dependencies`, and fallback `project.clj` `:dependencies`) directly against `~/.m2/repository` (or `$M2_REPO`) and `~/.gitlibs/libs`. You can also pass an explicit colon-separated classpath file with `--cp FILE`.
- **Classpath `defmacro` & pure schema-builder evaluation:** Evaluates pure Clojure `.clj` and `.cljc` `defmacro` definitions from your source tree and dependency JARs natively in Blood (cached once per macro namespace), including `net.cgrand.macrovich/case` (`:cljs` branch), syntax-quote/unquote-splicing, auto-gensyms, destructuring, `clojure.walk`, `clojure.string`, `clojure.set`, and pure `.cljc`/`.cljs` functions that return Malli schema data.
- **Standard Malli declarations:** Extracts TypeScript types from `malli.experimental/defn`, `malli.registry/def`, `malli.registry/register!`, `.cljs`-local `def` schemas, and `^:export` vars carrying `:schema` metadata.

---

## 2. Step-by-Step Project Configuration

### Step 1: Run a zero-config build and inspect diagnostics

Run `cljs_ts compile --project . --out ./out --timings`.

- If it exits `0`, skip to [Step 7](#step-7-wire-tsconfigjson-and-verify-output) and check whether any exported functions in `./out/*.d.ts` fell back to `unknown` because of custom Malli wrappers.
- If a macro invokes JVM host interop, `cljs_ts` exits non-zero and prints an explicit `[error][macro-expand]` diagnostic instead of emitting broken JavaScript or silently widening `.d.ts` types.

### Step 2: Shim host-JVM macro helpers with `:macro-paths`

In ClojureScript, macros always execute on the `:clj` reader branch (`#?(:clj ...)`), because traditional ClojureScript expands macros inside a JVM Clojure process. `cljs_ts` runs natively with no JVM, so any macro (or helper function called at macro-expansion time) whose `:clj` branch calls Java classes, methods, or constructors fails with a diagnostic like:

```text
[error][macro-expand] acme.query:42:3 (acme.query.macros/defop): unsupported host-JVM call 'clojure.lang.RT/iter' in macro (acme.util.perf); add a pure .cljc override under :macro-paths in cljs-ts.edn [context: offending construct: clojure.lang.RT/iter]
```

Look at the leaf namespace in `in macro (acme.util.perf)` — shim that leaf helper namespace once rather than rewriting every macro that calls it. This pattern usually occurs when a pure syntax-transformation macro imports a shared utility namespace whose `#?(:clj ...)` branch drops down to `java.util.Iterator`, `clojure.lang.RT`, `StringBuilder.`, or `System/nanoTime` for JVM speed.

Fix this without editing your production namespace:

1. Point `:macro-paths` in `<project>/cljs-ts.edn` at a project-relative shim directory:
   ```clojure
   {:macro-paths ["cljs/macro-shims"]}
   ```
2. Add a pure-Clojure `.cljc` file at matching namespace path `cljs/macro-shims/acme/util/perf.cljc` implementing only the functions and macros needed during macro expansion:
   ```clojure
   (ns acme.util.perf
     (:refer-clojure :exclude [empty? mapv postwalk reduce run!])
     (:require [clojure.core :as core]
               [clojure.walk :as walk]))

   (def empty? core/empty?)
   (def reduce core/reduce)
   (def mapv core/mapv)
   (def run! core/run!)
   (def postwalk walk/postwalk)

   (defmacro for [bindings & body]
     `(vec (core/for ~bindings (do ~@body))))
   ```

**Compile-time vs. runtime separation:** Only the compile-time macro and schema evaluator (`MacroEnv`) reads `:macro-paths`. Runtime JavaScript emission (`Classpath`) ignores `:macro-paths` and still compiles your real `src/acme/util/perf.cljc` file.

### Step 3: Register custom Malli `defn` and `registry` wrappers (`:malli`)

By default, `cljs_ts` recognizes schema-annotated definitions from `malli.experimental/defn` and `malli.registry/def`. Many projects wrap those macros in project namespaces (for example, `acme.util.malli/defn` and `acme.util.malli.registry/def`) to add instrumentation, caching, or docstrings:

```clojure
(ns acme.cards
  (:require [acme.util.malli :as mu]
            [acme.util.malli.registry :as mr]))

(mr/def ::card-id pos-int?)

(mu/defn ^:export card-url :- :string
  [id :- ::card-id]
  (str "/card/" id))
```

Register those wrapper namespaces under `:malli` in `cljs-ts.edn` so `cljs_ts` extracts parameter schemas, return schemas, and registry entries directly:

```clojure
{:malli {:defn-namespaces [acme.util.malli]
         :registry-namespaces [acme.util.malli.registry]}}
```

Because classpath macro expansion runs before semantic and schema analysis, `cljs_ts` also picks up project macros that expand *into* `(acme.util.malli/defn ^:export ...)` or `(acme.util.malli.registry/def ...)`.

### Step 4: Capture load-time schema registrar functions (`:schema-registrars`)

Some codebases register Malli schemas at namespace load time by calling a ClojureScript helper function (or iterating over definitions with `doseq`) rather than expanding a `mr/def` macro directly:

```clojure
(ns acme.schema.clauses
  (:require [acme.util.malli.registry :as mr]))

(defn tuple-clause-schema [tag & arg-schemas]
  (into [:tuple [:= tag]] arg-schemas))

(defn define-tuple-clause [tag & arg-schemas]
  (mr/def (keyword "acme.clause" (name tag))
    (apply tuple-clause-schema tag arg-schemas)))

;; Top-level registrar calls (or calls inside `do` / `doseq`)
(define-tuple-clause :field :int [:maybe :map])
(define-tuple-clause :count [:maybe :any])
```

List the fully qualified registrar functions under `:schema-registrars`:

```clojure
{:malli {:registry-namespaces [acme.util.malli.registry]}
 :schema-registrars [acme.schema.clauses/define-tuple-clause
                     acme.schema.clauses/define-clause-with-fn]}
```

During analysis, `cljs_ts` evaluates top-level calls to configured `:schema-registrars` (including calls inside `do`, `doseq`, macro expansions, and higher-order helper closures) in ClojureScript mode (`#{:cljs :cljs-release}`) and records every resulting `register!` / `mr/def` schema in the `.d.ts` schema index.

### Step 5: Synthesize extensible namespace-grouped unions (`:open-unions`)

When separate namespaces register branches under a shared keyword namespace (such as `:acme.clause/field`, `:acme.clause/count`, `:acme.clause/and`) while the base registry defines `:acme.schema/clause` as a dynamic runtime lookup stub, declare an `:open-unions` rule to synthesize the full TypeScript union at `:target`:

```clojure
{:open-unions
 [;; Tuple-tag union: branches like [:tuple [:= :field] ...] narrow on `clause[0] === "field"`
  {:target :acme.schema/clause
   :member-ns "acme.clause"}

  ;; Map union: branches narrow on `event.type === "clicked"` (plus `Extract<>` branch aliases)
  {:target :acme.schema/event
   :member-ns "acme.event"
   :dispatch-key :type}]}
```

- Omit `:dispatch-key` when members are tuple schemas dispatched by their first literal tag element (`[:= :field]`).
- Set `:dispatch-key` (for example, `:type` or `:kind`) when members are map schemas dispatched on a map property.

### Step 6: Declare opaque ClojureScript handles (`:opaque`)

Values that cross the JS boundary as unconverted persistent ClojureScript maps, records, or sets should be marked opaque so TypeScript callers cannot pass raw `{ ... }` literals or read internal ClojureScript fields:

```clojure
{:opaque [acme.schema/query
          acme.schema/dataset]}
```

Each entry in `:opaque` (or `--opaque ns/name` on the CLI, or `{:ts/opaque true}` in the Malli schema itself) emits a `unique symbol` branded type in `cljs.shared.d.ts`:

```ts
declare const __cljs_Acme_Schema_Query: unique symbol;

export type Acme_Schema_Query = {
  readonly [__cljs_Acme_Schema_Query]: "acme.schema/query";
};
```

Union types over opaque schemas preserve subtyping (`FilterClause` remains assignable to `ExpressionClause`), while TypeScript rejects raw JS object literals and `query.stages` property reads.

### Step 7: Wire `tsconfig.json` and verify output

Map your TypeScript import prefix (for example, `cljs/*`) to the `--out` directory in `tsconfig.json` (or `tsconfig.base.json`):

```json
{
  "compilerOptions": {
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "paths": {
      "cljs/*": ["./target/cljs_ts/*"]
    }
  }
}
```

If your project uses an import prefix other than `cljs/*` (such as `@acme/cljs/*`), set `:dts {:module-prefix "@acme/cljs"}` in `cljs-ts.edn` so `verify/check_dts.mjs` resolves consumer imports with the same prefix.

Run the bundled verification scripts (requires TypeScript `7.x` installed as `typescript` or `typescript7`):

```bash
# 1. Verify runtime CommonJS exports match emitted .d.ts names and function-vs-const kinds
node /path/to/cljs-ts/verify/check_exports.mjs ./target/cljs_ts \
  --node-modules ./node_modules

# 2. Verify zero explicit `any` / `Set<`, JSDoc formatting, and strict TS 7 compilation
node /path/to/cljs-ts/verify/check_dts.mjs ./target/cljs_ts \
  --project .

# 3. Optional: verify a consumer .ts file (including `// @ts-expect-error [TSxxxx]` negative checks)
node /path/to/cljs-ts/verify/check_dts.mjs ./target/cljs_ts \
  --project . \
  --consumer ./test/cljs_consumer_check.ts
```

---

## 3. Complete `cljs-ts.edn` Reference & Precedence

### Configuration locations and precedence

`cljs_ts` loads and merges settings in this order (later sources win for scalar settings; collection settings accumulate unique entries):

1. **Built-in & mode defaults:**
   - `--mode release` (default): fallback reader features `[:cljs :cljs-release]`, `goog.DEBUG = false`, macro `&env` `:shadow.build/mode :release`
   - `--mode dev`: fallback reader features `[:cljs :cljs-dev]`, `goog.DEBUG = true`, macro `&env` `:shadow.build/mode :dev`
   - `:malli {:defn-namespaces [malli.experimental], :registry-namespaces [malli.registry]}`
   - `:dts {:enabled true, :module-prefix "cljs", :shared-dts "cljs.shared.d.ts", :readonly false}`
   - `:source-map false`, empty `:macro-paths`, `:schema-registrars`, `:open-unions`, `:opaque`, and `:closure-defines`
2. **Selected build in `<project>/shadow-cljs.edn`:** base `:compiler-options {:reader-features ...}` and `:closure-defines`, overlaid with the active `:release` or `:dev` sub-map
3. **`:cljs-ts` map inside `<project>/shadow-cljs.edn`** (optional, if you prefer keeping all build config in one file)
4. **`<project>/cljs-ts.edn`** (or the explicit file passed to `--config FILE`)
5. **CLI flags & environment overrides:** `--features`, `--define`, `--dts` / `--no-dts`, `--dts-out`, `--opaque`, `--shared-dts`, `--readonly-dts` (`CLJS_TS_READONLY=1`), `--source-map`, `--no-source-map`

### Full key reference

```clojure
{:macro-paths ["cljs/macro-shims"]

 :malli {:defn-namespaces [acme.util.malli]
         :registry-namespaces [acme.util.malli.registry]}

 :schema-registrars [acme.schema.clauses/define-clause
                     acme.schema.clauses/define-tuple-clause]

 :open-unions [{:target :acme.schema/clause
                :member-ns "acme.clause"}
               {:target :acme.schema/event
                :member-ns "acme.event"
                :dispatch-key :type}]

 :opaque [acme.schema/query]

 :features [:cljs-release]

 :closure-defines {goog.debug.LOGGING_ENABLED true
                   acme.app/BANNER "prod"}

 :dts {:enabled true
       :out-dir "target/cljs_types"
       :module-prefix "cljs"
       :shared-dts "cljs.shared.d.ts"
       :readonly false}

 :source-map false}
```

| Key | Type | Default | Merge behavior | Purpose |
|---|---|---|---|---|
| `:macro-paths` | vector of strings | `[]` | Accumulates unique paths | Project-relative (or absolute) directories searched first when loading `.clj`/`.cljc` namespaces for compile-time macro and schema evaluation. Ignored by runtime JS codegen. |
| `:malli` → `:defn-namespaces` | vector/set of symbols, keywords, or strings | `[malli.experimental]` | Accumulates | Macro namespaces whose `defn` / `defn-` forms support Malli `:-` return and parameter schema annotations. |
| `:malli` → `:registry-namespaces` | vector/set of symbols, keywords, or strings | `[malli.registry]` | Accumulates | Namespaces whose `def` / `register!` forms register Malli schemas into the global `.d.ts` schema index. |
| `:schema-registrars` | vector/set of qualified symbols, keywords, or strings | `[]` | Accumulates | Top-level functions evaluated at analysis time in ClojureScript mode to capture dynamic schema registrations. |
| `:open-unions` | vector of `{:target :ns/name, :member-ns "ns", :dispatch-key :k}` maps | `[]` | Appends rules | Synthesizes `:target` as a union of all registered schemas under `:member-ns` (tuple-tag `:multi` when `:dispatch-key` is omitted; map-key `:multi` when `:dispatch-key` is set). |
| `:opaque` | vector/set of qualified symbols, keywords, or strings | `[]` | Accumulates (plus `--opaque`) | Emits unique-symbol branded TypeScript types instead of structural object shapes for the listed registry schemas. |
| `:features` | vector/set of keywords, symbols, or strings | from build/mode | Overrides `shadow-cljs.edn` `:reader-features` (overridden by `--features`) | Reader conditional features active alongside `:cljs` (for example, `[:cljs-dev]` or `[:cljs-test]`). |
| `:closure-defines` | map of symbol/keyword/string → boolean, number, or string | from build/mode | Merges over `shadow-cljs.edn` `:closure-defines` (overridden by `--define`) | Overrides `(goog-define VAR default)` bindings and `goog.*` globals (including `goog.DEBUG` and `goog.debug.LOGGING_ENABLED`). |
| `:dts` → `:enabled` | boolean | `true` | Overrides (overridden by `--dts` / `--no-dts`) | Controls whether `.d.ts` declarations and `cljs-dts-modules.txt` are emitted. |
| `:dts` → `:out-dir` | path string | same as `--out` | Overrides (overridden by `--dts-out`) | Emits `.d.ts` files and `cljs-dts-modules.txt` into a separate directory from `--out`. |
| `:dts` → `:module-prefix` | string, symbol, or keyword | `"cljs"` | Overrides (overridden by `check_dts.mjs --module-prefix`; `check_dts.mjs` also accepts `--config`) | Import prefix mapped to `--out` in TypeScript consumers (used by `verify/check_dts.mjs`). |
| `:dts` → `:shared-dts` | plain filename string (no `/` or `..`) | `"cljs.shared.d.ts"` | Overrides (overridden by `--shared-dts`) | Filename of the shared TypeScript type alias declaration module. |
| `:dts` → `:readonly` | boolean | `false` | Overrides (overridden by `--readonly-dts` / `CLJS_TS_READONLY=1`) | Emits `readonly T[]` and `Readonly<...>` in value positions while keeping inline parameter containers mutable. |
| `:source-map` | boolean | `false` | Overrides (overridden by `--source-map` / `--no-source-map`) | Emits `<module>.js.map` Source Map v3 files with embedded `sourcesContent` alongside `.js` outputs. |

---

## 4. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `[error][macro-expand] ... unsupported host-JVM class / call / constructor` | A `.clj` or `.cljc` macro (or a helper function it calls on the `:clj` reader branch) invokes Java interop. | Add `:macro-paths ["cljs/macro-shims"]` to `cljs-ts.edn` and place a pure-Clojure `.cljc` shim at the matching namespace path. |
| `[error][macro-expand] ... macro evaluation step budget exceeded` (or `recursion depth exceeded`) | Compile-time evaluation hit the safety cap (`100,000` steps / `128` frames for macros; `50,000` steps / `96` frames for schema helpers), usually from an unbounded recursive loop. | Check the named macro or helper for unbounded recursion, or simplify heavy compile-time table generation in a `:macro-paths` shim. |
| Exported functions emit `(x: unknown): unknown` despite having `:-` schemas | The project uses a custom `mu/defn` or `mr/def` wrapper namespace not listed in `:malli`, or schemas are registered by a load-time function not listed in `:schema-registrars`. | Add the wrapper namespace to `:malli {:defn-namespaces [...] :registry-namespaces [...]}` and any load-time registrar helpers to `:schema-registrars`. See [malli-typescript.md](malli-typescript.md) for boundary annotations. |
| `error: could not resolve cljs/core.cljs` on a fresh checkout | Neither `<project>/.cpcache/*.cp` nor `~/.m2/repository` has ClojureScript and project JARs cached locally yet. | Populate `~/.m2/repository` / `~/.gitlibs/libs` once with your normal dependency fetch (`clojure -P` or `lein deps`), or pass `--cp FILE`. (`cljs_ts` never downloads artifacts over the network.) |
| `Cannot find module '<pkg>'` when running `check_exports.mjs` or `node` on an `--out` directory outside the project | Node walks parent directories of `--out` for `node_modules`, so an out-of-tree `/tmp/out` directory does not see `<project>/node_modules`. | Pass `--node-modules <project>/node_modules` to `check_exports.mjs` (and `--project <project>` to `check_dts.mjs`), or set `NODE_PATH=<project>/node_modules` when invoking `node`. |
