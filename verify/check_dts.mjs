#!/usr/bin/env node
/**
 * TypeScript 7 declaration & optional consumer verification suite.
 *
 * Usage:
 *   node verify/check_dts.mjs <out-dir> [--project <dir>] [--config <file>] [--consumer <path>] [--module-prefix <prefix>] [--node-modules <dir>]
 *
 * Checks:
 *  1. Zero explicit `any` keywords across all generated `.d.ts` files (TS 7 AST).
 *  2. Zero `Set<` / `ReadonlySet<` across all generated `.d.ts` files (TS 7 AST).
 *  3. Formatting invariants on every `.d.ts` file:
 *     - No tab characters (`\t`)
 *     - Trailing newline (`\n`)
 *     - No unescaped `* /` inside JSDoc (syntactic diagnostics + scanner trivia check)
 *     - No redundant JSDoc type tags (`@param {`, `@returns {`, `@type {`)
 *  4. Type-check `<out-dir>/**\/*.d.ts` with TS 7 `tsc`
 *     (`strict: true`, `exactOptionalPropertyTypes: true`, `skipLibCheck: false`, `noEmit: true`).
 *  5. If `--consumer <path>` is supplied, compile it against `<out-dir>` with both TS 7 Compiler API
 *     (Pass A + Pass B `@ts-expect-error [TSxxxx]` verification) and TS 7 `tsc`.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { importTs7Submodule, resolveTypeScript7 } from "./ts7_loader.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MAX_REPORTED_PER_CHECK = 25;

function parseArgs(argv) {
  let outDir = null;
  let projectDir = null;
  let configPath = null;
  let consumerPath = null;
  let modulePrefix = null;
  let nodeModulesDir = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--project" || arg === "--worktree") && i + 1 < argv.length) {
      projectDir = path.resolve(argv[++i]);
    } else if (arg === "--config" && i + 1 < argv.length) {
      configPath = path.resolve(argv[++i]);
    } else if (arg === "--consumer" && i + 1 < argv.length) {
      consumerPath = path.resolve(argv[++i]);
    } else if (arg === "--module-prefix" && i + 1 < argv.length) {
      modulePrefix = argv[++i];
    } else if (arg === "--node-modules" && i + 1 < argv.length) {
      nodeModulesDir = path.resolve(argv[++i]);
    } else if (!arg.startsWith("--") && outDir === null) {
      outDir = path.resolve(arg);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (!outDir) {
    throw new Error(
      "Usage: node verify/check_dts.mjs <out-dir> [--project <dir>] [--config <file>] [--consumer <path>] [--module-prefix <prefix>] [--node-modules <dir>]",
    );
  }
  const resolvedProjectDir = projectDir ?? process.cwd();
  return {
    outDir,
    projectDir: resolvedProjectDir,
    explicitNodeModulesDir: nodeModulesDir,
    consumerPath,
    modulePrefix:
      modulePrefix ?? detectModulePrefix(resolvedProjectDir, configPath),
  };
}

function stripEdnComments(text) {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (esc) {
        esc = false;
      } else if (c === "\\") {
        esc = true;
      } else if (c === '"') {
        inStr = false;
      }
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === ";") {
      while (i < text.length && text[i] !== "\n") {
        i++;
      }
      out += "\n";
    } else {
      out += c;
    }
  }
  return out;
}

function extractModulePrefixFromEdn(rawText) {
  const txt = stripEdnComments(rawText);
  const strMatch = txt.match(/:module-prefix\s+"([^"]+)"/);
  if (strMatch && strMatch[1]) {
    return strMatch[1];
  }
  const kwMatch = txt.match(/:module-prefix\s+:?([A-Za-z0-9._/-]+)/);
  if (kwMatch && kwMatch[1]) {
    return kwMatch[1];
  }
  return null;
}

function detectModulePrefix(projectDir, explicitConfigPath) {
  if (explicitConfigPath) {
    if (!existsSync(explicitConfigPath)) {
      throw new Error(`Cannot read --config file: ${explicitConfigPath}`);
    }
    const raw = readFileSync(explicitConfigPath, "utf8");
    const found = extractModulePrefixFromEdn(raw);
    if (found) {
      return found;
    }
  }
  const candidates = [
    path.join(projectDir, "cljs-ts.edn"),
    path.join(projectDir, "shadow-cljs.edn"),
  ];
  for (const p of candidates) {
    if (!existsSync(p) || p === explicitConfigPath) {
      continue;
    }
    try {
      const found = extractModulePrefixFromEdn(readFileSync(p, "utf8"));
      if (found) {
        return found;
      }
    } catch {
      // ignore unreadable implicit config
    }
  }
  return "cljs";
}

function parseJsonc(text) {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inStr) {
      out += c;
      if (esc) {
        esc = false;
      } else if (c === "\\") {
        esc = true;
      } else if (c === '"') {
        inStr = false;
      }
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") {
        i++;
      }
      out += "\n";
    } else if (c === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        i++;
      }
      i++;
    } else {
      out += c;
    }
  }
  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(withoutTrailingCommas);
}

async function loadTypeScript7(explicitNodeModulesDir, fallbackDirs) {
  const info = resolveTypeScript7(explicitNodeModulesDir, fallbackDirs);
  const [syncMod, astMod, isMod, scanMod] = await Promise.all([
    importTs7Submodule(info.pkgDir, "dist/api/sync/api.js"),
    importTs7Submodule(info.pkgDir, "dist/ast/index.js"),
    importTs7Submodule(info.pkgDir, "dist/ast/is.js"),
    importTs7Submodule(info.pkgDir, "dist/ast/scanner.js"),
  ]);
  return {
    version: info.version,
    tscBin: info.tscBin,
    API: syncMod.API,
    flattenDiagnosticMessage: syncMod.flattenDiagnosticMessage,
    LanguageVariant: astMod.LanguageVariant,
    SyntaxKind: astMod.SyntaxKind,
    createScanner: scanMod.createScanner,
    isExpressionWithTypeArguments: isMod.isExpressionWithTypeArguments,
    isIdentifier: isMod.isIdentifier,
    isQualifiedName: isMod.isQualifiedName,
    isTypeReferenceNode: isMod.isTypeReferenceNode,
  };
}

async function collectDtsFiles(directory) {
  const results = [];
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".d.ts")) {
        results.push(fullPath);
      }
    }
  }
  await walk(directory);
  return results.sort();
}

function reportViolations(label, items) {
  if (items.length === 0) {
    console.log(`✓ ${label}: 0 violations`);
    return true;
  }
  console.error(`✗ ${label}: ${items.length} violation(s)`);
  for (const item of items.slice(0, MAX_REPORTED_PER_CHECK)) {
    console.error(`  ${item}`);
  }
  if (items.length > MAX_REPORTED_PER_CHECK) {
    console.error(
      `  ... and ${items.length - MAX_REPORTED_PER_CHECK} more violation(s)`,
    );
  }
  return false;
}

function getLineAndCol(text, index) {
  let line = 1;
  let lastNl = -1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, col: index - lastNl };
}

function typeNameText(ts7, entityName) {
  if (ts7.isIdentifier(entityName)) {
    return entityName.text;
  }
  if (ts7.isQualifiedName(entityName)) {
    return entityName.right.text;
  }
  return "";
}

function diagMessageText(ts7, diag) {
  if (typeof diag.text === "string") {
    return diag.text;
  }
  if (diag.messageText !== undefined) {
    return ts7.flattenDiagnosticMessage(diag.messageText, " ");
  }
  return String(diag);
}

async function runStaticChecks(api, ts7, dtsFiles) {
  const anyViolations = [];
  const setViolations = [];
  const tabViolations = [];
  const newlineViolations = [];
  const jsdocCloseViolations = [];
  const jsdocTypeTagViolations = [];

  for (const filePath of dtsFiles) {
    const content = await readFile(filePath, "utf8");
    const relName = path.basename(filePath);

    // Trailing newline invariant
    if (content.length === 0 || !content.endsWith("\n")) {
      newlineViolations.push(`${relName}: missing trailing newline`);
    }

    // Tab character invariant
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const tabIdx = lines[i].indexOf("\t");
      if (tabIdx !== -1) {
        tabViolations.push(`${relName}:${i + 1}:${tabIdx + 1}: tab character`);
      }
    }

    // Scan trivia/comments for JSDoc invariants:
    //  - No redundant `@param {`, `@returns {`, `@type {`
    //  - No unescaped `*/` prematurely terminating a JSDoc comment
    const scanner = ts7.createScanner(
      /* skipTrivia */ false,
      ts7.LanguageVariant.Standard,
      content,
    );
    let prevWasJsdoc = false;
    while (true) {
      const token = scanner.scan();
      if (token === ts7.SyntaxKind.EndOfFile) {
        break;
      }
      if (token === ts7.SyntaxKind.MultiLineCommentTrivia) {
        const startPos = scanner.getTokenStart();
        const text = scanner.getTokenText();
        if (text.startsWith("/**")) {
          const tagPattern = /@(param|returns|type)\s*\{/g;
          let m;
          while ((m = tagPattern.exec(text)) !== null) {
            const { line, col } = getLineAndCol(content, startPos + m.index);
            jsdocTypeTagViolations.push(
              `${relName}:${line}:${col}: redundant JSDoc @${m[1]} {type} tag`,
            );
          }
          const firstClose = text.indexOf("*/");
          if (firstClose !== -1 && firstClose < text.length - 2) {
            const { line, col } = getLineAndCol(content, startPos + firstClose);
            jsdocCloseViolations.push(
              `${relName}:${line}:${col}: unescaped '*/' inside JSDoc`,
            );
          }
          prevWasJsdoc = true;
        } else {
          prevWasJsdoc = false;
        }
      } else if (
        token === ts7.SyntaxKind.WhitespaceTrivia ||
        token === ts7.SyntaxKind.NewLineTrivia
      ) {
        // Keep prevWasJsdoc state across whitespace/newlines
      } else {
        if (
          prevWasJsdoc &&
          (token === ts7.SyntaxKind.AsteriskToken ||
            token === ts7.SyntaxKind.SlashToken)
        ) {
          const pos = scanner.getTokenStart();
          const { line, col } = getLineAndCol(content, pos);
          jsdocCloseViolations.push(
            `${relName}:${line}:${col}: stray '${scanner.getTokenText()}' immediately after JSDoc (possible unescaped '*/')`,
          );
        }
        prevWasJsdoc = false;
      }
    }

    // Parse with TypeScript 7 AST and walk for explicit `any` and `Set<...>` / `ReadonlySet<...>`
    const retained = api.createSourceFile(filePath, content);
    try {
      const sourceFile = retained.sourceFile;
      const seenSetPositions = new Set();
      const visit = (node) => {
        if (node.kind === ts7.SyntaxKind.AnyKeyword) {
          const { line, character } = sourceFile.getLineAndCharacterOfPosition(
            node.getStart(sourceFile),
          );
          anyViolations.push(`${relName}:${line + 1}:${character + 1}`);
        } else if (ts7.isTypeReferenceNode(node)) {
          const name = typeNameText(ts7, node.typeName);
          if (name === "Set" || name === "ReadonlySet") {
            const start = node.getStart(sourceFile);
            seenSetPositions.add(start);
            const { line, character } =
              sourceFile.getLineAndCharacterOfPosition(start);
            setViolations.push(
              `${relName}:${line + 1}:${character + 1}: forbidden ${name}<...> type`,
            );
          }
        } else if (ts7.isExpressionWithTypeArguments(node)) {
          const expr = node.expression;
          const name = ts7.isIdentifier(expr) ? expr.text : "";
          if (name === "Set" || name === "ReadonlySet") {
            const start = node.getStart(sourceFile);
            if (!seenSetPositions.has(start)) {
              const { line, character } =
                sourceFile.getLineAndCharacterOfPosition(start);
              setViolations.push(
                `${relName}:${line + 1}:${character + 1}: forbidden ${name}<...> heritage type`,
              );
            }
          }
        }
        node.forEachChild(visit);
      };
      sourceFile.forEachChild(visit);
    } finally {
      retained.dispose();
    }
  }

  // Syntactic diagnostic pass over all .d.ts files (catches premature `*/` breaking TS syntax)
  const synProg = api.createProgram(dtsFiles, {
    noEmit: true,
    skipLibCheck: false,
  });
  try {
    for (const diag of synProg.getSyntacticDiagnostics()) {
      const relName = diag.fileName ? path.basename(diag.fileName) : "<dts>";
      const line = (diag.startPosition?.line ?? 0) + 1;
      const col = (diag.startPosition?.character ?? 0) + 1;
      jsdocCloseViolations.push(
        `${relName}:${line}:${col}: parse error (${diagMessageText(ts7, diag)})`,
      );
    }
  } finally {
    synProg.dispose();
  }

  let allOk = true;
  allOk = reportViolations("Zero explicit `any` keywords (AST)", anyViolations) && allOk;
  allOk = reportViolations("Zero `Set<` / `ReadonlySet<` types (AST)", setViolations) && allOk;
  allOk = reportViolations("Formatting: no tab characters", tabViolations) && allOk;
  allOk = reportViolations("Formatting: trailing newline", newlineViolations) && allOk;
  allOk = reportViolations("Formatting: no unescaped `*/` in JSDoc", jsdocCloseViolations) && allOk;
  allOk = reportViolations("Formatting: no redundant `@param`/`@returns`/`@type` JSDoc types", jsdocTypeTagViolations) && allOk;
  return allOk;
}

async function withTempTsconfig(projectDir, outDir, modulePrefix, includeFiles, fn) {
  const baseConfigPath = path.join(projectDir, "tsconfig.base.json");
  const tempDir = await mkdtemp(path.join(tmpdir(), "blood-cljs-dts-"));
  const configPath = path.join(tempDir, "tsconfig.json");
  try {
    const mergedPaths = {};
    if (existsSync(baseConfigPath)) {
      try {
        const baseCfg = parseJsonc(await readFile(baseConfigPath, "utf8"));
        const baseUrlDir = path.resolve(
          projectDir,
          baseCfg?.compilerOptions?.baseUrl ?? ".",
        );
        const rawPaths = baseCfg?.compilerOptions?.paths ?? {};
        for (const [pattern, targets] of Object.entries(rawPaths)) {
          if (Array.isArray(targets)) {
            mergedPaths[pattern] = targets.map((t) =>
              path.isAbsolute(t) ? t : path.resolve(baseUrlDir, t),
            );
          }
        }
      } catch {
        // leave mergedPaths empty if base tsconfig uses non-standard syntax; extends will report parse diagnostics
      }
    }
    const cleanPrefix = modulePrefix.replace(/\/+$/, "");
    mergedPaths[`${cleanPrefix}/*`] = [path.join(outDir, "*")];

    const projectNodeModules = path.join(projectDir, "node_modules");
    if (existsSync(projectNodeModules) && !mergedPaths["*"]) {
      mergedPaths["*"] = [
        path.join(projectNodeModules, "*"),
        path.join(projectNodeModules, "@types/*"),
      ];
    }

    const tsconfig = {
      compilerOptions: {
        allowJs: false,
        incremental: false,
        noEmit: true,
        paths: mergedPaths,
        exactOptionalPropertyTypes: true,
        skipLibCheck: false,
        strict: true,
      },
      include: includeFiles,
      exclude: [projectNodeModules],
    };
    if (existsSync(baseConfigPath)) {
      tsconfig.extends = baseConfigPath;
    }
    await writeFile(configPath, JSON.stringify(tsconfig, null, 2));
    return await fn(configPath);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function runTsc(tscBin, projectDir, outDir, modulePrefix, includeFiles, label) {
  return await withTempTsconfig(
    projectDir,
    outDir,
    modulePrefix,
    includeFiles,
    async (configPath) => {
      const result = spawnSync(tscBin, ["-p", configPath], {
        encoding: "utf8",
        maxBuffer: 20 * 1024 * 1024,
      });
      if (result.status === 0) {
        console.log(`✓ ${label}: 0 errors`);
        return true;
      }
      console.error(`✗ ${label}: exited with status ${result.status}`);
      if (result.stdout) {
        console.error(result.stdout.trimEnd());
      }
      if (result.stderr) {
        console.error(result.stderr.trimEnd());
      }
      return false;
    },
  );
}

/**
 * Parses `// @ts-expect-error [TSxxxx|TSyyyy] ...` directives from a consumer `.ts` fixture.
 */
