import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { SOURCE_EXTRACTOR_PLUGINS } from "../plugin/registry.ts";
import { isNodeModulesPath } from "./npm.ts";
import { isGitPath, type ExcludeMatcher } from "./exclude.ts";
import type { AnalyzeInput } from "../types/analysis.ts";

const CORE_EXTENSIONS = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"] as const;

export const DEFAULT_EXTENSIONS = [
  ...CORE_EXTENSIONS,
  ...new Set(SOURCE_EXTRACTOR_PLUGINS.flatMap((plugin) => plugin.extensions)),
] as const;

export interface RequiredDiscoveryOptions {
  cwd: string;
  extensions: readonly string[];
  exclude?: ExcludeMatcher;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeExtensions(extensions: readonly string[]): ReadonlySet<string> {
  return new Set(
    extensions.map((extension) =>
      extension.startsWith(".") ? extension.toLowerCase() : `.${extension.toLowerCase()}`,
    ),
  );
}

function isSupportedFile(filePath: string, extensions: ReadonlySet<string>): boolean {
  return extensions.has(extname(filePath).toLowerCase());
}

async function addDirectoryFiles(
  directory: string,
  extensions: ReadonlySet<string>,
  exclude: ExcludeMatcher,
  files: Set<string>,
): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });

  const gitignoreEntry = entries.find((entry) => entry.isFile() && entry.name === ".gitignore");
  if (gitignoreEntry) {
    if (exclude.registerGitignore) {
      exclude.registerGitignore(directory, await readFile(join(directory, ".gitignore"), "utf8"));
    }
  } else if (exclude.registerNoGitignore) {
    exclude.registerNoGitignore(directory);
  }

  const tasks: Promise<void>[] = [];

  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") {
      continue;
    }

    if (entry.isFile()) {
      if (isSupportedFile(entry.name, extensions)) {
        // `directory` is already canonical and `entry` is a regular file (not a symlink),
        // so `join(directory, entry.name)` is already the canonical path.
        const entryPath = join(directory, entry.name);
        if (!exclude(entryPath)) {
          files.add(entryPath);
        }
      }
      continue;
    }

    if (entry.isDirectory()) {
      const entryPath = join(directory, entry.name);
      // Prune excluded directories early so gitignore / --exclude patterns like
      // `dist/` do not pay for walking ignored trees.
      if (exclude(entryPath)) {
        continue;
      }
      tasks.push(addDirectoryFiles(entryPath, extensions, exclude, files));
      continue;
    }

    if (!entry.isSymbolicLink()) {
      continue;
    }

    const entryPath = join(directory, entry.name);
    tasks.push(
      (async () => {
        const target = await stat(entryPath);
        if (target.isFile() && isSupportedFile(entryPath, extensions)) {
          const resolvedPath = await realpath(entryPath);
          if (!isNodeModulesPath(resolvedPath) && !exclude(resolvedPath)) {
            files.add(resolvedPath);
          }
        }
      })(),
    );
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}

async function inspectInput(
  inputPath: string,
  extensions: ReadonlySet<string>,
  exclude: ExcludeMatcher,
  files: Set<string>,
): Promise<void> {
  const absolutePath = resolve(inputPath);
  if (isNodeModulesPath(absolutePath) || isGitPath(absolutePath)) {
    return;
  }
  const link = await lstat(absolutePath);

  if (link.isSymbolicLink()) {
    const target = await stat(absolutePath);
    if (target.isFile() && isSupportedFile(absolutePath, extensions)) {
      const resolvedPath = await realpath(absolutePath);
      if (!isNodeModulesPath(resolvedPath) && !exclude(resolvedPath)) {
        files.add(resolvedPath);
      }
    }
    return;
  }

  if (link.isFile()) {
    if (isSupportedFile(absolutePath, extensions)) {
      const resolvedPath = await realpath(absolutePath);
      if (!exclude(resolvedPath)) {
        files.add(resolvedPath);
      }
    }
    return;
  }

  if (link.isDirectory()) {
    await addDirectoryFiles(await realpath(absolutePath), extensions, exclude, files);
  }
}

export async function discoverFiles(
  input: AnalyzeInput,
  options: RequiredDiscoveryOptions,
): Promise<string[]> {
  const extensions = normalizeExtensions(options.extensions);
  const inputs = typeof input === "string" ? [input] : input;
  const files = new Set<string>();
  const exclude = options.exclude ?? (() => false);

  for (const entry of inputs) {
    const absolutePath = resolve(options.cwd, entry);
    try {
      await inspectInput(absolutePath, extensions, exclude, files);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        throw new Error(`Input path does not exist: ${entry}`);
      }
      throw error;
    }
  }

  return [...files].sort(compareStrings);
}
