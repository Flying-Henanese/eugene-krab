import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  LintSeverity,
  type AdapterRunContext,
  type LinterAdapter,
  type LintMessage,
} from '../_linter/types.js';

interface HarnessDocsOptions {
  maxAgentsLines?: number;
  maxHarnessReadmeLines?: number;
  maxContextLines?: number;
  requiredHarnessRoutes?: readonly string[];
}

const DEFAULT_OPTIONS: Required<HarnessDocsOptions> = {
  maxAgentsLines: 100,
  maxHarnessReadmeLines: 120,
  maxContextLines: 300,
  requiredHarnessRoutes: ['context/', 'workflows/', 'standards/', 'checklists/'],
};

function parseOptions(raw?: Record<string, unknown>): Required<HarnessDocsOptions> {
  if (!raw) {
    return DEFAULT_OPTIONS;
  }
  const maxAgentsLines =
    typeof raw['maxAgentsLines'] === 'number' ? raw['maxAgentsLines'] : DEFAULT_OPTIONS.maxAgentsLines;
  const maxHarnessReadmeLines =
    typeof raw['maxHarnessReadmeLines'] === 'number'
      ? raw['maxHarnessReadmeLines']
      : DEFAULT_OPTIONS.maxHarnessReadmeLines;
  const maxContextLines =
    typeof raw['maxContextLines'] === 'number'
      ? raw['maxContextLines']
      : DEFAULT_OPTIONS.maxContextLines;
  const requiredRoutesRaw = raw['requiredHarnessRoutes'];
  const requiredHarnessRoutes =
    Array.isArray(requiredRoutesRaw) && requiredRoutesRaw.every((v) => typeof v === 'string')
      ? requiredRoutesRaw
      : DEFAULT_OPTIONS.requiredHarnessRoutes;

  return {
    maxAgentsLines,
    maxHarnessReadmeLines,
    maxContextLines,
    requiredHarnessRoutes,
  };
}

/**
 * GitHub-compatible Markdown heading slugifier supporting ASCII + Unicode headings.
 */
export function slugifyHeading(rawHeading: string): string {
  const cleaned = rawHeading
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_~]/g, '')
    .trim()
    .toLowerCase();

  return cleaned
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

/** Extract all GitHub-style heading anchors from a Markdown document, skipping fenced blocks. */
export function extractHeadingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  let activeFence: string | null = null;

  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '';
      if (activeFence === null) {
        activeFence = marker[0] ?? '`';
      } else if (marker[0] === activeFence) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence !== null) {
      continue;
    }

    const headingMatch = /^#{1,6}\s+(.+?)\s*#*$/.exec(trimmed);
    if (!headingMatch) {
      continue;
    }
    const base = slugifyHeading(headingMatch[1] ?? '');
    if (!base) {
      continue;
    }
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }

  return slugs;
}

interface MarkdownLinkHit {
  target: string;
  line: number;
  char: number;
}

/**
 * Extract Markdown `[label](target)` links while ignoring fenced code blocks
 * and inline backtick spans.
 */
