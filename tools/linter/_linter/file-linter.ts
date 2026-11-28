import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import {
  LintSeverity,
  type AdapterRunContext,
  type LinterAdapter,
  type LintMessage,
  type PatchSummary,
} from './types.js';

export interface ModuleSpecifierHit {
  specifier: string;
  kind: 'import' | 'export' | 'dynamic-import' | 'require';
  line: number;
  char: number;
  /** Exact source text of the string literal (including quotes). */
  rawLiteral: string;
  /** Whether the declaration is type-only (`import type` / `export type`). */
  isTypeOnly: boolean;
}

/**
 * Per-file view passed to `FileLinter.checkFile()`, inspired by PyTorch's
 * `tools/linter/adapters/_linter.py` FileLinter helpers.
 */
export class FileContext {
  readonly repoRoot: string;
  readonly path: string;
  readonly absolutePath: string;
  readonly content: string;
  readonly lines: readonly string[];

  private cachedSourceFile: ts.SourceFile | null = null;
  private cachedSuppressions: Map<number, Set<string>> | null = null;

  constructor(repoRoot: string, repoRelativePath: string, content: string) {
    this.repoRoot = repoRoot;
    this.path = repoRelativePath;
    this.absolutePath = join(repoRoot, repoRelativePath);
    this.content = content;
    this.lines = content.split(/\r?\n/);
  }

  /** Lazily parse TypeScript/TSX AST using the repo's installed TypeScript compiler. */
  getSourceFile(): ts.SourceFile {
    if (this.cachedSourceFile) {
      return this.cachedSourceFile;
    }
    const scriptKind = this.path.endsWith('.tsx')
      ? ts.ScriptKind.TSX
      : this.path.endsWith('.jsx')
        ? ts.ScriptKind.JSX
        : this.path.endsWith('.js') || this.path.endsWith('.mjs') || this.path.endsWith('.cjs')
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
    this.cachedSourceFile = ts.createSourceFile(
      this.path,
      this.content,
      ts.ScriptTarget.Latest,
      true,
      scriptKind,
    );
    return this.cachedSourceFile;
  }

  /** Convert a 0-based AST position to 1-indexed `{ line, char }`. */
  getLineAndChar(position: number): { line: number; char: number } {
    const lc = this.getSourceFile().getLineAndCharacterOfPosition(position);
    return { line: lc.line + 1, char: lc.character + 1 };
  }

  /**
   * Check whether a diagnostic at `line` is suppressed by an inline directive:
   * - `// lint-disable-next-line CODE`
   * - `// lint-disable-next-line CODE(rule-name)`
   * - `// lint-disable-line CODE(rule-name)`
   */
  isSuppressed(line: number | null, code: string, ruleName: string): boolean {
    if (line === null) {
      return false;
    }
    const map = this.getSuppressionMap();
    const tokens = map.get(line);
    if (!tokens) {
      return false;
    }
    return tokens.has('*') || tokens.has(code) || tokens.has(`${code}(${ruleName})`);
  }

  private getSuppressionMap(): Map<number, Set<string>> {
    if (this.cachedSuppressions) {
      return this.cachedSuppressions;
    }

    const map = new Map<number, Set<string>>();
    const addToken = (targetLine: number, token: string): void => {
      let set = map.get(targetLine);
      if (!set) {
        set = new Set<string>();
        map.set(targetLine, set);
      }
      set.add(token);
    };

    const directiveRegex = /\/\/\s*(lint|eslint)-disable-(next-line|line)\s+([^:\r\n]+)/;
    const eslintAliases: Readonly<Record<string, string>> = {
      '@typescript-eslint/no-explicit-any': 'CODING_INVARIANTS(no-explicit-any)',
    };

    for (let i = 0; i < this.lines.length; i++) {
      const match = directiveRegex.exec(this.lines[i] ?? '');
      if (!match) {
        continue;
      }
      const mode = match[2];
      const rawTargets = match[3] ?? '';
      const targetLine = mode === 'next-line' ? i + 2 : i + 1;
      for (const part of rawTargets.split(/[,\s]+/)) {
        const token = part.trim();
        if (token.length > 0) {
          addToken(targetLine, token);
          const alias = eslintAliases[token];
          if (alias) {
            addToken(targetLine, alias);
          }
        }
      }
    }

    this.cachedSuppressions = map;
    return map;
  }
}

/**
 * Base class mirroring PyTorch's `FileLinter` pattern: handles file reading,
 * inline suppression filtering, and deterministic message sorting.
 */
export abstract class FileLinter implements LinterAdapter {
  abstract readonly id: string;

