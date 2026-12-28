#!/usr/bin/env node
/**
 * Runtime <-> .d.ts export parity & declaration-kind verification.
 *
 * Usage:
 *   node verify/check_exports.mjs <out-dir> [--node-modules <dir>] [--shared-dts <file>]
 *
 * Checks:
 *  1. cljs-dts-modules.txt exists and is non-empty.
 *  2. Exact .d.ts module set (excluding the shared `.d.ts` file) matches cljs-dts-modules.txt.
 *  3. For every entry module, declared value export names match Object.keys(require(module.js)).
 *  4. For every export across all entry modules, runtime `typeof runtime[name] === "function"`
 *     vs non-function ("const") matches `.d.ts` `export function <name>` vs `export const <name>`.
 */

import Module, { createRequire } from "node:module";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

function parseArgs(argv) {
  let outDir = null;
  let nodeModulesDir = null;
  let sharedDts = "cljs.shared.d.ts";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--node-modules" && i + 1 < argv.length) {
      nodeModulesDir = path.resolve(argv[++i]);
    } else if (arg === "--shared-dts" && i + 1 < argv.length) {
      sharedDts = argv[++i];
    } else if (!arg.startsWith("--") && outDir === null) {
      outDir = path.resolve(arg);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (!outDir) {
    throw new Error(
      "Usage: node verify/check_exports.mjs <out-dir> [--node-modules <dir>] [--shared-dts <file>]",
    );
  }
  return { outDir, nodeModulesDir, sharedDts };
}

function configureNodePath(nodeModulesDir) {
  if (!nodeModulesDir) {
    return;
  }
  const existing = process.env.NODE_PATH
    ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean)
    : [];
  if (!existing.includes(nodeModulesDir)) {
    existing.unshift(nodeModulesDir);
    process.env.NODE_PATH = existing.join(path.delimiter);
    if (typeof Module._initPaths === "function") {
      Module._initPaths();
    }
  }
}

function loadTypeScript(nodeModulesDir) {
  const req = createRequire(import.meta.url);
  return nodeModulesDir
    ? req(path.join(nodeModulesDir, "typescript"))
    : req("typescript");
}

function hasExportModifier(ts, node) {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(
    modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword),
  );
}

/**
 * Extracts exported value declarations and their kinds ("function" | "const")
 * from a `.d.ts` file using the TypeScript AST.
 */
function declaredValueKinds(ts, declarationPath, sourceText) {
  const sourceFile = ts.createSourceFile(
    declarationPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const kinds = new Map();
  const localKinds = new Map();
  const conflicts = [];

  const record = (name, kind) => {
    const prev = kinds.get(name);
    if (prev && prev !== kind) {
      conflicts.push(`${name} (declared as both ${prev} and ${kind})`);
      return;
    }
    kinds.set(name, kind);
  };

  for (const stmt of sourceFile.statements) {
    const isExported = hasExportModifier(ts, stmt);
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      localKinds.set(stmt.name.text, "function");
      if (isExported) {
        record(stmt.name.text, "function");
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          localKinds.set(decl.name.text, "const");
          if (isExported) {
            record(decl.name.text, "const");
          }
        }
      }
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      // Classes have typeof === "function" at runtime.
      localKinds.set(stmt.name.text, "function");
      if (isExported) {
        record(stmt.name.text, "function");
      }
    }
  }

  for (const stmt of sourceFile.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        if (el.isTypeOnly) {
          continue;
        }
        const exportedName = ts.isStringLiteral(el.name)
          ? el.name.text
          : el.name.text;
        const localName = el.propertyName
          ? ts.isStringLiteral(el.propertyName)
            ? el.propertyName.text
            : el.propertyName.text
          : exportedName;
        const kind = localKinds.get(localName) ?? kinds.get(localName);
        if (kind) {
          record(exportedName, kind);
        }
      }
    }
  }

  return { kinds, conflicts };
}

function difference(left, right) {
  return [...left].filter((value) => !right.has(value)).sort();
}

