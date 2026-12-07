import { realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ResolverFactory } from "oxc-resolver";
import { DEFAULT_EXTENSIONS } from "./discover.ts";
import { isNodeModulesPath } from "./npm.ts";
import { isGitPath } from "./exclude.ts";
import type { AnalyzeOptions } from "../types/analysis.ts";
import type { DependencyKind } from "../types/graph.ts";

const JSON_EXTENSION = ".json";

export type ResolveResult =
  | { status: "internal"; absolutePath: string; canonicalPath?: string }
  | { status: "external" }
  | { status: "excluded" }
  | { status: "unresolved"; reason?: string };

export interface Resolver {
  resolve(specifier: string, importer: string, kind: DependencyKind): ResolveResult;
}

function normalizeExtensions(extensions: readonly string[]): string[] {
  const normalized = extensions.map((extension) =>
    extension.startsWith(".") ? extension.toLowerCase() : `.${extension.toLowerCase()}`,
  );
  return ["", ...new Set(normalized)];
}

function isSupportedFile(filePath: string, extensions: ReadonlySet<string>): boolean {
  return extensions.has(extname(filePath).toLowerCase());
}

function isJsonFile(filePath: string): boolean {
  return extname(filePath).toLowerCase() === JSON_EXTENSION;
}

function isBareSpecifier(specifier: string): boolean {
  return (
    !specifier.startsWith(".") &&
    !specifier.startsWith("/") &&
    !isAbsolute(specifier) &&
    !specifier.startsWith("file:")
  );
}