export function extractMarkdownLinks(markdown: string): MarkdownLinkHit[] {
  const hits: MarkdownLinkHit[] = [];
  let activeFence: string | null = null;
  const lines = markdown.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '';
      if (activeFence === null) {
        activeFence = marker[0] ?? '`';
      } else if (marker[0] === activeFence) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence !== null) {
      continue;
    }

    // Mask inline code spans with spaces to keep column indices accurate.
    const masked = line.replace(/`[^`]*`/g, (segment) => ' '.repeat(segment.length));
    const linkRegex = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(masked)) !== null) {
      const rawDest = (match[1] ?? '').trim();
      if (!rawDest) {
        continue;
      }
      // Strip optional `<...>` wrapper and optional title (`path "title"`).
      let target = rawDest;
      if (target.startsWith('<') && target.includes('>')) {
        target = target.slice(1, target.indexOf('>'));
      } else {
        target = target.split(/\s+/)[0] ?? '';
      }
      if (!target) {
        continue;
      }
      hits.push({
        target,
        line: i + 1,
        char: match.index + 1,
      });
    }
  }

  return hits;
}

function isExternalLink(target: string): boolean {
  return /^(?:https?:|mailto:|file:|tel:|data:)/i.test(target);
}

/**
 * Harness doc-gardening linter automating `.harness/checklists/verification.md`
 * checks plus OpenAI's progressive-disclosure guardrails.
 */
export class HarnessDocsLinter implements LinterAdapter {
  readonly id = 'harness-docs';

  lint(context: AdapterRunContext): LintMessage[] {
    const code = context.definition.code;
    const opts = parseOptions(context.definition.options);
    const messages: LintMessage[] = [];
    const headingCache = new Map<string, Set<string>>();

    const getHeadings = (absPath: string): Set<string> => {
      const cached = headingCache.get(absPath);
      if (cached) {
        return cached;
      }
      const text = readFileSync(absPath, 'utf8');
      const slugs = extractHeadingSlugs(text);
      headingCache.set(absPath, slugs);
      return slugs;
    };

    // 1. Validate root AGENTS.md entrypoint contract.
    const agentsAbs = join(context.repoRoot, 'AGENTS.md');
    if (!existsSync(agentsAbs)) {
      messages.push({
        path: 'AGENTS.md',
        line: null,
        char: null,
        code,
        severity: LintSeverity.ERROR,
        name: 'agents-entrypoint-missing',
        description:
          'Root `AGENTS.md` is missing. ' +
          'Remediation: Add a concise root `AGENTS.md` map that routes nontrivial work to `.harness/README.md`.',
      });
    } else {
      const agentsText = readFileSync(agentsAbs, 'utf8');
      const agentsLineCount = agentsText.split(/\r?\n/).length;
      if (agentsLineCount > opts.maxAgentsLines) {
        messages.push({
          path: 'AGENTS.md',
          line: opts.maxAgentsLines + 1,
          char: 1,
          code,
          severity: LintSeverity.ERROR,
          name: 'agents-entrypoint-too-long',
          description:
            `Root \`AGENTS.md\` has ${agentsLineCount} lines (limit: ${opts.maxAgentsLines}). ` +
            'Remediation: Keep `AGENTS.md` as a concise table of contents and move domain details into `.harness/context/` or `.harness/workflows/`.',
        });
      }
      if (!agentsText.includes('.harness/README.md')) {
        messages.push({
          path: 'AGENTS.md',
          line: 1,
          char: 1,
          code,
          severity: LintSeverity.ERROR,
          name: 'agents-missing-harness-route',
          description:
            'Root `AGENTS.md` does not route agents to `.harness/README.md`. ' +
            'Remediation: Reference `.harness/README.md` in the `Start Here` section of `AGENTS.md`.',
        });
      }
    }

    // 2. Validate .harness/README.md routing map contract.
    const harnessReadmeAbs = join(context.repoRoot, '.harness/README.md');
    if (!existsSync(harnessReadmeAbs)) {
      messages.push({
        path: '.harness/README.md',
        line: null,
        char: null,
        code,
        severity: LintSeverity.ERROR,
        name: 'harness-readme-missing',
        description:
          '`.harness/README.md` is missing. ' +
          'Remediation: Create `.harness/README.md` with task routing into `context/`, `workflows/`, `standards/`, and `checklists/`.',
      });
    } else {
      const readmeText = readFileSync(harnessReadmeAbs, 'utf8');
      const readmeLines = readmeText.split(/\r?\n/).length;
      if (readmeLines > opts.maxHarnessReadmeLines) {
        messages.push({
          path: '.harness/README.md',
          line: opts.maxHarnessReadmeLines + 1,
          char: 1,
          code,
          severity: LintSeverity.WARNING,
          name: 'harness-readme-too-long',
          description:
            `\`.harness/README.md\` has ${readmeLines} lines (recommended <= ${opts.maxHarnessReadmeLines}). ` +
            'Remediation: Keep the harness index focused on task routing and move deep details into topic files.',
        });
      }
      for (const route of opts.requiredHarnessRoutes) {
        if (!readmeText.includes(route)) {
          messages.push({
            path: '.harness/README.md',
            line: 1,
            char: 1,
            code,
            severity: LintSeverity.ERROR,
            name: 'harness-readme-missing-route',
            description:
              `\`.harness/README.md\` does not reference required harness directory \`${route}\`. ` +
              `Remediation: Add task-routing guidance pointing to \`${route}\` in \`.harness/README.md\`.`,
          });
        }
      }
    }

    // 3. Validate local Markdown links, heading anchors, and context doc length across matched files.
    for (const relPath of context.files) {
      const absPath = join(context.repoRoot, relPath);
      if (!existsSync(absPath)) {
        continue;
      }
      const content = readFileSync(absPath, 'utf8');
      const lineCount = content.split(/\r?\n/).length;

      if (relPath.startsWith('.harness/context/') && lineCount > opts.maxContextLines) {
        messages.push({
          path: relPath,
          line: opts.maxContextLines + 1,
          char: 1,
          code,
          severity: LintSeverity.ADVICE,
          name: 'context-file-size-advice',
          description:
            `Context document has ${lineCount} lines (advisory threshold: ${opts.maxContextLines}). ` +
            'Remediation: Consider splitting transient deployment details into `.harness/runs/` or separating distinct subtopics to keep progressive disclosure crisp.',
        });
      }

      const links = extractMarkdownLinks(content);
      for (const link of links) {
        if (isExternalLink(link.target)) {
          continue;
        }

        const hashIdx = link.target.indexOf('#');
        const rawFilePart = hashIdx >= 0 ? link.target.slice(0, hashIdx) : link.target;
        const rawAnchor = hashIdx >= 0 ? link.target.slice(hashIdx + 1) : '';
        const decodedFilePart = decodeURIComponent(rawFilePart);
        const decodedAnchor = decodeURIComponent(rawAnchor);

        const targetAbs = decodedFilePart
          ? resolve(dirname(absPath), decodedFilePart)
          : absPath;

        if (!existsSync(targetAbs)) {
          messages.push({
            path: relPath,
            line: link.line,
            char: link.char,
            code,
            severity: LintSeverity.ERROR,
            name: 'broken-local-link',
            description:
              `Broken local Markdown link target "${link.target}". ` +
              'Remediation: Fix the relative path, restore the moved target, or remove the stale reference. ' +
              'See `.harness/checklists/verification.md` (Minimum For Docs-Only Harness Changes).',
          });
          continue;
        }

        if (decodedAnchor && statSync(targetAbs).isFile() && targetAbs.endsWith('.md')) {
          const headings = getHeadings(targetAbs);
          if (!headings.has(decodedAnchor.toLowerCase())) {
            messages.push({
              path: relPath,
              line: link.line,
              char: link.char,
              code,
              severity: LintSeverity.ERROR,
              name: 'broken-heading-anchor',
              description:
                `Markdown anchor "#${decodedAnchor}" was not found in "${decodedFilePart || relPath}". ` +
                'Remediation: Update the anchor slug to match an existing heading in the target document.',
            });
          }
        }
      }
    }

    return messages;
  }
}