function parseExpectErrorDirectives(sourceText) {
  const lines = sourceText.split("\n");
  const directives = [];
  const malformed = [];
  const strippedLines = [...lines];

  const directiveRe = /^(\s*)\/\/\s*@ts-expect-error\b(.*)$/;
  const codeBracketRe = /^\s*\[(TS\d+(?:\s*\|\s*TS\d+)*)\]/;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(directiveRe);
    if (!match) {
      continue;
    }
    const lineNum = i + 1;
    const rest = match[2];
    const codeMatch = rest.match(codeBracketRe);
    if (!codeMatch) {
      malformed.push(
        `line ${lineNum}: @ts-expect-error must specify expected error code(s) as [TSxxxx] or [TSxxxx|TSyyyy]`,
      );
      continue;
    }
    const expectedCodes = codeMatch[1]
      .split("|")
      .map((part) => Number.parseInt(part.trim().slice(2), 10));
    directives.push({
      directiveLine: lineNum,
      targetLine: lineNum + 1,
      expectedCodes,
      raw: lines[i].trim(),
    });
    strippedLines[i] = `${match[1]}// [stripped @ts-expect-error for Pass B verification]`;
  }

  return {
    directives,
    malformed,
    strippedSource: strippedLines.join("\n"),
  };
}

function formatDiagnostic(ts7, diag) {
  const msg = diagMessageText(ts7, diag);
  if (diag.fileName && diag.startPosition) {
    const line = diag.startPosition.line + 1;
    const col = diag.startPosition.character + 1;
    return `${path.basename(diag.fileName)}:${line}:${col} TS${diag.code}: ${msg}`;
  }
  return `TS${diag.code}: ${msg}`;
}