  abstract checkFile(file: FileContext, context: AdapterRunContext): LintMessage[];

  lint(context: AdapterRunContext): LintMessage[] {
    const messages: LintMessage[] = [];

    for (const relPath of context.files) {
      const absPath = join(context.repoRoot, relPath);
      let content: string;
      try {
        content = readFileSync(absPath, 'utf8');
      } catch (error) {
        messages.push({
          path: relPath,
          line: null,
          char: null,
          code: context.definition.code,
          severity: LintSeverity.ERROR,
          name: 'file-read-error',
          description: `Unable to read file: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      const fileCtx = new FileContext(context.repoRoot, relPath, content);
      const fileMessages = this.checkFile(fileCtx, context);
      for (const msg of fileMessages) {
        if (!fileCtx.isSuppressed(msg.line, msg.code, msg.name)) {
          messages.push(msg);
        }
      }
    }

    return messages;
  }
}

/**
 * Extract all static imports, re-exports, dynamic `import('...')`, and
 * `require('...')` module specifiers from a TypeScript AST.
 */
export function extractModuleSpecifiers(file: FileContext): ModuleSpecifierHit[] {
  const sf = file.getSourceFile();
  const hits: ModuleSpecifierHit[] = [];

  const pushHit = (
    literal: ts.StringLiteralLike,
    kind: ModuleSpecifierHit['kind'],
    isTypeOnly: boolean,
  ): void => {
    const pos = literal.getStart(sf);
    const { line, char } = file.getLineAndChar(pos);
    hits.push({
      specifier: literal.text,
      kind,
      line,
      char,
      rawLiteral: literal.getText(sf),
      isTypeOnly,
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const isTypeOnly = Boolean(node.importClause?.isTypeOnly);
      pushHit(node.moduleSpecifier, 'import', isTypeOnly);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      pushHit(node.moduleSpecifier, 'export', node.isTypeOnly);
    } else if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          pushHit(arg, 'dynamic-import', false);
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
          pushHit(arg, 'require', false);
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return hits;
}

/**
 * Apply unambiguous line-scoped `original` -> `replacement` patches emitted by
 * adapters (mirroring PyTorch's `lintrunner -a` patch application).
 */
export function applyPatches(repoRoot: string, messages: readonly LintMessage[]): PatchSummary {
  const byFile = new Map<string, LintMessage[]>();

  for (const msg of messages) {
    if (
      msg.path &&
      msg.line !== null &&
      typeof msg.original === 'string' &&
      typeof msg.replacement === 'string' &&
      msg.original !== msg.replacement
    ) {
      const list = byFile.get(msg.path) ?? [];
      list.push(msg);
      byFile.set(msg.path, list);
    }
  }

  let applied = 0;
  let skipped = 0;
  const touchedFiles: string[] = [];

  for (const [relPath, filePatches] of byFile) {
    const absPath = join(repoRoot, relPath);
    let content: string;
    try {
      content = readFileSync(absPath, 'utf8');
    } catch {
      skipped += filePatches.length;
      continue;
    }

    const lineEnding = content.includes('\r\n') ? '\r\n' : '\n';
    const lines = content.split(/\r?\n/);
    let fileModified = false;

    // Apply from right-to-left on each line to preserve earlier column offsets.
    const sorted = [...filePatches].sort((a, b) => {
      const lineDiff = (b.line ?? 0) - (a.line ?? 0);
      if (lineDiff !== 0) {
        return lineDiff;
      }
      return (b.char ?? 0) - (a.char ?? 0);
    });

    for (const patch of sorted) {
      const lineIdx = (patch.line ?? 0) - 1;
      const original = patch.original;
      const replacement = patch.replacement;
      if (
        lineIdx < 0 ||
        lineIdx >= lines.length ||
        typeof original !== 'string' ||
        typeof replacement !== 'string'
      ) {
        skipped++;
        continue;
      }

      const lineText = lines[lineIdx] ?? '';
      const charIdx = patch.char !== null ? patch.char - 1 : lineText.indexOf(original);
      if (charIdx < 0 || !lineText.startsWith(original, charIdx)) {
        skipped++;
        continue;
      }

      lines[lineIdx] =
        lineText.slice(0, charIdx) + replacement + lineText.slice(charIdx + original.length);
      applied++;
      fileModified = true;
    }

    if (fileModified) {
      writeFileSync(absPath, lines.join(lineEnding), 'utf8');
      touchedFiles.push(relPath);
    }
  }

  return { applied, skipped, touchedFiles: touchedFiles.sort() };
}
