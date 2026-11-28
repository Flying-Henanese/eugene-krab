import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import {
  FileLinter,
  extractModuleSpecifiers,
  type FileContext,
} from '../_linter/file-linter.js';
import { matchGlob } from '../_linter/glob.js';
import {
  LintSeverity,
  type AdapterRunContext,
  type LintMessage,
} from '../_linter/types.js';

const VALID_ESM_RELATIVE_EXT = /\.(?:[cm]?js|json)$/;
const TS_SOURCE_EXT = /\.tsx?$/;

interface CodingInvariantsOptions {
  explicitAnyExcludePatterns?: readonly string[];
}

function parseOptions(raw?: Record<string, unknown>): CodingInvariantsOptions {
  if (!raw) {
    return {};
  }
  const patterns = raw['explicitAnyExcludePatterns'];
  if (Array.isArray(patterns) && patterns.every((item) => typeof item === 'string')) {
    return { explicitAnyExcludePatterns: patterns };
  }
  return {};
}

function computeJsReplacement(file: FileContext, specifier: string, rawLiteral: string): string {
  const quote = rawLiteral.startsWith('"') ? '"' : "'";
  let fixedSpecifier: string;

  if (TS_SOURCE_EXT.test(specifier)) {
    fixedSpecifier = specifier.replace(TS_SOURCE_EXT, '.js');
  } else {
    const candidateAbs = resolve(dirname(file.absolutePath), specifier);
    const isDirWithIndex =
      existsSync(candidateAbs) &&
      statSync(candidateAbs).isDirectory() &&
      (existsSync(join(candidateAbs, 'index.ts')) ||
        existsSync(join(candidateAbs, 'index.tsx')) ||
        existsSync(join(candidateAbs, 'index.js')));
    fixedSpecifier = isDirWithIndex
      ? `${specifier.replace(/\/+$/, '')}/index.js`
      : `${specifier}.js`;
  }

  return `${quote}${fixedSpecifier}${quote}`;
}

/**
 * TypeScript AST-based coding invariants linter enforcing rules documented in
 * `.harness/standards/coding.md`, with auto-fix patches where safe.
 */
export class CodingInvariantsLinter extends FileLinter {
  readonly id = 'coding-invariants';

  checkFile(file: FileContext, context: AdapterRunContext): LintMessage[] {
    const code = context.definition.code;
    const options = parseOptions(context.definition.options);
    const messages: LintMessage[] = [];

    // 1. ESM relative import `.js` suffix check (with auto-fix patch).
    for (const hit of extractModuleSpecifiers(file)) {
      if (hit.kind === 'require') {
        continue;
      }
      if (!hit.specifier.startsWith('./') && !hit.specifier.startsWith('../')) {
        continue;
      }
      if (!VALID_ESM_RELATIVE_EXT.test(hit.specifier)) {
        const replacement = computeJsReplacement(file, hit.specifier, hit.rawLiteral);
        messages.push({
          path: file.path,
          line: hit.line,
          char: hit.char,
          code,
          severity: LintSeverity.ERROR,
          name: 'esm-relative-import-js-extension',
          description:
            `Relative ESM specifier ${hit.rawLiteral} must end with \`.js\` (or \`.json\`). ` +
            `Remediation: Rewrite to ${replacement} (or run \`bun run lint:fix\`). ` +
            'See `.harness/standards/coding.md` (TypeScript And Runtime).',
          original: hit.rawLiteral,
          replacement,
        });
      }
    }

    const sf = file.getSourceFile();
    const skipExplicitAny = (options.explicitAnyExcludePatterns ?? []).some((pattern) =>
      matchGlob(pattern, file.path),
    );

    const visit = (node: ts.Node): void => {
      // 2. Disallow CommonJS `require(...)` calls.
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require'
      ) {
        const { line, char } = file.getLineAndChar(node.getStart(sf));
        messages.push({
          path: file.path,
          line,
          char,
          code,
          severity: LintSeverity.ERROR,
          name: 'no-commonjs',
          description:
            'CommonJS `require()` is disallowed in this ESM repository. ' +
            'Remediation: Replace with static `import ... from ...` or async `await import(...)`. ' +
            'See `.harness/standards/coding.md` (TypeScript And Runtime).',
        });
      }

      // 3. Disallow CommonJS `module.exports` / `exports.<name> = ...`.
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left)
      ) {
        const leftObj = node.left.expression;
        const leftProp = node.left.name.text;
        const isModuleExports =
          ts.isIdentifier(leftObj) && leftObj.text === 'module' && leftProp === 'exports';
        const isExportsAssign = ts.isIdentifier(leftObj) && leftObj.text === 'exports';
        if (isModuleExports || isExportsAssign) {
          const { line, char } = file.getLineAndChar(node.left.getStart(sf));
          messages.push({
            path: file.path,
            line,
            char,
            code,
            severity: LintSeverity.ERROR,
            name: 'no-commonjs',
            description:
              `CommonJS \`${node.left.getText(sf)}\` assignment is disallowed in this ESM repository. ` +
              'Remediation: Use standard ES module `export` syntax instead. ' +
              'See `.harness/standards/coding.md` (TypeScript And Runtime).',
          });
        }
      }

      // 4. Disallow explicit `any` type annotations (excluding documented legacy allowlist).
      if (!skipExplicitAny && node.kind === ts.SyntaxKind.AnyKeyword) {
        const { line, char } = file.getLineAndChar(node.getStart(sf));
        messages.push({
          path: file.path,
          line,
          char,
          code,
          severity: LintSeverity.ERROR,
          name: 'no-explicit-any',
          description:
            'Avoid explicit `any` types. ' +
            'Remediation: Replace with an explicit interface, discriminated union, generic, or `unknown` plus narrowing (or justify with `// lint-disable-next-line CODING_INVARIANTS(no-explicit-any): <reason>`). ' +
            'See `.harness/standards/coding.md` (Types And Validation).',
        });
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
    return messages;
  }
}