function collectPreEmitDiagnostics(program, targetFile) {
  if (targetFile) {
    return [
      ...program.getSyntacticDiagnostics(targetFile),
      ...program.getSemanticDiagnostics(targetFile),
    ];
  }
  return [
    ...program.getConfigFileParsingDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];
}

async function runConsumerCompilerApiCheck(
  api,
  ts7,
  worktree,
  outDir,
  modulePrefix,
  consumerPath,
) {
  const consumerSource = await readFile(consumerPath, "utf8");
  const { directives, malformed, strippedSource } =
    parseExpectErrorDirectives(consumerSource);

  if (malformed.length > 0) {
    reportViolations("Consumer @ts-expect-error directive format", malformed);
    return false;
  }
  if (directives.length === 0) {
    console.error(
      `✗ Consumer @ts-expect-error check: found 0 @ts-expect-error directives in ${consumerPath}`,
    );
    return false;
  }

  const normalizedConsumer = path.resolve(consumerPath);
  return await withTempTsconfig(
    worktree,
    outDir,
    modulePrefix,
    [path.join(outDir, "**/*.d.ts"), normalizedConsumer],
    async (configPath) => {
      let snapA = null;
      try {
        // Pass A: Original consumer file (directives active) -> must have 0 diagnostics
        snapA = api.createSnapshot({
          openProjects: [configPath],
        });
        const projectA = snapA.getConfiguredProject(configPath);
        if (!projectA) {
          throw new Error(`Failed to open TS 7 project ${configPath}`);
        }
        const diagsA = collectPreEmitDiagnostics(projectA.program);
        const passAOk = reportViolations(
          "TS 7 Compiler API Pass A (positive consumer code + active @ts-expect-error)",
          diagsA.map((d) => formatDiagnostic(ts7, d)),
        );

        // Pass B: Directives stripped via runWithTemporaryFileUpdate -> every directive target line must emit an expected TS code
        let diagsB = [];
        api.runWithTemporaryFileUpdate(
          snapA,
          normalizedConsumer,
          strippedSource,
          (snapB) => {
            const projectB = snapB.getConfiguredProject(configPath);
            if (!projectB) {
              throw new Error(
                `Failed to open TS 7 updated project ${configPath}`,
              );
            }
            diagsB = collectPreEmitDiagnostics(
              projectB.program,
              normalizedConsumer,
            );
          },
        );

        const diagsByLine = new Map();
        for (const diag of diagsB) {
          if (!diag.startPosition) {
            continue;
          }
          const lineNum = diag.startPosition.line + 1;
          if (!diagsByLine.has(lineNum)) {
            diagsByLine.set(lineNum, []);
          }
          diagsByLine.get(lineNum).push(diag);
        }

        const passBViolations = [];
        const expectedTargetLines = new Set();

        for (const dir of directives) {
          expectedTargetLines.add(dir.targetLine);
          const lineDiags = diagsByLine.get(dir.targetLine) ?? [];
          if (lineDiags.length === 0) {
            passBViolations.push(
              `line ${dir.directiveLine} -> target line ${dir.targetLine}: expected [${dir.expectedCodes.map((c) => `TS${c}`).join("|")}], but got 0 diagnostics`,
            );
            continue;
          }
          for (const diag of lineDiags) {
            if (!dir.expectedCodes.includes(diag.code)) {
              const msg = diagMessageText(ts7, diag);
              passBViolations.push(
                `line ${dir.directiveLine} -> target line ${dir.targetLine}: expected [${dir.expectedCodes.map((c) => `TS${c}`).join("|")}], got unexpected TS${diag.code}: ${msg}`,
              );
            }
          }
        }

        for (const [lineNum, lineDiags] of diagsByLine.entries()) {
          if (!expectedTargetLines.has(lineNum)) {
            for (const diag of lineDiags) {
              passBViolations.push(
                `unguarded line ${lineNum}: ${formatDiagnostic(ts7, diag)}`,
              );
            }
          }
        }

        const passBOk = reportViolations(
          `TS 7 Compiler API Pass B (${directives.length} @ts-expect-error codes verified)`,
          passBViolations,
        );

        return passAOk && passBOk;
      } finally {
        snapA?.dispose();
      }
    },
  );
}

