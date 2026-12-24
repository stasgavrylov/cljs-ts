#!/usr/bin/env node
/**
 * Deterministically audits generated .d.ts entry modules for remaining `unknown`
 * parameter and return/value slots so agents can target high-leverage exports
 * and measure before/after TypeScript coverage.
 *
 * Uses the TypeScript Compiler API AST (`ts.SyntaxKind.UnknownKeyword`) whenever
 * `typescript` is resolvable from `--project`, `--node-modules`, `<out-dir>`
 * ancestors, or `process.cwd()`, with a structural zero-dependency lexical
 * fallback when `typescript` is not installed.
 *
 * Usage:
 *   node skills/cljs-ts-schemas/scripts/audit_unknowns.mjs <out-dir> [--module <substr>] [--shared-dts <file>] [--project <dir>] [--node-modules <dir>]
 */

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";

function parseArgs(argv) {
  let outDir = null;
  let moduleFilter = "";
  let sharedDts = "cljs.shared.d.ts";
  let projectDir = null;
  let nodeModulesDir = null;
  let forceLexical = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--module" && i + 1 < argv.length) {
      moduleFilter = argv[++i];
    } else if (a === "--shared-dts" && i + 1 < argv.length) {
      sharedDts = argv[++i];
    } else if (a === "--project" && i + 1 < argv.length) {
      projectDir = path.resolve(argv[++i]);
    } else if (a === "--node-modules" && i + 1 < argv.length) {
      nodeModulesDir = path.resolve(argv[++i]);
    } else if (a === "--lexical-only") {
      forceLexical = true;
    } else if (!a.startsWith("--") && !outDir) {
      outDir = path.resolve(a);
    }
  }
  if (!outDir) {
    console.error(
      "Usage: node audit_unknowns.mjs <out-dir> [--module <substr>] [--shared-dts <file>] [--project <dir>] [--node-modules <dir>]",
    );
    process.exit(1);
  }
  return {
    outDir,
    moduleFilter,
    sharedDts,
    projectDir,
    nodeModulesDir,
    forceLexical,
  };
}

function tryLoadTypeScript(outDir, projectDir, nodeModulesDir, forceLexical) {
  if (forceLexical) return null;
  const req = createRequire(import.meta.url);
  const candidates = [];
  if (nodeModulesDir) {
    candidates.push(path.join(nodeModulesDir, "typescript"));
  }
  if (projectDir) {
    candidates.push(path.join(projectDir, "node_modules/typescript"));
  }
  for (const base of [outDir, process.cwd()]) {
    let cur = path.resolve(base);
    for (let depth = 0; depth < 5; depth++) {
      candidates.push(path.join(cur, "node_modules/typescript"));
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  for (const cand of candidates) {
    if (existsSync(cand)) {
      try {
        return req(cand);
      } catch {
        // try next candidate
      }
    }
  }
  try {
    return req("typescript");
  } catch {
    return null;
  }
}

function astHasUnknownKeyword(ts, typeNode) {
  if (!typeNode) return true;
  if (ts.isTypePredicateNode(typeNode)) {
    // Only inspect the narrowed target type (`x is Target`), not the parameter identifier `x`
    return typeNode.type ? astHasUnknownKeyword(ts, typeNode.type) : false;
  }
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (node.kind === ts.SyntaxKind.UnknownKeyword) {
      found = true;
      return;
    }
    if (ts.isTypePredicateNode(node)) {
      if (node.type) visit(node.type);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(typeNode);
  return found;
}

function analyzeFileWithTsAst(ts, filePath, dtsText) {
  const sf = ts.createSourceFile(
    filePath,
    dtsText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const items = [];
  for (const stmt of sf.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExported = Boolean(
      mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
    );
    if (!isExported) continue;

    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const unkParams = [];
      for (const p of stmt.parameters) {
        const rawName = p.name.getText(sf);
        const label =
          (p.dotDotDotToken ? "..." : "") +
          rawName +
          (p.questionToken ? "?" : "");
        if (astHasUnknownKeyword(ts, p.type)) {
          unkParams.push(label);
        }
      }
      const unkRet = astHasUnknownKeyword(ts, stmt.type);
      const totalSlots = stmt.parameters.length + 1;
      const unknownSlots = unkParams.length + (unkRet ? 1 : 0);
      const parts = [];
      if (unkParams.length > 0) parts.push(`params(${unkParams.join(", ")})`);
      if (unkRet) parts.push("return");
      items.push({
        kind: "function",
        name: stmt.name.text,
        totalSlots,
        unknownSlots,
        detail: parts.join(", "),
      });
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const unk = astHasUnknownKeyword(ts, decl.type);
        items.push({
          kind: "const",
          name: decl.name.text,
          totalSlots: 1,
          unknownSlots: unk ? 1 : 0,
          detail: unk ? "value: unknown" : "",
        });
      }
    }
  }
  return items;
}

// ---- Structural zero-dependency lexical fallback ----

function skipString(text, i) {
  const quote = text[i];
  i++;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) {
      return i + 1;
    }
    i++;
  }
  return i;
}

