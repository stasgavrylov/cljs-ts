# Malli to TypeScript declarations

`cljs_ts` compiles Malli schemas on exported ClojureScript definitions directly into `.d.ts` files alongside the emitted CommonJS JavaScript. Both emitters read one semantic IR, so exported names, function-versus-constant kinds, and TypeScript signatures stay aligned.

## Which exports get declarations

A var gets a TypeScript declaration when both conditions hold:

1. Its namespace is listed under `:builds {:app {:entries [...]}}` in `shadow-cljs.edn`.
2. The var is marked for JavaScript export with `^:export` (or `^{:export true}`).

```clojure
(ns example.strings
  (:require [clojure.string :as str]
            [malli.experimental :as mx]))

(mx/defn ^:export normalize-name :- :string
  [name :- :string]
  (str/trim name))
```

Generated declaration (`example.strings.d.ts`):

```ts
export function normalize_name(name: string): string;
```

You can also attach `:schema` metadata directly on `defn` or `def`:

```clojure
(def ^:export ^{:schema :int} max-retries 3)
(def ^:export ^{:schema [:=> [:cat :string] :string]} trim-fn str/trim)
```

```ts
export const max_retries: number;

export function trim_fn(arg0: string): string;
```

A `def` whose runtime value is a function (or whose schema is a function schema) emits `export function`; non-function values emit `export const`. Exported functions without a `:schema` still get a declaration with `unknown` parameters and return type (`...args: unknown[]` for rest arguments); exported constants without a `:schema` infer `null`, `boolean`, `number`, `string`, `RegExp`, and literal `#js` / `clj->js` container shapes when statically visible, and fall back to `unknown` otherwise. Internal dependency namespaces and non-exported public vars do not emit `.d.ts` modules.

## Standard Malli declarations

Start with ordinary Malli schemas. `cljs_ts` resolves registered schemas (`malli.registry/def`, `malli.registry/register!`, custom namespaces listed under `:malli {:registry-namespaces [...]}` in `cljs-ts.edn`, and load-time helper functions listed under `:schema-registrars`), `.cljs`-local `def` schemas, and pure `.cljc`/`.cljs` schema-builder functions natively without a JVM. Uninhabited `:fn` schemas carrying JSON Schema `{:json-schema {:not {}}}` compile to `never`.

### Primitives and predicates

| Malli schema | TypeScript output |
|---|---|
| `:string`, `:keyword`, `:qualified-keyword`, `:symbol`, `:qualified-symbol`, `:uuid`, `:re`, `string?`, `keyword?`, `symbol?`, `ident?`, `uuid?`, `char?`, regex literal `#"..."` | `string` |
| `:time/local-date`, `:time/local-time`, `:time/offset-time`, `:time/local-date-time`, `:time/offset-date-time`, `:time/zoned-date-time` | `string` |
| `:int`, `:double`, `int?`, `integer?`, `pos-int?`, `nat-int?`, `neg-int?`, `number?`, `double?`, `float?`, `decimal?`, `pos?`, `neg?`, `zero?`, `:>` / `:>=` / `:<` / `:<=` | `number` |
| `:boolean`, `boolean?` | `boolean` |
| `:true`, `true?` / `:false`, `false?` | `true` / `false` |
| `:nil`, `nil?`, `nil` | `null` |
| `regexp?` | `RegExp` |
| `inst?` | `Date` |
| `ifn?`, `fn?` | `(...args: unknown[]) => unknown` |
| `sequential?`, `indexed?`, `vector`, `vector?`, `seq`, `seq?`, `list?`, `array?` | `unknown[]` |
| `map`, `map?`, `object?`, `associative?` | `Record<string, unknown>` |
| `:any`, `any?`, `some?`, `seqable?`, `coll?`, unsupported predicates | `unknown` |

### Compound schemas