let exitCode = 0;
try {
  const {
    outDir,
    projectDir,
    explicitNodeModulesDir,
    consumerPath,
    modulePrefix,
  } = parseArgs(process.argv.slice(2));
  const ts7 = await loadTypeScript7(explicitNodeModulesDir, [
    path.join(projectDir, "node_modules"),
    path.join(process.cwd(), "node_modules"),
    path.resolve(SCRIPT_DIR, "../node_modules"),
  ]);

  const dtsFiles = await collectDtsFiles(outDir);
  if (dtsFiles.length === 0) {
    throw new Error(`No .d.ts files found in ${outDir}`);
  }
  console.log(
    `Checking ${dtsFiles.length} declaration file(s) in ${outDir} (TS ${ts7.version})`,
  );

  let staticOk = false;
  let consumerApiOk = true;
  const api = new ts7.API({ cwd: projectDir });
  try {
    staticOk = await runStaticChecks(api, ts7, dtsFiles);
    if (consumerPath) {
      consumerApiOk = await runConsumerCompilerApiCheck(
        api,
        ts7,
        projectDir,
        outDir,
        modulePrefix,
        consumerPath,
      );
    }
  } finally {
    // Close the TS 7 API server process before spawning `tsc` so only one native TS 7 process runs at a time.
    api.close();
  }

  const tscDtsOk = await runTsc(
    ts7.tscBin,
    projectDir,
    outDir,
    modulePrefix,
    [path.join(outDir, "**/*.d.ts")],
    "tsc on <out-dir>/**/*.d.ts",
  );
  let tscConsumerOk = true;
  if (consumerPath) {
    tscConsumerOk = await runTsc(
      ts7.tscBin,
      projectDir,
      outDir,
      modulePrefix,
      [path.join(outDir, "**/*.d.ts"), consumerPath],
      `tsc on ${path.basename(consumerPath)}`,
    );
  }

  if (!staticOk || !tscDtsOk || !consumerApiOk || !tscConsumerOk) {
    exitCode = 1;
  } else {
    console.log("ALL .d.ts CHECKS PASSED.");
  }
} catch (error) {
  console.error(error instanceof Error ? error.stack : error);
  exitCode = 1;
}

process.exit(exitCode);
