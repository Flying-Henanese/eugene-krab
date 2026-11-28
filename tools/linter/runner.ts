#!/usr/bin/env bun
import { resolve } from 'node:path';
import { applyPatches } from './_linter/file-linter.js';
import { collectRepoFiles, filterFilesByPatterns } from './_linter/glob.js';
import {
  LintSeverity,
  type LinterDefinition,
  type LintMessage,
  type OutputFormat,
  type RunResult,
  type RunnerOptions,
} from './_linter/types.js';
import { ADAPTER_REGISTRY } from './adapters/index.js';
import { LINTER_CONFIG } from './config.js';

const SEVERITY_ORDER: Record<LintSeverity, number> = {
  [LintSeverity.ERROR]: 0,
  [LintSeverity.WARNING]: 1,
  [LintSeverity.ADVICE]: 2,
  [LintSeverity.DISABLED]: 3,
};

function compareMessages(a: LintMessage, b: LintMessage): number {
  const pathA = a.path ?? '';
  const pathB = b.path ?? '';
  if (pathA !== pathB) {
    return pathA.localeCompare(pathB);
  }
  const lineDiff = (a.line ?? 0) - (b.line ?? 0);
  if (lineDiff !== 0) {
    return lineDiff;
  }
  const charDiff = (a.char ?? 0) - (b.char ?? 0);
  if (charDiff !== 0) {
    return charDiff;
  }
  const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
  if (sevDiff !== 0) {
    return sevDiff;
  }
  if (a.code !== b.code) {
    return a.code.localeCompare(b.code);
  }
  return a.name.localeCompare(b.name);
}

/**
 * Execute configured linters against a repository (PyTorch `lintrunner`-style
 * orchestrator).
 */
