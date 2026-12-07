import { readFile, realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { discoverFiles, DEFAULT_EXTENSIONS } from "./discover.ts";
import { extractImports } from "./imports.ts";
import type { ImportReference } from "../plugin/types.ts";
import { createResolver } from "./resolver.ts";
import { createExcludeMatcher, resolveExplicitRoots } from "./exclude.ts";
import { npmPackageFromPath } from "./npm.ts";
import { createGraphBuilder } from "../graph/graph.ts";
import type {
  AnalysisResult,
  AnalysisWarning,
  DependencyExplanation,
  AnalyzeInput,
  AnalyzeOptions,
} from "../types/analysis.ts";
import type { DependencyEdge } from "../types/graph.ts";

const READ_BATCH_SIZE = 64;

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeExtensions(extensions: readonly string[]): string[] {
  return [
    ...new Set(
      extensions.map((extension) =>
        extension.startsWith(".") ? extension.toLowerCase() : `.${extension.toLowerCase()}`,
      ),
    ),
  ];
}

function moduleId(canonicalRoot: string, filePath: string): string {
  const raw = relative(canonicalRoot, filePath);
  const relativePath = sep === "/" ? raw : raw.split(sep).join("/");
  return relativePath.startsWith("./") ? relativePath.slice(2) : relativePath;
}

async function readSourceFile(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read ${filePath}: ${reason}`, { cause: error });
  }
}

async function canonicalPath(filePath: string, cache: Map<string, string>): Promise<string> {
  const cached = cache.get(filePath);
  if (cached !== undefined) {
    return cached;
  }
  try {
    const canonical = await realpath(filePath);
    cache.set(filePath, canonical);
    return canonical;
  } catch {
    return filePath;
  }
}

function warningForUnresolved(
  filePath: string,
  reference: ImportReference,
  reason: string | undefined,
): AnalysisWarning {
  const unsupported = reason?.startsWith("resolved file has an unsupported extension") ?? false;
  return {
    code: unsupported ? "unsupported-file" : "unresolved-import",
    file: filePath,
    message: [`Unable to resolve ${JSON.stringify(reference.specifier)} from ${filePath}`, reason]
      .filter((part): part is string => Boolean(part))
      .join(": "),
  };
}

function sortWarnings(warnings: AnalysisWarning[]): void {
  warnings.sort((left, right) => {
    const fileOrder = compareStrings(left.file, right.file);
    if (fileOrder !== 0) {
      return fileOrder;
    }
    const codeOrder = compareStrings(left.code, right.code);
    return codeOrder !== 0 ? codeOrder : compareStrings(left.message, right.message);
  });
}

export interface DiscoveredAnalysisContext {
  cwd: string;
  canonicalRoot: string;
  extensions: string[];
  isExcluded: (filePath: string) => boolean;
}

export async function analyzeDiscoveredFiles(
  files: readonly string[],
  options: AnalyzeOptions,
  context: DiscoveredAnalysisContext,
): Promise<AnalysisResult> {
  const { cwd, canonicalRoot, extensions, isExcluded } = context;
  const includeNpm = options.includeNpm ?? false;
  const includeTypeImports = options.includeTypeImports ?? true;

  if (files.length === 0) {
    throw new Error("No supported source files were found in the input");
  }

  const resolverOptions: AnalyzeOptions = {
    cwd,
    includeNpm,
    extensions,
  };
  if (options.tsconfig !== undefined) {
    resolverOptions.tsconfig = options.tsconfig;
  }

  const canonicalPaths = new Map<string, string>();
  for (const filePath of files) {
    canonicalPaths.set(filePath, filePath);
  }
  const resolver = createResolver(resolverOptions, canonicalPaths);
  const builder = createGraphBuilder(cwd);
  const warnings: AnalysisWarning[] = [];
  const explanations: DependencyExplanation[] = [];
  const queue = [...files];
  let queueIndex = 0;
  const pending = new Set(files);
  const analyzed = new Set<string>();
  const moduleIds = new Map<string, string>();

  function getModuleId(filePath: string): string {
    let id = moduleIds.get(filePath);
    if (id === undefined) {
      id = moduleId(canonicalRoot, filePath);
      moduleIds.set(filePath, id);
    }
    return id;
  }

  function takeNextBatch(): string[] {
    const batch: string[] = [];
    while (queueIndex < queue.length && batch.length < READ_BATCH_SIZE) {
      const filePath = queue[queueIndex++];
      if (!filePath || analyzed.has(filePath)) {
        continue;
      }
      pending.delete(filePath);
      analyzed.add(filePath);
      batch.push(filePath);
    }
    return batch;
  }

  let currentBatch = takeNextBatch();
  let currentRead: Promise<string[]> | undefined =
    currentBatch.length > 0 ? Promise.all(currentBatch.map(readSourceFile)) : undefined;

  while (currentBatch.length > 0 && currentRead !== undefined) {
    let nextBatch = takeNextBatch();
    let nextRead: Promise<string[]> | undefined;
    if (nextBatch.length > 0) {
      nextRead = Promise.all(nextBatch.map(readSourceFile));
      // Prevent unhandled rejection if `currentRead` rejects before `nextRead` is awaited.
      nextRead.catch(() => {});
    }

    const sources = await currentRead;

    for (let index = 0; index < currentBatch.length; index += 1) {
      const filePath = currentBatch[index]!;
      const source = sources[index]!;

      const id = getModuleId(filePath);
      builder.addNode({ id, absolutePath: filePath });

      const extraction = extractImports(source, filePath, options.explain === true);
      if (extraction.warnings.length > 0) {
        warnings.push(...extraction.warnings);
      }

      for (const reference of extraction.imports) {
        if (reference.typeOnly && !includeTypeImports) {
          continue;
        }

        const resolution = resolver.resolve(reference.specifier, filePath, reference.kind);
        if (resolution.status === "excluded") {
          continue;
        }
        let edge: DependencyEdge;
        if (resolution.status === "internal") {
          const targetPath =
            resolution.canonicalPath ??
            (await canonicalPath(resolve(resolution.absolutePath), canonicalPaths));
          if (isExcluded(targetPath)) {
            continue;
          }
          const npmPackage = includeNpm ? npmPackageFromPath(targetPath) : undefined;
          const targetId = npmPackage?.id ?? getModuleId(targetPath);
          if (npmPackage) {
            builder.addNode(npmPackage);
          }
          edge = {
            from: id,
            to: targetId,
            specifier: reference.specifier,
            kind: reference.kind,
            typeOnly: reference.typeOnly,
            status: "internal",
          };
          if (!npmPackage && !analyzed.has(targetPath) && !pending.has(targetPath)) {
            pending.add(targetPath);
            queue.push(targetPath);
          }
        } else {
          edge = {
            from: id,
            specifier: reference.specifier,
            kind: reference.kind,
            typeOnly: reference.typeOnly,
            status: resolution.status,
          };
          if (resolution.status === "unresolved") {
            warnings.push(warningForUnresolved(filePath, reference, resolution.reason));
          }
        }
        builder.addEdge(edge);
        if (options.explain && reference.location) {
          explanations.push({
            from: id,
            ...(edge.to === undefined ? {} : { to: edge.to }),
            source: id,
            line: reference.location.line,
            specifier: reference.specifier,
            kind: reference.kind,
            typeOnly: reference.typeOnly,
          });
        }
      }
    }

    if (nextBatch.length === 0) {
      nextBatch = takeNextBatch();
      nextRead = nextBatch.length > 0 ? Promise.all(nextBatch.map(readSourceFile)) : undefined;
    }
    currentBatch = nextBatch;
    currentRead = nextRead;
  }

  sortWarnings(warnings);
  return {
    graph: builder.build(),
    warnings,
    ...(options.explain ? { explanations } : {}),
  };
}

export async function analyze(
  input: AnalyzeInput,
  options: AnalyzeOptions = {},
): Promise<AnalysisResult> {
  const cwd = resolve(options.cwd ?? process.cwd());
  let canonicalRoot = cwd;
  try {
    canonicalRoot = await realpath(cwd);
  } catch {
    // The discovery step reports a more useful input error when the root is absent.
  }
  const extensions = normalizeExtensions(options.extensions ?? DEFAULT_EXTENSIONS);
  const explicitRoots = await resolveExplicitRoots(input, cwd);
  const isExcluded = await createExcludeMatcher({
    rootDir: canonicalRoot,
    explicitRoots,
    ...(options.exclude === undefined ? {} : { patterns: options.exclude }),
    ...(options.gitignore === undefined ? {} : { gitignore: options.gitignore }),
  });
  const files = await discoverFiles(input, {
    cwd,
    extensions,
    exclude: isExcluded,
  });

  return analyzeDiscoveredFiles(files, options, {
    cwd,
    canonicalRoot,
    extensions,
    isExcluded,
  });
}