async function expectedModules(outputDirectory) {
  const manifestPath = path.join(outputDirectory, "cljs-dts-modules.txt");
  const manifest = await readFile(manifestPath, "utf8");
  return manifest
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

async function declarationModules(outputDirectory, sharedDts) {
  const files = await readdir(outputDirectory);
  return files
    .filter((file) => file.endsWith(".d.ts") && file !== sharedDts)
    .map((file) => file.slice(0, -".d.ts".length))
    .sort();
}

async function checkModule(ts, req, outputDirectory, moduleName, stats) {
  const declarationPath = path.join(outputDirectory, `${moduleName}.d.ts`);
  const runtimePath = path.join(outputDirectory, `${moduleName}.js`);
  const declarationSource = await readFile(declarationPath, "utf8");
  const { kinds: declaredKinds, conflicts } = declaredValueKinds(
    ts,
    declarationPath,
    declarationSource,
  );

  const runtimeMod = req(runtimePath);
  const runtimeKeys = Object.keys(runtimeMod);
  const runtimeSet = new Set(runtimeKeys);
  const declaredSet = new Set(declaredKinds.keys());

  const missing = difference(runtimeSet, declaredSet);
  const extra = difference(declaredSet, runtimeSet);
  const kindMismatches = [];

  let moduleFunctions = 0;
  let moduleConsts = 0;

  for (const name of runtimeKeys.sort()) {
    const runtimeKind =
      typeof runtimeMod[name] === "function" ? "function" : "const";
    if (runtimeKind === "function") {
      moduleFunctions++;
    } else {
      moduleConsts++;
    }
    if (declaredKinds.has(name)) {
      const dtsKind = declaredKinds.get(name);
      if (dtsKind !== runtimeKind) {
        kindMismatches.push(
          `${name} (runtime=${runtimeKind}, dts=${dtsKind})`,
        );
      }
    }
  }

  stats.modulesChecked++;
  stats.totalRuntimeExports += runtimeKeys.length;
  stats.totalDeclaredExports += declaredSet.size;
  stats.totalFunctions += moduleFunctions;
  stats.totalConsts += moduleConsts;
  stats.totalMissing += missing.length;
  stats.totalExtra += extra.length;
  stats.totalKindMismatches += kindMismatches.length;
  stats.totalConflicts += conflicts.length;

  const ok =
    missing.length === 0 &&
    extra.length === 0 &&
    kindMismatches.length === 0 &&
    conflicts.length === 0;

  if (ok) {
    console.log(
      `✓ ${moduleName}: ${runtimeKeys.length} runtime exports (${moduleFunctions} function, ${moduleConsts} const)`,
    );
    return true;
  }

  console.error(`✗ ${moduleName}`);
  if (missing.length > 0) {
    console.error(`  missing declarations (${missing.length}): ${missing.join(", ")}`);
  }
  if (extra.length > 0) {
    console.error(
      `  declarations without runtime values (${extra.length}): ${extra.join(", ")}`,
    );
  }
  if (kindMismatches.length > 0) {
    console.error(
      `  kind mismatches (${kindMismatches.length}): ${kindMismatches.join(", ")}`,
    );
  }
  if (conflicts.length > 0) {
    console.error(
      `  conflicting .d.ts declarations (${conflicts.length}): ${conflicts.join(", ")}`,
    );
  }
  return false;
}

let exitCode = 0;
try {
  const { outDir, nodeModulesDir, sharedDts } = parseArgs(process.argv.slice(2));
  configureNodePath(nodeModulesDir);
  const ts = loadTypeScript(nodeModulesDir);
  const req = createRequire(import.meta.url);

  const expectedList = await expectedModules(outDir);
  const actualList = await declarationModules(outDir, sharedDts);
  const expected = new Set(expectedList);
  const actual = new Set(actualList);

  if (expected.size === 0) {
    throw new Error(`No generated declaration modules listed in ${outDir}`);
  }

  const missingModules = difference(expected, actual);
  const unexpectedModules = difference(actual, expected);
  if (missingModules.length > 0) {
    console.error(
      `Missing declaration modules (${missingModules.length}): ${missingModules.join(", ")}`,
    );
    exitCode = 1;
  }
  if (unexpectedModules.length > 0) {
    console.error(
      `Unexpected declaration modules (${unexpectedModules.length}): ${unexpectedModules.join(", ")}`,
    );
    exitCode = 1;
  }

  const stats = {
    modulesExpected: expected.size,
    modulesChecked: 0,
    totalRuntimeExports: 0,
    totalDeclaredExports: 0,
    totalFunctions: 0,
    totalConsts: 0,
    totalMissing: 0,
    totalExtra: 0,
    totalKindMismatches: 0,
    totalConflicts: 0,
  };

  for (const moduleName of expectedList) {
    if (actual.has(moduleName)) {
      const ok = await checkModule(ts, req, outDir, moduleName, stats);
      if (!ok) {
        exitCode = 1;
      }
    }
  }

  console.log(
    `Summary: ${stats.modulesChecked}/${stats.modulesExpected} modules checked, ` +
      `${stats.totalRuntimeExports} runtime exports ` +
      `(${stats.totalFunctions} function, ${stats.totalConsts} const), ` +
      `${stats.totalMissing} missing, ${stats.totalExtra} extra, ` +
      `${stats.totalKindMismatches} kind mismatches, ${stats.totalConflicts} conflicts.`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.stack : error);
  exitCode = 1;
}

process.exit(exitCode);
