---
name: cljs-ts-schemas
description: Author and refine Malli schemas and JS/TS boundary annotations on ClojureScript exports compiled by cljs_ts to replace `unknown` types with sound TypeScript declarations. Use when adding or updating Malli schemas on `^:export` ClojureScript functions or defs, typing JS interop boundaries (`#js`, `clj->js`, `to-array`, opaque CLJS handles), or increasing `.d.ts` TypeScript coverage.
---

# Malli schemas for `cljs_ts` TypeScript coverage

Add or tighten Malli schemas on `^:export` ClojureScript definitions so `cljs_ts` emits accurate TypeScript declarations without breaking runtime Malli validation or misrepresenting ClojureScript values as plain JavaScript objects.

## Workflow

1. **Measure baseline `unknown` slots.**
   Compile the project and count `unknown` slots in `<out-dir>/*.d.ts`. Run `skills/cljs-ts-schemas/scripts/audit_unknowns.mjs` from [`https://github.com/stasgavrylov/cljs-ts`](https://github.com/stasgavrylov/cljs-ts) if you have a checkout, or search the emitted `.d.ts` signatures directly:
   ```bash
   cljs_ts compile --project <project-dir> --out <out-dir>
   node <skill-dir>/scripts/audit_unknowns.mjs <out-dir>
   ```
   Only `^:export` vars in the entry namespaces of the selected build (or `--entry`) emit declarations.

2. **Trace the actual runtime value before writing a schema.**
   Read the ClojureScript function body and classify every parameter and return value by what actually crosses the JS boundary:
   - **Unconverted CLJS map, record, vector, or domain value.** Mark the registered schema `{:ts/opaque true}` (or pass `--opaque ns/name`). Never type an unconverted CLJS map as plain `[:map ...]`; JS callers cannot read `val.foo` on a `PersistentArrayMap`, and passing a plain JS `{}` into CLJS `merge`/`assoc` without `js->clj` throws at runtime.
   - **Native JS array (`to-array`, `into-array`, `#js [...]`).**
     - Standard Malli-safe (works even when `:js/array` is not registered at runtime): `[:and [:fn array?] [:any {:ts/array-of ElemSchema}]]`
     - Lean syntax (when `:js/array` is registered or no runtime instrumentation runs): `[:js/array ElemSchema]`
   - **Native JS object (`#js {...}`, `clj->js`).**
     - Standard Malli-safe: `[:and [:fn object?] [:any {:ts/object-of [:map {:closed true} ...] :ts/key-transform :camelCase}]]`
     - Lean syntax: `[:js/object {:keys :camelCase} [:map {:closed true} ...]]`
     - Only set `:camelCase` or `:snake_case` when the runtime code actually converts keys; omit it (or reset nested values with `:ts/key-transform :none`) when keys stay unchanged.
   - **Cross-platform `.cljc` exports.** When `:clj` keeps a Clojure map/set/vector while `:cljs` converts via `clj->js` or `js->clj`, branch the schema with `#?(:clj ... :cljs ...)` so JVM Malli validation and `.d.ts` output both match runtime values.
   - **ClojureScript set.** `[:set T]` compiles to `T[]` in emitted declarations (never `Set<T>`). If an export returns an unconverted ClojureScript `PersistentHashSet` without `clj->js`, mark its schema `{:ts/opaque true}` (or `[:ts/opaque ...]`).
   - **Callback parameters.** Top-level parameter context widens `[:maybe T]` to `T | null | undefined`. Inside a callback parameter `[:=> [:cat Val] Ret]` that ClojureScript invokes with `null` for `nil` (never `undefined`), use `[:or T :nil]` so TypeScript callers do not have to handle `undefined`.
   - **JS Promise or host class.** `[:and [:fn #(instance? js/Promise %)] [:any {:ts/promise-of T}]]` (or `[:js/promise T]`), and `[:fn {:typescript "RegExp"} #(instance? js/RegExp %)]` (or `:ts/type`). `:typescript` and `:ts/type` values must be string literals.

3. **Apply TypeScript relationship annotations soundly.**
   - **Type guards (`:ts/predicate-of`).** Put `[:boolean {:ts/predicate-of Target}]` (or `{:param idx :schema Target}`) on a boolean return only when `true` guarantees `Target` and `false` excludes `Target`. Otherwise use `:boolean`.
   - **Exact input-preserving functions (`:ts/same-as` / `^{:ts/preserves-kind true}`).** Use `[:schema {:ts/same-as 0} ::T]` (with optional `:ts/generic-bound`) only when the exact input subtype survives unchanged.
   - **Finite kind-to-kind transforms (`:ts/overloads`).** Put `:ts/overloads` `[[:=> [:cat ::A] ::A] [:=> [:cat ::B] ::B]]` on the return `:schema` or var metadata when each input variant produces a matching output variant.
   - **Function-dispatched `:multi` (`:ts/dispatch-key`).** Add `:ts/dispatch-key :k` when `:dispatch` is a function reading map key `:k`.
   - **Genuinely untyped values.** Leave dynamic payloads as `:any` (`unknown`) rather than guessing an unverified shape.

4. **Verify declarations and runtime parity.**
   Recompile and check all three gates (when `--dts-out` or `:dts {:out-dir ...}` separates declarations from `<out-dir>`, pass `<dts-out-dir>` to `audit_unknowns.mjs` and `check_dts.mjs`, and compile with `--dts-out <out-dir>` before running `check_exports.mjs`):
   ```bash
   cljs_ts compile --project <project-dir> --out <out-dir>
   node <skill-dir>/scripts/audit_unknowns.mjs <out-dir>
   node <cljs-ts-repo>/verify/check_exports.mjs <out-dir> --node-modules <project-dir>/node_modules
   node <cljs-ts-repo>/verify/check_dts.mjs <out-dir> --project <project-dir>
   ```
   If the target project runs runtime Malli instrumentation (`malli.experimental/defn` or custom `:malli {:defn-namespaces [...]}` wrappers) or frontend `tsc` / unit tests, run the affected tests to confirm runtime validation accepts real values.

## Project setup and full syntax reference

- For initial `cljs_ts` project setup, `cljs-ts.edn` configuration (`:malli`, `:macro-paths`, `:schema-registrars`, `:open-unions`, `:opaque`, `:features`, `:closure-defines`, `:dts`), and host-JVM macro shimming, run `cljs_ts --skill` (or see [`skills/cljs-ts-integrate/SKILL.md`](https://github.com/stasgavrylov/cljs-ts/blob/main/skills/cljs-ts-integrate/SKILL.md)).
- See [`docs/malli-typescript.md`](https://github.com/stasgavrylov/cljs-ts/blob/main/docs/malli-typescript.md) for the complete table of supported Malli primitives, bare predicates, sequence expressions (`:cat`, `:catn`, `:?`, `:*`), `:merge` overrides, `Input_*` nullable parameter aliases, and compiler flags.