| Malli schema | TypeScript output |
|---|---|
| `[:= :asc]` / `[:= "x"]` / `[:= 42]` | `"asc"` / `"x"` / `42` |
| `[:enum :asc :desc]` | `"asc" \| "desc"` |
| `[:maybe :string]` | `string \| null` (or `string \| null \| undefined` in parameter position) |
| `[:or :string :int]` / `[:orn [:s :string] [:n :int]]` | `string \| number` |
| `[:and A B]` | `A & B` |
| `[:merge A B]` | `Omit<A, K> & B` when `B` overrides keys in `A`, else `A & B` |
| `[:vector [:or :string :int]]` | `(string \| number)[]` |
| `[:sequential {:min 1} :string]` | `[string, ...string[]]` |
| `[:tuple :string :int]` | `[string, number]` |
| `[:set :string]` | `string[]` (never `Set<string>`; mark unconverted CLJS sets `{:ts/opaque true}`) |
| `[:map-of :string :int]` | `Record<string, number>` |
| `[:map-of [:enum :a :b] :int]` | `Partial<Record<"a" \| "b", number>>` |

`cljs_ts` never emits `Set<T>` or `ReadonlySet<T>`. ClojureScript sets are not native JavaScript `Set` instances; emitted declarations treat `[:set T]` at JS boundaries as `T[]`, and unconverted ClojureScript sets crossing the boundary should be marked opaque (`{:ts/opaque true}`, `[:ts/opaque ...]`, or `--opaque`).

### Open and closed maps

An open `:map` includes an index signature; `:closed true` removes it:

```clojure
;; Open
[:map
 [:name :string]
 [:count {:optional true} :int]]

;; Closed
[:map {:closed true}
 [:name :string]
 [:count {:optional true} :int]]
```

```ts
// Open
{
  name: string;
  count?: number;
  [key: string]: unknown;
}

// Closed
{
  name: string;
  count?: number;
}
```

Optional properties omit `| undefined` unless the value schema itself is nullable, matching `exactOptionalPropertyTypes: true`. Namespaced keys such as `:lib/type` and `:type` stay distinct unless a key transform or collision maps two keys to the same property name, in which case the compiler unions their types and records a `:map-key-collision` diagnostic.

### Sequence expressions

`:cat`, `:catn`, `:alt`, `:altn`, `:?`, `:*`, `:+`, and `:repeat` compile to flat tuples (or function parameter lists inside `:=>`):

```clojure
[:=>
 [:cat :string [:? [:or :int :boolean]] [:* :string]]
 :string]
```

```ts
((arg0: string, ...args: string[]) => string) & ((arg0: string, arg1: number | boolean, ...args: string[]) => string)
```

In standalone sequence positions (`[:cat :string [:? [:or :int :boolean]]]`), `:?` expands into tuple union alternatives (`[string] | [string, number | boolean]`). Named entries in `:catn` become labeled tuple elements or parameter names:

```clojure
[:catn
 [:op :keyword]
 [:value :int]]
```

```ts
[op: string, value: number]
```

Inside a sequence expression, a bare registry keyword splices if its target is itself a sequence expression (`:cat`, `:catn`, `:alt`, `:altn`, `:?`, `:*`, `:+`, `:repeat`), whereas `[:ref ::clause]` or `[:schema [:ref ::clause]]` stays a single tuple element.

### Multi-arity functions

A `:function` schema compiles to an intersection of call signatures:

```clojure
[:function
 [:=> [:cat :string] :int]
 [:=> [:cat :string :int] :int]]
```

```ts
((arg0: string) => number) & ((arg0: string, arg1: number) => number);
```

### Registry schemas, shared aliases, and `Input_*`

Qualified registry keys compile to named aliases in `cljs.shared.d.ts` (configurable via `--shared-dts`), imported with `import type * as Shared from './cljs.shared';` in entry modules:

```clojure
(ns example.schema
  (:require [malli.registry :as mr]))

(mr/def ::column
  [:map {:closed true}
   [:name :string]
   [:label [:maybe :string]]])
```

Inline `:schema` registries (`[:schema {:registry {::node ...}} ::node]`) stay scoped to the owning entry `.d.ts` file. Guarded recursive references (through objects, arrays, tuples, or functions) remain recursive; unguarded direct cycles widen only the cyclic edge to `unknown` and record a diagnostic.

In function parameter positions, `:maybe T` accepts `T | null | undefined`. When a referenced alias contains nested `:maybe` schemas, `cljs_ts` emits a contextual `Input_<Alias>` type for parameters and deduplicates it automatically whenever it renders identically to the value alias. Opaque handles never generate `Input_*` aliases.

## Custom TypeScript and JS boundary syntax

Ordinary Malli describes ClojureScript data structures. Add boundary annotations when an export converts values to native JS containers, returns opaque ClojureScript handles, or expresses TypeScript-only relationships (type guards, overloads, generics).

