import { posix } from 'node:path';
import ts from 'typescript';
import {
  FileLinter,
  extractModuleSpecifiers,
  type FileContext,
} from '../_linter/file-linter.js';
import {
  LintSeverity,
  type AdapterRunContext,
  type LintMessage,
} from '../_linter/types.js';

const CLI_ONLY_PREFIXES = [
  'src/cli',
  'src/components/',
  'src/commands/',
  'src/controllers/',
] as const;

const CLI_ONLY_PACKAGES = new Set(['@mariozechner/pi-tui']);

const GATEWAY_COMPOSITION_ROOTS = new Set([
  'src/gateway/gateway.ts',
  'src/gateway/index.ts',
]);

const FINANCE_CALC_FORBIDDEN_PACKAGES = new Set(['axios', 'playwright']);

interface ResolvedImport {
  /** Normalized repo-relative POSIX path without `.ts`/`.tsx`/`.js` extension, or null for bare packages. */
  repoPath: string | null;
  /** Original bare package name, or null for local imports. */
  packageName: string | null;
}

function stripScriptExtension(pathStr: string): string {
  return pathStr.replace(/\.(?:[cm]?js|tsx?)$/, '');
}

function resolveImportTarget(importerPosixPath: string, specifier: string): ResolvedImport {
  if (specifier.startsWith('@/')) {
    const raw = `src/${specifier.slice(2)}`;
    return { repoPath: stripScriptExtension(posix.normalize(raw)), packageName: null };
  }
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const joined = posix.normalize(posix.join(posix.dirname(importerPosixPath), specifier));
    return { repoPath: stripScriptExtension(joined), packageName: null };
  }
  return { repoPath: null, packageName: specifier };
}

function getGatewayChannelName(pathWithoutExt: string): string | null {
  const prefix = 'src/gateway/channels/';
  if (!pathWithoutExt.startsWith(prefix)) {
    return null;
  }
  const rest = pathWithoutExt.slice(prefix.length);
  const slashIdx = rest.indexOf('/');
  if (slashIdx === -1) {
    return null; // shared file directly under src/gateway/channels/ (types, manager, index)
  }
  return rest.slice(0, slashIdx);
}

function isTestFile(pathStr: string): boolean {
  return /\.(?:test|spec)\.[cm]?tsx?$/.test(pathStr);
}