function stripCommentsPreservingStrings(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      const end = skipString(text, i);
      out += text.slice(i, end);
      i = end;
    } else if (c === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function stepDelimiters(text, i, state) {
  const c = text[i];
  if (c === '"' || c === "'" || c === "`") {
    return skipString(text, i);
  }
  if (c === "=" && text[i + 1] === ">") {
    return i + 2;
  }
  if (c === "(") state.paren++;
  else if (c === ")") state.paren = Math.max(0, state.paren - 1);
  else if (c === "{") state.brace++;
  else if (c === "}") state.brace = Math.max(0, state.brace - 1);
  else if (c === "[") state.bracket++;
  else if (c === "]") state.bracket = Math.max(0, state.bracket - 1);
  else if (c === "<") state.angle++;
  else if (c === ">") state.angle = Math.max(0, state.angle - 1);
  return i + 1;
}

function atTopLevel(state) {
  return (
    state.paren === 0 &&
    state.brace === 0 &&
    state.bracket === 0 &&
    state.angle === 0
  );
}

function splitTopLevel(str, sep) {
  const parts = [];
  const state = { paren: 0, brace: 0, bracket: 0, angle: 0 };
  let start = 0;
  let i = 0;
  while (i < str.length) {
    if (atTopLevel(state) && str[i] === sep) {
      parts.push(str.slice(start, i).trim());
      i++;
      start = i;
      continue;
    }
    i = stepDelimiters(str, i, state);
  }
  const tail = str.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function indexOfTopLevelColon(str) {
  const state = { paren: 0, brace: 0, bracket: 0, angle: 0 };
  let i = 0;
  while (i < str.length) {
    if (atTopLevel(state) && str[i] === ":") {
      return i;
    }
    i = stepDelimiters(str, i, state);
  }
  return -1;
}

function isIdentChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function hasUnknownToken(typeText, isReturnSlot = false) {
  let trimmed = typeText.trim();
  if (isReturnSlot) {
    // Strip leading type-predicate parameter subject (`<ident> is <Type>` or `asserts <ident> is <Type>`)
    const predMatch = trimmed.match(
      /^(?:asserts\s+)?(?:this|[A-Za-z_$][A-Za-z0-9_$]*)\s+is\s+([\s\S]+)$/,
    );
    if (predMatch) {
      trimmed = predMatch[1].trim();
    }
  }
  let i = 0;
  while (i < trimmed.length) {
    const c = trimmed[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipString(trimmed, i);
      continue;
    }
    if (
      trimmed.startsWith("unknown", i) &&
      !isIdentChar(trimmed[i - 1]) &&
      !isIdentChar(trimmed[i + 7])
    ) {
      const prev = trimmed.slice(0, i).trimEnd();
      const after = trimmed.slice(i + 7).trimStart();
      const prevChar = prev[prev.length - 1];
      const isSpread = prev.endsWith("...");
      const prevBeforeSpread = isSpread ? prev.slice(0, -3).trimEnd() : prev;
      const binderLeadChar = prevBeforeSpread[prevBeforeSpread.length - 1];
      const hasColonLabel = after.startsWith(":") || /^\?\s*:/.test(after);
      const isBindingLabel =
        hasColonLabel &&
        (binderLeadChar === "{" ||
          binderLeadChar === ";" ||
          binderLeadChar === "," ||
          binderLeadChar === "[" ||
          binderLeadChar === "(" ||
          /(?:^|[{;,[(])\s*readonly$/.test(prevBeforeSpread));
      const isQualifiedMember = !isSpread && prevChar === ".";
      const isInlinePredicateSubject =
        /^is\b/.test(after) && (prev.endsWith("=>") || prev.endsWith(":"));
      if (
        !isBindingLabel &&
        !isQualifiedMember &&
        !isInlinePredicateSubject
      ) {
        return true;
      }
      i += 7;
      continue;
    }
    i++;
  }
  return false;
}

function parseExportStatements(dtsText) {
  const stripped = stripCommentsPreservingStrings(dtsText);
  const stmts = [];
  let i = 0;
  while (i < stripped.length) {
    while (i < stripped.length && /\s/.test(stripped[i])) i++;
    if (i >= stripped.length) break;

    const isExportFn = stripped.startsWith("export function ", i);
    const isExportConst = stripped.startsWith("export const ", i);
    const state = { paren: 0, brace: 0, bracket: 0, angle: 0 };
    const start = i;
    while (i < stripped.length) {
      if (atTopLevel(state) && stripped[i] === ";") {
        i++;
        break;
      }
      i = stepDelimiters(stripped, i, state);
    }
    if (isExportFn || isExportConst) {
      const normalized = stripped
        .slice(start, i)
        .replace(/\s+/g, " ")
        .trim();
      if (normalized.endsWith(";")) {
        stmts.push(normalized);
      }
    }
  }
  return stmts;
}

function analyzeStatementLexical(stmt) {
  if (stmt.startsWith("export const ")) {
    const rest = stmt.slice("export const ".length, -1).trim();
    const colonIdx = indexOfTopLevelColon(rest);
    if (colonIdx === -1) return null;
    const name = rest.slice(0, colonIdx).trim();
    const typeStr = rest.slice(colonIdx + 1).trim();
    const unk = hasUnknownToken(typeStr, false);
    return {
      kind: "const",
      name,
      totalSlots: 1,
      unknownSlots: unk ? 1 : 0,
      detail: unk ? "value: unknown" : "",
    };
  }
  if (stmt.startsWith("export function ")) {
    let rest = stmt.slice("export function ".length, -1).trim();
    const nameMatch = rest.match(/^([A-Za-z0-9_$]+)/);
    if (!nameMatch) return null;
    const name = nameMatch[1];
    rest = rest.slice(name.length).trim();
    if (rest.startsWith("<")) {
      const state = { paren: 0, brace: 0, bracket: 0, angle: 0 };
      let idx = 0;
      while (idx < rest.length) {
        idx = stepDelimiters(rest, idx, state);
        if (state.angle === 0) break;
      }
      rest = rest.slice(idx).trim();
    }
    if (!rest.startsWith("(")) return null;
    const state = { paren: 0, brace: 0, bracket: 0, angle: 0 };
    let idx = 0;
    let closeParen = -1;
    while (idx < rest.length) {
      idx = stepDelimiters(rest, idx, state);
      if (state.paren === 0) {
        closeParen = idx - 1;
        break;
      }
    }
    if (closeParen === -1) return null;
    const paramsStr = rest.slice(1, closeParen).trim();
    const retPart = rest.slice(closeParen + 1).replace(/^:\s*/, "").trim();
    const params = paramsStr ? splitTopLevel(paramsStr, ",") : [];
    const unkParams = [];
    for (const p of params) {
      const colonIdx = indexOfTopLevelColon(p);
      const pName = colonIdx >= 0 ? p.slice(0, colonIdx).trim() : p;
      const pType = colonIdx >= 0 ? p.slice(colonIdx + 1).trim() : "unknown";
      if (hasUnknownToken(pType, false)) unkParams.push(pName);
    }
    const unkRet = hasUnknownToken(retPart, true);
    const totalSlots = params.length + 1;
    const unknownSlots = unkParams.length + (unkRet ? 1 : 0);
    const parts = [];
    if (unkParams.length > 0) parts.push(`params(${unkParams.join(", ")})`);
    if (unkRet) parts.push("return");
    return {
      kind: "function",
      name,
      totalSlots,
      unknownSlots,
      detail: parts.join(", "),
    };
  }
  return null;
}

const {
  outDir,
  moduleFilter,
  sharedDts,
  projectDir,
  nodeModulesDir,
  forceLexical,
} = parseArgs(process.argv.slice(2));
const ts = tryLoadTypeScript(outDir, projectDir, nodeModulesDir, forceLexical);
const manifestPath = path.join(outDir, "cljs-dts-modules.txt");
const expectedFiles = existsSync(manifestPath)
  ? new Set(
      (await readFile(manifestPath, "utf8"))
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((mod) => `${mod}.d.ts`),
    )
  : null;
const files = (await readdir(outDir))
  .filter(
    (f) =>
      f.endsWith(".d.ts") &&
      (expectedFiles ? expectedFiles.has(f) : f !== sharedDts) &&
      (!moduleFilter || f.includes(moduleFilter)),
  )
  .sort();

let grandTotalExports = 0;
let grandFullyTypedExports = 0;
let grandTotalSlots = 0;
let grandUnknownSlots = 0;

for (const file of files) {
  const fullPath = path.join(outDir, file);
  const text = await readFile(fullPath, "utf8");
  const infos = ts
    ? analyzeFileWithTsAst(ts, fullPath, text)
    : parseExportStatements(text)
        .map(analyzeStatementLexical)
        .filter(Boolean);

  let modSlots = 0;
  let modUnkSlots = 0;
  let modFullyTyped = 0;
  const untypedItems = [];

  for (const info of infos) {
    modSlots += info.totalSlots;
    modUnkSlots += info.unknownSlots;
    if (info.unknownSlots === 0) {
      modFullyTyped++;
    } else {
      untypedItems.push(`  - ${info.name}: ${info.detail}`);
    }
  }

  grandTotalExports += infos.length;
  grandFullyTypedExports += modFullyTyped;
  grandTotalSlots += modSlots;
  grandUnknownSlots += modUnkSlots;

  const typedSlots = modSlots - modUnkSlots;
  const pct = modSlots > 0 ? ((typedSlots / modSlots) * 100).toFixed(1) : "100.0";
  console.log(
    `${file}: ${modFullyTyped}/${infos.length} fully-typed signatures | ${typedSlots}/${modSlots} typed slots (${pct}%)`,
  );
  if (moduleFilter && untypedItems.length > 0) {
    for (const line of untypedItems) console.log(line);
  }
}

const grandTypedSlots = grandTotalSlots - grandUnknownSlots;
const grandPct =
  grandTotalSlots > 0
    ? ((grandTypedSlots / grandTotalSlots) * 100).toFixed(1)
    : "100.0";
console.log(
  `\nTOTAL (${files.length} modules): ${grandFullyTypedExports}/${grandTotalExports} fully-typed signatures | ${grandTypedSlots}/${grandTotalSlots} typed slots (${grandPct}%), ${grandUnknownSlots} unknown slots remaining.`,
);