`cljs_ts` supports two annotation families through the same semantic rules: a lean syntax (`:js/*` and `:ts/*` constructors and properties) and a property-map syntax (`:typescript` and `:ts/*` inside `:any`, `:schema`, or `:fn` property maps).

### Summary of custom syntax

| Lean syntax | Property-map equivalent | TypeScript effect |
|---|---|---|
| `[:js/array T]` | `[:any {:ts/array-of T}]` | Native JS array `T[]` (sets inside compile to arrays) |
| `[:js/object [:map ...]]` | `[:any {:ts/object-of [:map ...]}]` | Native JS object |
| `[:js/object {:keys :camelCase} [:map ...]]` | `[:any {:ts/object-of [:map ...] :ts/key-transform :camelCase}]` | Native JS object with key transform (`:camelCase`, `:snake_case`, `:none`) |
| `[:js/promise T]` | `[:any {:ts/promise-of T}]` | `Promise<T>` |
| `[:js/value S]` | `[:any {:js/value S}]` | Marks `S` as crossing the JS boundary |
| `[:fn {:ts/type "RegExp"} pred]` | `[:fn {:typescript "RegExp"} pred]` | Explicit TypeScript type string |
| `[:map {:ts/opaque true} ...]` or `[:ts/opaque "Brand"]` | CLI `--opaque ns/name` | Unique-symbol branded opaque handle |
| `^{:ts/preserves-kind true}` (var metadata) | `[:schema {:ts/same-as 0} S]` | Generic `<T extends Bound>(x: T, ...): T` |
| `[:boolean {:ts/predicate-of S}]` | `[:boolean {:ts/predicate-of {:param n :schema S}}]` | TypeScript type predicate `arg is S` |
| `^{:ts/overloads [...]}` (var metadata) | `[:schema {:ts/overloads [...]} S]` | Multiple exported `function` overload signatures |
| n/a | `[:multi {:dispatch f :ts/dispatch-key :k} ...]` | Discriminated union + `Extract<>` branch aliases |
| n/a | `[:any {:ts/ref :example.schema/column}]` | Reference a registry alias on a permissive runtime `:any` |
| n/a | `[:any {:ts/instance-of "Array"}]` | JS instance type (`unknown[]`, `Record<string, unknown>`, or named class) |

### Native JavaScript arrays and objects

Use `:js/array` and `:js/object` (or `:ts/array-of` and `:ts/object-of` alongside a runtime predicate) when the export converts ClojureScript data to JS arrays or plain objects:

```clojure
;; Lean syntax
[:js/array [:maybe :string]]

[:js/object {:keys :camelCase}
 [:map {:closed true}
  [:display-name :string]
  [:selected-ids [:set :int]]
  [:many-pks? {:optional true} :boolean]]]
```

```ts
(string | null)[]

{
  displayName: string;
  selectedIds: number[];
  isManyPks?: boolean;
}
```

Property-map equivalent:

```clojure
[:and
 [:fn #(= (type %) js/Object)]
 [:any {:ts/object-of
        [:map {:closed true}
         [:display-name :string]
         [:selected-ids [:set :int]]
         [:many-pks? {:optional true} :boolean]]
        :ts/key-transform :camelCase}]]
```

Key transforms (`:keys` or `:ts/key-transform`) accept `:camelCase`, `:snake_case`, or `:none`. Trailing `?` on `:camelCase` keys becomes an `is` prefix (`:many-pks?` -> `isManyPks`). Transforms propagate recursively into nested maps and referenced schemas; override or reset them on any nested node with `{:ts/key-transform :none}` (or `{:keys :none}`):

```clojure
[:js/object {:keys :camelCase}
 [:map {:closed true}
  [:nested-value [:map {:closed true :ts/key-transform :none}
                  [:display-name :string]]]]]
```

```ts
{
  nestedValue: {
    "display-name": string;
  };
}
```

### Promises and explicit types

```clojure
;; Promises
[:js/promise :string]
;; or: [:and [:fn #(instance? js/Promise %)] [:any {:ts/promise-of :string}]]
```

```ts
Promise<string>
```

Use `:ts/type` or `:typescript` with a string literal when Malli cannot express a JS host type:

```clojure
(def ^:export ^{:schema [:fn {:ts/type "RegExp"} #(instance? js/RegExp %)]}
  uri-pattern
  #"^data:image/")
```

```ts
export const uri_pattern: RegExp;
```

Because `cljs_ts` does not run a JVM, `:typescript` / `:ts/type` values must be string literals (not runtime Clojure expressions).

### Opaque branded handles

Values that remain ClojureScript data structures on the JS side (never converted to plain objects) should be typed as opaque handles so TypeScript callers cannot construct raw `{ ... }` literals or read internal fields.

Declare an opaque schema in any of three ways:

1. Add `{:ts/opaque true}` to a registered schema:
   ```clojure
   (mr/def ::query
     [:map {:ts/opaque true}
      [:stages [:sequential :any]]])
   ```
2. Use the inline constructor `[:ts/opaque "MyHandle"]` (or `{:ts/opaque "MyHandle"}`).
3. Pass `--opaque example.schema/query` on the CLI.

For a registered opaque schema, `cljs_ts` emits a unique-symbol brand in the shared `.d.ts` file:

```ts
declare const __cljs_Example_Schema_Query: unique symbol;

export type Example_Schema_Query = {
  readonly [__cljs_Example_Schema_Query]: "example.schema/query";
};
```

Union schemas composed of opaque members preserve TypeScript subtype relationships naturally: if `ExprClause` is `FilterClause | AggrClause`, then `FilterClause` remains assignable to `ExprClause`, while raw JS objects and unauthorized field access fail `tsc`.

### Permissive references with `:ts/ref`

When runtime validation stays permissive (`:any`) but the TypeScript contract is a known registry alias:

```clojure
[:any {:ts/ref :example.schema/column}]
```

In an entry module, this emits `Shared.Example_Schema_Column`.

## TypeScript relationships

### Type predicates (`:ts/predicate-of`)

Annotate a `:boolean` return schema to emit a TypeScript type guard:

```clojure
(mx/defn ^:export is-text? :- [:boolean {:ts/predicate-of :string}]
  [value :- :any]
  (string? value))
```

```ts
export function is_text_QMARK_(value: unknown): value is string;
```

To narrow a parameter other than index `0`, pass a map with `:param` and `:schema`:

```clojure
(mx/defn ^:export has-tag? :- [:boolean {:ts/predicate-of {:param 1 :schema :string}}]
  [tag :- :keyword value :- :any]
  (string? value))
```

```ts
export function has_tag_QMARK_(tag: string, value: unknown): value is string;
```

Only use `:ts/predicate-of` when both `true` and `false` branches are sound for narrowing.

### Discriminated unions (`:multi` and `:ts/dispatch-key`)

Keyword dispatch on `:multi` emits a discriminated union automatically:

```clojure
[:multi {:dispatch :type}
 [:field [:map {:closed true} [:type [:= :field]] [:name :string]]]
 [:expr  [:map {:closed true} [:type [:= :expr]] [:op :string]]]]
```

```ts
{
  type: "field";
  name: string;
} | {
  type: "expr";
  op: string;
}
```

When `:dispatch` is a function that reads a single key, add `:ts/dispatch-key`:

```clojure
[:multi {:dispatch #(keyword (:type %))
         :ts/dispatch-key :type}
 [:field [:map {:closed true} [:type [:= :field]] [:name :string]]]
 [:expr  [:map {:closed true} [:type [:= :expr]] [:op :string]]]]
```

For named registry schemas, `cljs_ts` also emits `Extract<...>` branch aliases:

```ts
export type Example_Node_Field = Extract<Example_Node, { type: "field" }>;
export type Example_Node_Expr = Extract<Example_Node, { type: "expr" }>;
```

When a `:multi` dispatches on tuple tag elements (such as `[:tuple [:= :field] ...]`), branch discriminants stay literal (`"field"`) so `clause[0] === "field"` narrows accurately in TypeScript.

### Generic return tying (`:ts/same-as`, `:ts/generic-bound`, `:ts/preserves-kind`)

Use `:ts/same-as` on a return `:schema` when a function returns its argument unchanged (preserving its subtype):

```clojure
(mx/defn ^:export pass-through :- [:schema {:ts/same-as 0} ::node]
  [node :- ::node]
  node)
```

```ts
export function pass_through<T extends Shared.Example_Node>(node: T): T;
```