function isWithinRoot(root: string, filePath: string): boolean {
  const path = relative(root, filePath);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function packageNameFromSpecifier(specifier: string): string {
  const firstSlash = specifier.indexOf("/");
  if (firstSlash === -1) {
    return specifier;
  }
  if (!specifier.startsWith("@")) {
    return specifier.slice(0, firstSlash);
  }
  const secondSlash = specifier.indexOf("/", firstSlash + 1);
  return secondSlash === -1 ? specifier : specifier.slice(0, secondSlash);
}

function createResolverOptions(
  options: AnalyzeOptions,
  extensions: readonly string[],
  conditionNames: readonly string[],
): NonNullable<ConstructorParameters<typeof ResolverFactory>[0]> {
  const tsconfig = options.tsconfig
    ? {
        configFile: resolve(options.cwd ?? process.cwd(), options.tsconfig),
        references: "auto" as const,
      }
    : ("auto" as const);

  return {
    builtinModules: true,
    conditionNames: [...conditionNames],
    extensions: normalizeExtensions(extensions),
    symlinks: false,
    extensionAlias: {
      ".js": [".ts", ".tsx", ".js"],
      ".jsx": [".tsx", ".jsx"],
      ".mjs": [".mts", ".mjs"],
      ".cjs": [".cts", ".cjs"],
      ".ts": [".ts", ".tsx"],
      ".mts": [".mts", ".mjs"],
      ".cts": [".cts", ".cjs"],
    },
    tsconfig,
  };
}

export function createResolver(
  options: AnalyzeOptions,
  canonicalPaths: Map<string, string> = new Map(),
): Resolver {
  const extensions = options.extensions ?? DEFAULT_EXTENSIONS;
  const supportedExtensions = new Set(
    extensions.map((extension) =>
      extension.startsWith(".") ? extension.toLowerCase() : `.${extension.toLowerCase()}`,
    ),
  );
  const esmFactory = new ResolverFactory(
    createResolverOptions(options, [...extensions, JSON_EXTENSION], ["node", "import"]),
  );
  const cjsFactory = esmFactory.cloneWithOptions(
    createResolverOptions(options, [...extensions, JSON_EXTENSION], ["node", "require"]),
  );
  const includeNpm = options.includeNpm ?? false;
  const root = resolve(options.cwd ?? process.cwd());

  let cachedCanonicalRoot: string | null | undefined;
  function getCanonicalRoot(): string | null {
    if (cachedCanonicalRoot === undefined) {
      try {
        cachedCanonicalRoot = realpathSync(root);
      } catch {
        cachedCanonicalRoot = null;
      }
    }
    return cachedCanonicalRoot;
  }

  function resolveCanonical(absolutePath: string): string | undefined {
    const cached = canonicalPaths.get(absolutePath);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const canonical = realpathSync(absolutePath);
      canonicalPaths.set(absolutePath, canonical);
      return canonical;
    } catch {
      return undefined;
    }
  }

  const lookupPathsByDir = new Map<string, readonly string[]>();
  const packageDirExists = new Map<string, boolean>();

  function hasInstalledPackage(specifier: string, importer: string, importerDir: string): boolean {
    const packageName = packageNameFromSpecifier(specifier);
    let lookupPaths = lookupPathsByDir.get(importerDir);
    if (lookupPaths === undefined) {
      // Lookup directories depend only on the importer's directory, not the package name.
      lookupPaths = createRequire(importer).resolve.paths(packageName) ?? [];
      lookupPathsByDir.set(importerDir, lookupPaths);
    }
    for (const lookupPath of lookupPaths) {
      const candidate = join(lookupPath, packageName);
      let exists = packageDirExists.get(candidate);
      if (exists === undefined) {
        try {
          // Follow workspace/package-manager symlinks to their package directories.
          exists = statSync(candidate).isDirectory();
        } catch {
          exists = false;
        }
        packageDirExists.set(candidate, exists);
      }
      if (exists) {
        return true;
      }
    }
    return false;
  }

  const rootCandidateCache = new Map<string, string | null>();

  function resolveFromRoot(
    factory: ResolverFactory,
    isRequire: boolean,
    specifier: string,
    importer: string,
    importerDir: string,
  ): string | undefined {
    if (
      specifier.length === 0 ||
      !isBareSpecifier(specifier) ||
      specifier.startsWith("#") ||
      /[\\:?#\0]/.test(specifier) ||
      !isWithinRoot(root, resolve(root, specifier))
    ) {
      return undefined;
    }

    const cacheKey = `${isRequire ? "c" : "e"}\0${specifier}`;
    let candidate = rootCandidateCache.get(cacheKey);
    if (candidate === undefined) {
      const result = factory.sync(root, `./${specifier}`);
      const canonicalRoot = getCanonicalRoot();
      if (!result.path || !canonicalRoot || !isWithinRoot(root, resolve(result.path))) {
        candidate = null;
      } else {
        const canonicalTarget = resolveCanonical(resolve(result.path));
        // Directory mains and symlinks can escape even when the request stays inside cwd.
        candidate =
          canonicalTarget !== undefined && isWithinRoot(canonicalRoot, canonicalTarget)
            ? result.path
            : null;
      }
      rootCandidateCache.set(cacheKey, candidate);
    }

    if (candidate === null) {
      return undefined;
    }
    return hasInstalledPackage(specifier, importer, importerDir) ? undefined : candidate;
  }

  const dirCache = new Map<string, Map<string, ResolveResult>>();

  function resolveUncached(
    specifier: string,
    importer: string,
    importerDir: string,
    isRequire: boolean,
  ): ResolveResult {
    const factory = isRequire ? cjsFactory : esmFactory;
    const result = factory.resolveFileSync(importer, specifier);

    if (result.builtin) {
      return { status: "external" };
    }

    const resolvedPath =
      result.path ??
      (result.error === `Cannot find module '${specifier}'`
        ? resolveFromRoot(factory, isRequire, specifier, importer, importerDir)
        : undefined);
    if (resolvedPath) {
      const absolutePath = isAbsolute(resolvedPath) ? resolvedPath : resolve(resolvedPath);
      const canonicalPath = resolveCanonical(absolutePath);
      if (canonicalPath === undefined) {
        return {
          status: "unresolved",
          reason: `resolved file no longer exists: ${absolutePath}`,
        };
      }
      if (isGitPath(absolutePath) || isGitPath(canonicalPath)) {
        return { status: "excluded" };
      }
      if (isNodeModulesPath(absolutePath)) {
        return includeNpm
          ? { status: "internal", absolutePath, canonicalPath }
          : { status: "external" };
      }
      if (isJsonFile(absolutePath)) {
        return { status: "external" };
      }
      if (!isSupportedFile(absolutePath, supportedExtensions)) {
        return {
          status: "unresolved",
          reason: `resolved file has an unsupported extension: ${absolutePath}`,
        };
      }
      return { status: "internal", absolutePath, canonicalPath };
    }

    if (!includeNpm && isBareSpecifier(specifier) && !specifier.startsWith("#")) {
      return { status: "external" };
    }

    return {
      status: "unresolved",
      ...(result.error ? { reason: result.error } : {}),
    };
  }

  return {
    resolve(specifier, importer, kind) {
      const isRequire = kind === "require" || kind === "require-resolve";
      const importerDir = dirname(importer);
      let perDir = dirCache.get(importerDir);
      if (perDir === undefined) {
        perDir = new Map();
        dirCache.set(importerDir, perDir);
      }
      const cacheKey = `${isRequire ? "c" : "e"}\0${specifier}`;
      const cached = perDir.get(cacheKey);
      if (cached !== undefined) {
        return cached;
      }
      const resolved = resolveUncached(specifier, importer, importerDir, isRequire);
      perDir.set(cacheKey, resolved);
      return resolved;
    },
  };
}