export async function runLinters(options: RunnerOptions): Promise<RunResult> {
  const repoRoot = resolve(options.repoRoot);
  const definitions = options.definitions ?? LINTER_CONFIG;
  const adapters = options.adapters ?? ADAPTER_REGISTRY;

  const takeSet = options.take && options.take.length > 0 ? new Set(options.take) : null;
  const skipSet = new Set(options.skip ?? []);

  if (takeSet) {
    const knownCodes = new Set(definitions.map((def) => def.code));
    const unknown = [...takeSet].filter((code) => !knownCodes.has(code));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown linter code(s) in --take: ${unknown.join(', ')}. Available: ${[...knownCodes].join(', ')}`,
      );
    }
  }

  const activeDefinitions = definitions.filter((def) => {
    if (takeSet && !takeSet.has(def.code)) {
      return false;
    }
    return !skipSet.has(def.code);
  });

  const candidateFiles = collectRepoFiles(repoRoot, options.targets);
  const hasExplicitTargets = Boolean(options.targets && options.targets.length > 0);
  const allMessages: LintMessage[] = [];
  const executedLinters: string[] = [];

  for (const def of activeDefinitions) {
    const adapter = adapters.get(def.adapter);
    if (!adapter) {
      throw new Error(`Linter "${def.code}" references unknown adapter "${def.adapter}".`);
    }

    const matchedFiles = filterFilesByPatterns(
      candidateFiles,
      def.includePatterns,
      def.excludePatterns,
    );

    if (matchedFiles.length === 0 && (hasExplicitTargets || !def.runWhenEmpty)) {
      continue;
    }

    executedLinters.push(def.code);
    const messages = await adapter.lint({
      repoRoot,
      definition: def,
      files: matchedFiles,
    });
    for (const msg of messages) {
      if (msg.severity !== LintSeverity.DISABLED) {
        allMessages.push(msg);
      }
    }
  }

  allMessages.sort(compareMessages);

  let patches = { applied: 0, skipped: 0, touchedFiles: [] as string[] };
  if (options.applyPatches) {
    patches = applyPatches(repoRoot, allMessages);
  }

  let errorCount = 0;
  let warningCount = 0;
  let adviceCount = 0;
  for (const msg of allMessages) {
    if (msg.severity === LintSeverity.ERROR) {
      errorCount++;
    } else if (msg.severity === LintSeverity.WARNING) {
      warningCount++;
    } else if (msg.severity === LintSeverity.ADVICE) {
      adviceCount++;
    }
  }

  return {
    messages: allMessages,
    errorCount,
    warningCount,
    adviceCount,
    executedLinters,
    patches,
  };
}

export function formatPrettyResult(result: RunResult): string {
  const lines: string[] = [];

  if (result.messages.length === 0) {
    lines.push(
      `No lint issues found (${result.executedLinters.length} linter(s): ${result.executedLinters.join(', ')}).`,
    );
    return lines.join('\n');
  }

  for (const msg of result.messages) {
    const location = msg.path
      ? msg.line !== null
        ? msg.char !== null
          ? `${msg.path}:${msg.line}:${msg.char}`
          : `${msg.path}:${msg.line}`
        : msg.path
      : '<repo>';
    const badge = msg.severity.toUpperCase();
    lines.push(`${badge} [${msg.code}/${msg.name}] ${location}`);
    lines.push(`  ${msg.description}`);
    if (
      typeof msg.original === 'string' &&
      typeof msg.replacement === 'string' &&
      msg.original !== msg.replacement
    ) {
      lines.push(`  patch: ${msg.original} -> ${msg.replacement}`);
    }
  }

  lines.push('');
  lines.push(
    `Summary: ${result.errorCount} error(s), ${result.warningCount} warning(s), ${result.adviceCount} advice ` +
      `across ${result.executedLinters.length} linter(s) (${result.executedLinters.join(', ')}).`,
  );

  if (result.patches.applied > 0 || result.patches.skipped > 0) {
    lines.push(
      `Patches: ${result.patches.applied} applied, ${result.patches.skipped} skipped ` +
        `(${result.patches.touchedFiles.length} file(s) updated).`,
    );
  }

  return lines.join('\n');
}

export function formatResult(result: RunResult, format: OutputFormat): string {
  if (format === 'json') {
    return JSON.stringify(result.messages, null, 2);
  }
  if (format === 'ndjson') {
    return result.messages.map((msg) => JSON.stringify(msg)).join('\n');
  }
  return formatPrettyResult(result);
}

interface ParsedCliArgs {
  help: boolean;
  list: boolean;
  applyPatches: boolean;
  format: OutputFormat;
  take: string[];
  skip: string[];
  targets: string[];
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {
    help: false,
    list: false,
    applyPatches: false,
    format: 'pretty',
    take: [],
    skip: [],
    targets: [],
  };

  const pushCsv = (dest: string[], raw: string): void => {
    for (const part of raw.split(',')) {
      const code = part.trim();
      if (code.length > 0) {
        dest.push(code);
      }
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else if (arg === '--list') {
      parsed.list = true;
    } else if (arg === '--apply-patches' || arg === '-a') {
      parsed.applyPatches = true;
    } else if (arg === '--take') {
      const next = argv[++i];
      if (!next) {
        throw new Error('Missing value for --take');
      }
      pushCsv(parsed.take, next);
    } else if (arg.startsWith('--take=')) {
      pushCsv(parsed.take, arg.slice('--take='.length));
    } else if (arg === '--skip') {
      const next = argv[++i];
      if (!next) {
        throw new Error('Missing value for --skip');
      }
      pushCsv(parsed.skip, next);
    } else if (arg.startsWith('--skip=')) {
      pushCsv(parsed.skip, arg.slice('--skip='.length));
    } else if (arg === '--format') {
      const next = argv[++i];
      if (next !== 'pretty' && next !== 'json' && next !== 'ndjson') {
        throw new Error(`Invalid --format "${next ?? ''}". Expected pretty, json, or ndjson.`);
      }
      parsed.format = next;
    } else if (arg.startsWith('--format=')) {
      const val = arg.slice('--format='.length);
      if (val !== 'pretty' && val !== 'json' && val !== 'ndjson') {
        throw new Error(`Invalid --format "${val}". Expected pretty, json, or ndjson.`);
      }
      parsed.format = val;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      parsed.targets.push(arg);
    }
  }

  return parsed;
}

function formatLinterList(definitions: readonly LinterDefinition[]): string {
  const lines = ['Registered linters:'];
  for (const def of definitions) {
    lines.push(`  ${def.code} (${def.adapter})`);
    lines.push(`    ${def.description}`);
    lines.push(`    include: ${def.includePatterns.join(', ')}`);
  }
  return lines.join('\n');
}

function formatHelp(): string {
  return [
    'Usage: bun run lint [options] [paths...]',
    '',
    'Options:',
    '  --take CODE[,CODE...]     Run only the specified linter code(s)',
    '  --skip CODE[,CODE...]     Skip the specified linter code(s)',
    '  --format pretty|json|ndjson  Output format (default: pretty; ndjson matches PyTorch lintrunner)',
    '  -a, --apply-patches       Apply safe auto-fix patches emitted by linters',
    '  --list                    List all registered linters and exit',
    '  -h, --help                Show this help message',
  ].join('\n');
}

async function main(): Promise<void> {
  let cliArgs: ParsedCliArgs;
  try {
    cliArgs = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }

  if (cliArgs.help) {
    console.log(formatHelp());
    process.exit(0);
  }

  if (cliArgs.list) {
    console.log(formatLinterList(LINTER_CONFIG));
    process.exit(0);
  }

  try {
    const result = await runLinters({
      repoRoot: process.cwd(),
      targets: cliArgs.targets.length > 0 ? cliArgs.targets : undefined,
      take: cliArgs.take.length > 0 ? cliArgs.take : undefined,
      skip: cliArgs.skip.length > 0 ? cliArgs.skip : undefined,
      applyPatches: cliArgs.applyPatches,
    });

    const output = formatResult(result, cliArgs.format);
    if (output.length > 0) {
      console.log(output);
    }
    process.exit(result.errorCount > 0 ? 1 : 0);
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}

if (import.meta.main) {
  await main();
}