Add `:ts/generic-bound` alongside `:ts/same-as` when the generic constraint differs from the return schema.

For functions that preserve the subtype of their first argument, you can also attach var metadata directly:

```clojure
(mx/defn ^:export ^{:ts/preserves-kind true} with-tag :- ::node
  [node :- ::node tag :- :string]
  ...)
```

```ts
export function with_tag<T extends Shared.Example_Node>(node: T, tag: string): T;
```

### Overloads (`:ts/overloads`)

When a transformation maps a finite set of input kinds to matching output kinds, declare overloads on the return `:schema` (or on var metadata `^{:ts/overloads [...]}`):

```clojure
(mx/defn ^:export rename
  :- [:schema
      {:ts/overloads
       [[:=> [:cat ::column [:maybe :string]] ::column]
        [:=> [:cat ::ref [:maybe :string]] ::ref]
        [:=> [:cat [:or ::column ::ref] [:maybe :string]]
         [:or ::column ::ref]]]}
      [:or ::column ::ref]]
  [target :- [:or ::column ::ref] name :- [:maybe :string]]
  ...)
```

`cljs_ts` emits separate exported `function` overload declarations in order.

## Compiler options, `cljs-ts.edn`, and verification

- `--config FILE`: loads an explicit `cljs-ts.edn` configuration file (default: `<project>/cljs-ts.edn`, merged over `:cljs-ts` in `shadow-cljs.edn`).
- `--dts` / `--no-dts` (or `:dts {:enabled true|false}`): enables or skips `.d.ts` declaration output. Declarations remain enabled by default in both `--mode release` and `--mode dev`; switching to `--no-dts` removes stale `.d.ts` files and `cljs-dts-modules.txt`.
- `--dts-out DIR` (or `:dts {:out-dir "DIR"}`): writes `.d.ts` files and `cljs-dts-modules.txt` into a separate directory from `--out`, tracked by `.cljs-ts-dts-manifest.txt`.
- `--readonly-dts` (or `CLJS_TS_READONLY=1`, or `:dts {:readonly true}`): emits `readonly T[]` and `Readonly<...>` for container types in value positions while keeping inline parameter containers mutable.
- `--shared-dts FILE` (or `:dts {:shared-dts FILE}`): changes the shared declarations filename (default: `cljs.shared.d.ts`).
- `--mode release|dev`, `--features f1,f2` (or `:features [...]`), and `--define KEY=VAL` (or `:closure-defines {...}`): select `shadow-cljs.edn` `:release`/`:dev` `:reader-features` and `:closure-defines` overlays, override active reader-conditional branches (`#?(:cljs-dev ...)`), and bind `(goog-define ...)` / `goog.*` compile-time constants (`goog.DEBUG`, `goog.debug.LOGGING_ENABLED`).
- `--opaque SCHEMA` (or `:opaque [ns/name ...]`): marks a registered schema keyword opaque without editing its source definition (repeatable).
- `:malli {:defn-namespaces [...] :registry-namespaces [...]}` in `cljs-ts.edn`: registers custom project Malli `defn` and `registry/def` wrapper namespaces.
- `:schema-registrars [ns/define-fn ...]` and `:open-unions [{:target :ns/union :member-ns "member.ns" :dispatch-key :k}]` in `cljs-ts.edn`: captures load-time schema registration helpers and synthesizes namespace-grouped discriminated unions. See [project-configuration.md](project-configuration.md) for the full user configuration reference and [`../skills/cljs-ts-integrate/SKILL.md`](../skills/cljs-ts-integrate/SKILL.md) for the agent integration workflow.

Verify generated `.d.ts` files and runtime export parity with the bundled scripts:

```bash
node verify/check_exports.mjs ./out --node-modules /path/to/project/node_modules
node verify/check_dts.mjs ./out --project /path/to/project
```

## Precision limits and formatting guarantees

- `cljs_ts` never emits explicit `any`. Missing schemas, custom unannotated predicates, `:any`, `seqable?`, and `coll?` compile to `unknown`.
- Numeric range constraints (`[:int {:min 1 :max 10}]`) compile to `number`; regexes compile to `string`.
- Generated `.d.ts` files use deterministic sorted exports, 2-space indentation with no tabs, prose-only JSDoc with `*/` escaped to `*\/` (no redundant `@param` / `@returns` / `@type` tags), and a trailing newline.