function hasNamedImportOf(
  file: FileContext,
  targetSpecifier: string,
  symbolName: string,
): boolean {
  const sf = file.getSourceFile();
  let found = false;

  const visit = (node: ts.Node): void => {
    if (found) {
      return;
    }
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === targetSpecifier &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const el of node.importClause.namedBindings.elements) {
        const importedName = el.propertyName ? el.propertyName.text : el.name.text;
        if (importedName === symbolName) {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return found;
}

/**
 * Architectural import-boundary linter modeled on PyTorch's
 * `tools/linter/adapters/import_linter.py` and OpenAI's Harness Engineering
 * remediation-guided invariants.
 */
export class ImportBoundaryLinter extends FileLinter {
  readonly id = 'import-boundary';

  checkFile(file: FileContext, context: AdapterRunContext): LintMessage[] {
    const code = context.definition.code;
    const filePath = file.path;
    const testFile = isTestFile(filePath);
    const messages: LintMessage[] = [];
    const hits = extractModuleSpecifiers(file);

    const pushViolation = (
      name: string,
      line: number,
      char: number,
      description: string,
    ): void => {
      messages.push({
        path: filePath,
        line,
        char,
        code,
        severity: LintSeverity.ERROR,
        name,
        description,
      });
    };

    const fileChannel = getGatewayChannelName(stripScriptExtension(filePath));
    const isInGateway = filePath.startsWith('src/gateway/');
    const isInSubagent = filePath.startsWith('src/tools/subagent/');
    const isTopLevelFinance =
      filePath.startsWith('src/tools/finance/') &&
      !filePath.startsWith('src/tools/finance/tushare/') &&
      !filePath.startsWith('src/tools/finance/technical-analysis/');
    const isInTushare = filePath.startsWith('src/tools/finance/tushare/');
    const isFinancialCalculator = filePath === 'src/tools/finance/financial-calculator.ts';
    const isInTechnicalAnalysis = filePath.startsWith('src/tools/finance/technical-analysis/');

    for (const hit of hits) {
      const target = resolveImportTarget(filePath, hit.specifier);

      // 1. CLI-only UI and interactive controllers must not leak into gateway/headless modules.
      if (isInGateway) {
        const hitsCliPackage = target.packageName !== null && CLI_ONLY_PACKAGES.has(target.packageName);
        const hitsCliSource =
          target.repoPath !== null &&
          CLI_ONLY_PREFIXES.some(
            (prefix) => target.repoPath === prefix || target.repoPath?.startsWith(prefix),
          );
        if (hitsCliPackage || hitsCliSource) {
          pushViolation(
            'no-cli-in-gateway',
            hit.line,
            hit.char,
            `Gateway module imports CLI-only dependency "${hit.specifier}". ` +
              'Remediation: Extract headless logic into `src/agent/` or `src/utils/` instead of importing CLI UI/controllers. ' +
              'See `.harness/context/architecture-map.md` (Boundary Rules).',
          );
        }
      }

      // 2. `bash` tool has no OS sandbox and must stay CLI-only.
      if (
        (isInGateway || isInSubagent) &&
        target.repoPath !== null &&
        (target.repoPath === 'src/tools/bash' || target.repoPath.startsWith('src/tools/bash/'))
      ) {
        pushViolation(
          'no-bash-in-gateway-or-subagent',
          hit.line,
          hit.char,
          `Restricted module imports CLI-only bash tool "${hit.specifier}". ` +
            'Remediation: Keep `src/tools/bash/` strictly CLI-only; do not expose or import it in gateway or subagent code. ' +
            'See `.harness/checklists/security.md` (Tools And Filesystem).',
        );
      }

      // 3. Gateway channels must stay isolated from sibling channel internals.
      if (fileChannel !== null && target.repoPath !== null) {
        const targetChannel = getGatewayChannelName(target.repoPath);
        if (targetChannel !== null && targetChannel !== fileChannel) {
          pushViolation(
            'no-channel-cross-import',
            hit.line,
            hit.char,
            `Channel "${fileChannel}" imports internals from sibling channel "${targetChannel}" ("${hit.specifier}"). ` +
              'Remediation: Move shared channel contracts into `src/gateway/channels/types.ts` or `src/gateway/`. ' +
              'See `.harness/standards/coding.md` (Module Boundaries).',
          );
        }
      }

      // 4. Shared gateway modules (outside channels/ and composition roots) must not depend on channel internals.
      if (
        isInGateway &&
        !filePath.startsWith('src/gateway/channels/') &&
        !GATEWAY_COMPOSITION_ROOTS.has(filePath) &&
        !testFile &&
        target.repoPath !== null
      ) {
        const targetChannel = getGatewayChannelName(target.repoPath);
        if (targetChannel !== null) {
          pushViolation(
            'gateway-shared-no-channel-internals',
            hit.line,
            hit.char,
            `Shared gateway module imports channel-specific code from "${targetChannel}" ("${hit.specifier}"). ` +
              'Remediation: Keep channel-specific parsing/formatting under `src/gateway/channels/<channel>/` and wire plugins only in `src/gateway/gateway.ts` or `src/gateway/index.ts`. ' +
              'See `.harness/standards/coding.md` (Module Boundaries).',
          );
        }
      }

      // 5. Financial Datasets and Tushare provider modules must not cross-couple.
      if (
        isTopLevelFinance &&
        !testFile &&
        target.repoPath !== null &&
        target.repoPath.startsWith('src/tools/finance/tushare/')
      ) {
        pushViolation(
          'finance-provider-isolation',
          hit.line,
          hit.char,
          `Financial Datasets module imports Tushare provider code ("${hit.specifier}"). ` +
            'Remediation: Keep finance provider specifics under `src/tools/finance/<provider>/`; coordinate across providers in `src/tools/registry.ts` or skills. ' +
            'See `.harness/standards/coding.md` (Module Boundaries).',
        );
      }

      if (
        isInTushare &&
        !testFile &&
        target.repoPath !== null &&
        target.repoPath.startsWith('src/tools/finance/') &&
        !target.repoPath.startsWith('src/tools/finance/tushare/')
      ) {
        pushViolation(
          'finance-provider-isolation',
          hit.line,
          hit.char,
          `Tushare module imports non-Tushare finance module ("${hit.specifier}"). ` +
            'Remediation: Keep Tushare implementation self-contained under `src/tools/finance/tushare/` (shared tool utilities belong in `src/tools/types.ts`). ' +
            'See `.harness/standards/coding.md` (Module Boundaries).',
        );
      }

      // 6. Deterministic financial calculator must not pull provider or HTTP clients.
      if (isFinancialCalculator) {
        const hitsForbiddenPkg =
          target.packageName !== null && FINANCE_CALC_FORBIDDEN_PACKAGES.has(target.packageName);
        const hitsProviderModule =
          target.repoPath !== null &&
          (target.repoPath === 'src/tools/finance/api' ||
            target.repoPath.startsWith('src/tools/finance/tushare/') ||
            target.repoPath.startsWith('src/tools/search/'));
        if (hitsForbiddenPkg || hitsProviderModule) {
          pushViolation(
            'financial-calculator-pure',
            hit.line,
            hit.char,
            `Deterministic financial calculator imports provider/network module "${hit.specifier}". ` +
              'Remediation: Keep `src/tools/finance/financial-calculator.ts` pure arithmetic with no provider fetch or valuation dependencies. ' +
              'See `.harness/context/architecture-map.md` (Top-Level Runtime Boundaries).',
          );
        }
      }

      // 7. Technical analysis offline research & internal contract boundary.
      if (!isInTechnicalAnalysis && !testFile && target.repoPath !== null) {
        if (target.repoPath === 'src/tools/finance/technical-analysis/applicability') {
          pushViolation(
            'technical-analysis-public-boundary',
            hit.line,
            hit.char,
            `Production module imports offline research surface "${hit.specifier}". ` +
              'Remediation: Applicability V2.1 is unvalidated offline research; expose only `createTechnicalAnalysis()` / `toPublicTechnicalAnalysisResult()` in runtime paths. ' +
              'See `.harness/context/architecture-map.md` (A-Share Research Flow).',
          );
        } else if (
          target.repoPath.startsWith('src/tools/finance/technical-analysis/') &&
          hasNamedImportOf(file, hit.specifier, 'runTechnicalAnalysis')
        ) {
          pushViolation(
            'technical-analysis-public-boundary',
            hit.line,
            hit.char,
            `Production module imports internal research contract \`runTechnicalAnalysis\` from "${hit.specifier}". ` +
              'Remediation: Use `createTechnicalAnalysis()` or adapt via `toPublicTechnicalAnalysisResult()` inside `src/tools/finance/technical-analysis/` instead of exposing internal V0/V1 fields. ' +
              'See `.harness/context/architecture-map.md` (A-Share Research Flow).',
          );
        }
      }
    }

    return messages;
  }
}
