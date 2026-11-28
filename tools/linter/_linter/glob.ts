import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'coverage',
  '.dexter',
  'output',
]);

/** Convert OS path separators to repo-relative POSIX style. */
export function toPosixPath(filePath: string): string {
  return sep === '/' ? filePath : filePath.split(sep).join('/');
}

/** Match a repo-relative POSIX path against a single glob pattern. */
export function matchGlob(pattern: string, posixPath: string): boolean {
  const glob = new Bun.Glob(pattern);
  return glob.match(posixPath);
}

/**
 * Walk a repository directory while skipping bulky/generated top-level folders.
 * Note: `.harness/loops/.state` is intentionally walkable when matched by
 * explicit patterns so local loop states can be validated when present.
 */
export function collectRepoFiles(repoRoot: string, targets?: readonly string[]): string[] {
  const root = resolve(repoRoot);
  const found = new Set<string>();

  const walk = (absDir: string): void => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory() && DEFAULT_IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const absPath = join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(absPath);
      } else if (entry.isFile()) {
        const rel = toPosixPath(relative(root, absPath));
        if (!rel.startsWith('..')) {
          found.add(rel);
        }
      }
    }
  };

  if (!targets || targets.length === 0) {
    walk(root);
  } else {
    for (const target of targets) {
      const absTarget = resolve(root, target);
      if (!existsSync(absTarget)) {
        continue;
      }
      const stat = statSync(absTarget);
      if (stat.isDirectory()) {
        walk(absTarget);
      } else if (stat.isFile()) {
        const rel = toPosixPath(relative(root, absTarget));
        if (!rel.startsWith('..')) {
          found.add(rel);
        }
      }
    }
  }

  return [...found].sort();
}

/**
 * Filter candidate repo-relative files using PyTorch `.lintrunner.toml`-style
 * `includePatterns` and `excludePatterns`.
 */
export function filterFilesByPatterns(
  candidateFiles: readonly string[],
  includePatterns: readonly string[],
  excludePatterns: readonly string[] = [],
): string[] {
  if (includePatterns.length === 0) {
    return [];
  }

  const includeGlobs = includePatterns.map((pattern) => new Bun.Glob(pattern));
  const excludeGlobs = excludePatterns.map((pattern) => new Bun.Glob(pattern));

  return candidateFiles.filter((filePath) => {
    const included = includeGlobs.some((glob) => glob.match(filePath));
    if (!included) {
      return false;
    }
    const excluded = excludeGlobs.some((glob) => glob.match(filePath));
    return !excluded;
  });
}
