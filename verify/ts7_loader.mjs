/**
 * Shared TypeScript 7 (`typescript@7.x` / `typescript7`) package discovery & ESM loader
 * for `verify/check_dts.mjs` and `verify/check_exports.mjs`.
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

function inspectTsPackageDir(pkgDir) {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    return null;
  }
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    const version = String(pkg.version ?? "");
    const major = Number.parseInt(version.split(".")[0], 10);
    if (!Number.isFinite(major)) {
      return null;
    }
    return {
      pkgDir,
      version,
      major,
      tscBin: path.join(pkgDir, "bin/tsc"),
    };
  } catch {
    return null;
  }
}

export function resolveTypeScript7(explicitNodeModulesDir, fallbackDirs) {
  const req = createRequire(import.meta.url);
  let otherFound = null;

  const checkDir = (nmDir) => {
    for (const pkgName of ["typescript7", "typescript"]) {
      const info = inspectTsPackageDir(path.join(nmDir, pkgName));
      if (!info) {
        continue;
      }
      if (info.major === 7) {
        return info;
      }
      otherFound ??= info.version;
    }
    return null;
  };

  if (explicitNodeModulesDir) {
    const hit = existsSync(explicitNodeModulesDir)
      ? checkDir(explicitNodeModulesDir)
      : null;
    if (hit) {
      return hit;
    }
    throw new Error(
      `TypeScript 7.x (typescript@7 or typescript7) is required in ${explicitNodeModulesDir}` +
        (otherFound ? ` (found TypeScript ${otherFound})` : "") +
        ".",
    );
  }

  for (const nmDir of fallbackDirs) {
    if (!nmDir || !existsSync(nmDir)) {
      continue;
    }
    const hit = checkDir(nmDir);
    if (hit) {
      return hit;
    }
  }

  for (const spec of ["typescript7/package.json", "typescript/package.json"]) {
    try {
      const resolvedPkgJson = req.resolve(spec);
      const info = inspectTsPackageDir(path.dirname(resolvedPkgJson));
      if (info) {
        if (info.major === 7) {
          return info;
        }
        otherFound ??= info.version;
      }
    } catch {
      // ignore missing fallback package
    }
  }

  throw new Error(
    `TypeScript 7.x (typescript@7 or typescript7) is required` +
      (otherFound ? ` (found TypeScript ${otherFound})` : "") +
      ".",
  );
}

export function importTs7Submodule(pkgDir, relPath) {
  return import(pathToFileURL(path.join(pkgDir, relPath)).href);
}
