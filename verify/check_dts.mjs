#!/usr/bin/env node
/**
 * TypeScript declaration & optional consumer verification suite.
 *
 * Usage:
 *   node verify/check_dts.mjs <out-dir> [--project <dir>] [--consumer <path>]
 *
 * Checks:
 *  1. Zero explicit `any` keywords across all generated `.d.ts` files (TS AST).
 *  2. Zero `Set<` / `ReadonlySet<` across all generated `.d.ts` files (TS AST + token check).
 *  3. Formatting invariants on every `.d.ts` file:
 *     - No tab characters (`\t`)
 *     - Trailing newline (`\n`)
 *     - No unescaped `* /` inside JSDoc (parse diagnostics + stray comment-close scan)
 *     - No redundant JSDoc type tags (`@param {`, `@returns {`, `@type {`)
 *  4. Type-check `<out-dir>/**\/*.d.ts` with `tsc`
 *     (`strict: true`, `exactOptionalPropertyTypes: true`, `skipLibCheck: false`, `noEmit: true`).
 *  5. If `--consumer <path>` is supplied, compile it against `<out-dir>` with both TS Compiler API
 *     (Pass A + Pass B `@ts-expect-error [TSxxxx]` verification) and `tsc`.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

const MAX_REPORTED_PER_CHECK = 25;

function parseArgs(argv) {
  let outDir = null;
  let projectDir = process.cwd();
  let consumerPath = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--project" || arg === "--worktree") && i + 1 < argv.length) {
      projectDir = path.resolve(argv[++i]);
    } else if (arg === "--consumer" && i + 1 < argv.length) {
      consumerPath = path.resolve(argv[++i]);
    } else if (!arg.startsWith("--") && outDir === null) {
      outDir = path.resolve(arg);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (!outDir) {
    throw new Error(
      "Usage: node verify/check_dts.mjs <out-dir> [--project <dir>] [--consumer <path>]",
    );
  }
  return { outDir, projectDir, consumerPath };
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

function typeNameText(ts, entityName) {
  if (ts.isIdentifier(entityName)) {
    return entityName.text;
  }
  if (ts.isQualifiedName(entityName)) {
    return entityName.right.text;
  }
  return "";
}

async function runStaticChecks(ts, dtsFiles) {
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

    // Parse with TypeScript AST
    const sourceFile = ts.createSourceFile(
      filePath,
      content,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    // Check parse diagnostics (catches premature `*/` inside JSDoc breaking TS syntax)
    const parseDiagnostics = sourceFile.parseDiagnostics ?? [];
    for (const diag of parseDiagnostics) {
      const pos = diag.start ?? 0;
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(pos);
      const msg = ts.flattenDiagnosticMessageText(diag.messageText, " ");
      jsdocCloseViolations.push(
        `${relName}:${line + 1}:${character + 1}: parse error (${msg})`,
      );
    }

    // Scan trivia/comments for JSDoc invariants:
    //  - No redundant `@param {`, `@returns {`, `@type {`
    //  - No unescaped `*/` prematurely terminating a JSDoc comment
    const scanner = ts.createScanner(
      ts.ScriptTarget.Latest,
      /* skipTrivia */ false,
      sourceFile.languageVariant,
      content,
    );
    let prevWasJsdoc = false;
    while (true) {
      const token = scanner.scan();
      if (token === ts.SyntaxKind.EndOfFileToken) {
        break;
      }
      if (token === ts.SyntaxKind.MultiLineCommentTrivia) {
        const startPos = scanner.getTokenPos();
        const text = scanner.getTokenText();
        if (text.startsWith("/**")) {
          // Check redundant JSDoc type blocks
          const tagPattern = /@(param|returns|type)\s*\{/g;
          let m;
          while ((m = tagPattern.exec(text)) !== null) {
            const { line, col } = getLineAndCol(content, startPos + m.index);
            jsdocTypeTagViolations.push(
              `${relName}:${line}:${col}: redundant JSDoc @${m[1]} {type} tag`,
            );
          }
          // Check for multiple `*/` inside the scanned comment range (defensive)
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
        token === ts.SyntaxKind.WhitespaceTrivia ||
        token === ts.SyntaxKind.NewLineTrivia
      ) {
        // Keep prevWasJsdoc state across whitespace/newlines
      } else {
        // If a JSDoc comment was prematurely closed by an unescaped `*/`,
        // the next non-trivia token is often `*` (leading doc bullet) or `/`
        if (
          prevWasJsdoc &&
          (token === ts.SyntaxKind.AsteriskToken ||
            token === ts.SyntaxKind.SlashToken)
        ) {
          const pos = scanner.getTokenPos();
          const { line, col } = getLineAndCol(content, pos);
          jsdocCloseViolations.push(
            `${relName}:${line}:${col}: stray '${scanner.getTokenText()}' immediately after JSDoc (possible unescaped '*/')`,
          );
        }
        prevWasJsdoc = false;
      }
    }

    // AST walk for explicit `any` and `Set<...>` / `ReadonlySet<...>`
    const seenSetPositions = new Set();
    const visit = (node) => {
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(
          node.getStart(sourceFile),
        );
        anyViolations.push(`${relName}:${line + 1}:${character + 1}`);
      } else if (ts.isTypeReferenceNode(node)) {
        const name = typeNameText(ts, node.typeName);
        if (name === "Set" || name === "ReadonlySet") {
          const start = node.getStart(sourceFile);
          seenSetPositions.add(start);
          const { line, character } =
            sourceFile.getLineAndCharacterOfPosition(start);
          setViolations.push(
            `${relName}:${line + 1}:${character + 1}: forbidden ${name}<...> type`,
          );
        }
      } else if (ts.isExpressionWithTypeArguments(node)) {
        const expr = node.expression;
        const name = ts.isIdentifier(expr) ? expr.text : "";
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
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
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

async function runTsc(projectDir, outDir, includeFiles, label) {
  const tsc7Path = path.join(projectDir, "node_modules/typescript7/bin/tsc");
  const tscStdPath = path.join(projectDir, "node_modules/typescript/bin/tsc");
  const tscBin = existsSync(tsc7Path)
    ? tsc7Path
    : existsSync(tscStdPath)
      ? tscStdPath
      : "tsc";
  const baseConfigPath = path.join(projectDir, "tsconfig.base.json");
  const tempDir = await mkdtemp(path.join(tmpdir(), "blood-cljs-dts-"));
  const configPath = path.join(tempDir, "tsconfig.json");
  try {
    const tsconfig = {
      compilerOptions: {
        allowJs: false,
        incremental: false,
        noEmit: true,
        paths: {
          "cljs/*": [path.join(outDir, "*")],
        },
        exactOptionalPropertyTypes: true,
        skipLibCheck: false,
        strict: true,
      },
      include: includeFiles,
      exclude: [path.join(projectDir, "node_modules")],
    };
    if (existsSync(baseConfigPath)) {
      tsconfig.extends = baseConfigPath;
    }
    const dayjsPath = path.join(projectDir, "node_modules/dayjs");
    if (existsSync(dayjsPath)) {
      tsconfig.compilerOptions.paths.dayjs = [dayjsPath];
    }
    await writeFile(configPath, JSON.stringify(tsconfig, null, 2));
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
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

/**
 * Parses `// @ts-expect-error [TSxxxx|TSyyyy] ...` directives from `consumer_tests.ts`.
 * Returns:
 *   - directives: Array<{ directiveLine: number, targetLine: number, expectedCodes: number[], raw: string }>
 *   - malformed: Array<string>
 *   - strippedSource: source with every `@ts-expect-error` line replaced by a benign comment on the same line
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

function formatDiagnostic(ts, diag) {
  const msg = ts.flattenDiagnosticMessageText(diag.messageText, " ");
  if (diag.file && diag.start !== undefined) {
    const { line, character } = diag.file.getLineAndCharacterOfPosition(
      diag.start,
    );
    return `${path.basename(diag.file.fileName)}:${line + 1}:${character + 1} TS${diag.code}: ${msg}`;
  }
  return `TS${diag.code}: ${msg}`;
}

async function runConsumerCompilerApiCheck(ts, worktree, outDir, consumerPath) {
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

  const baseConfigPath = path.join(worktree, "tsconfig.base.json");
  const baseConfigRaw = JSON.parse(await readFile(baseConfigPath, "utf8"));
  const parsed = ts.parseJsonConfigFileContent(
    {
      ...baseConfigRaw,
      compilerOptions: {
        ...(baseConfigRaw.compilerOptions ?? {}),
        allowJs: false,
        incremental: false,
        noEmit: true,
        exactOptionalPropertyTypes: true,
        skipLibCheck: false,
        strict: true,
        paths: {
          "cljs/*": [path.join(outDir, "*")],
          dayjs: [path.join(worktree, "node_modules/dayjs")],
        },
      },
    },
    ts.sys,
    worktree,
  );
  const compilerOptions = parsed.options;

  function createProgramWithConsumerText(text) {
    const baseHost = ts.createCompilerHost(compilerOptions, true);
    const normalizedConsumer = path.resolve(consumerPath);
    const origGetSourceFile = baseHost.getSourceFile.bind(baseHost);
    baseHost.getSourceFile = (
      fileName,
      languageVersionOrOptions,
      onError,
      shouldCreateNewSourceFile,
    ) => {
      if (path.resolve(fileName) === normalizedConsumer) {
        return ts.createSourceFile(
          fileName,
          text,
          languageVersionOrOptions,
          true,
          ts.ScriptKind.TS,
        );
      }
      return origGetSourceFile(
        fileName,
        languageVersionOrOptions,
        onError,
        shouldCreateNewSourceFile,
      );
    };
    return ts.createProgram([normalizedConsumer], compilerOptions, baseHost);
  }

  // Pass A: Original consumer_tests.ts (directives active) -> must have 0 diagnostics
  const programA = createProgramWithConsumerText(consumerSource);
  const diagsA = ts.getPreEmitDiagnostics(programA);
  const passAOk = reportViolations(
    "TS 6 Compiler API Pass A (positive consumer code + active @ts-expect-error)",
    diagsA.map((d) => formatDiagnostic(ts, d)),
  );

  // Pass B: Directives stripped -> every directive target line must emit an expected TS code
  const programB = createProgramWithConsumerText(strippedSource);
  const consumerFileB = programB.getSourceFile(path.resolve(consumerPath));
  const diagsB = ts.getPreEmitDiagnostics(programB, consumerFileB);

  const diagsByLine = new Map();
  for (const diag of diagsB) {
    if (!diag.file || diag.start === undefined) {
      continue;
    }
    const { line } = diag.file.getLineAndCharacterOfPosition(diag.start);
    const lineNum = line + 1;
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
        const msg = ts.flattenDiagnosticMessageText(diag.messageText, " ");
        passBViolations.push(
          `line ${dir.directiveLine} -> target line ${dir.targetLine}: expected [${dir.expectedCodes.map((c) => `TS${c}`).join("|")}], got unexpected TS${diag.code}: ${msg}`,
        );
      }
    }
  }

  // Ensure no unguarded line in Pass B produced a diagnostic
  for (const [lineNum, lineDiags] of diagsByLine.entries()) {
    if (!expectedTargetLines.has(lineNum)) {
      for (const diag of lineDiags) {
        passBViolations.push(
          `unguarded line ${lineNum}: ${formatDiagnostic(ts, diag)}`,
        );
      }
    }
  }

  const passBOk = reportViolations(
    `TS 6 Compiler API Pass B (${directives.length} @ts-expect-error codes verified)`,
    passBViolations,
  );

  return passAOk && passBOk;
}

let exitCode = 0;
try {
  const { outDir, projectDir, consumerPath } = parseArgs(process.argv.slice(2));
  const req = createRequire(import.meta.url);
  const projectTs = path.join(projectDir, "node_modules/typescript");
  const ts = existsSync(projectTs) ? req(projectTs) : req("typescript");

  const dtsFiles = await collectDtsFiles(outDir);
  if (dtsFiles.length === 0) {
    throw new Error(`No .d.ts files found in ${outDir}`);
  }
  console.log(
    `Checking ${dtsFiles.length} declaration file(s) in ${outDir} (TS ${ts.version})`,
  );

  const staticOk = await runStaticChecks(ts, dtsFiles);
  const tscDtsOk = await runTsc(
    projectDir,
    outDir,
    [path.join(outDir, "**/*.d.ts")],
    "tsc on <out-dir>/**/*.d.ts",
  );
  let consumerOk = true;
  if (consumerPath) {
    const consumerApiOk = await runConsumerCompilerApiCheck(
      ts,
      projectDir,
      outDir,
      consumerPath,
    );
    const tscConsumerOk = await runTsc(
      projectDir,
      outDir,
      [path.join(outDir, "**/*.d.ts"), consumerPath],
      `tsc on ${path.basename(consumerPath)}`,
    );
    consumerOk = consumerApiOk && tscConsumerOk;
  }

  if (!staticOk || !tscDtsOk || !consumerOk) {
    exitCode = 1;
  } else {
    console.log("ALL .d.ts CHECKS PASSED.");
  }
} catch (error) {
  console.error(error instanceof Error ? error.stack : error);
  exitCode = 1;
}

process.exit(exitCode);
