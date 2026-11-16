import { DynamicStructuredTool } from '@langchain/core/tools';
import type { RunnableConfig } from '@langchain/core/runnables';
import { z } from 'zod';
import type { ToolRuntimeContext } from '../../agent/tool-context.js';
import type { TokenUsage } from '../../agent/types.js';
import {
  getFastModel,
  resolveDeepSeekReasoningEffort,
  resolveGlmReasoningEffort,
  type ReasoningEffort,
} from '../../model/llm.js';
import { resolveProvider } from '../../providers.js';
import {
  SUBAGENT_TYPES,
  SUBAGENT_TYPE_NAMES,
  DEFAULT_SUBAGENT_TYPE,
  resolveSubagentTools,
} from './types.js';
import { encodeSubagentProgress } from './progress.js';

// Rough categories so the activity line can roll up trailing operations the way
// a human would summarize them ("Searched 3×, read 2 sources").
const SEARCH_TOOLS = new Set(['web_search', 'x_search', 'stock_screener']);
const READ_TOOLS = new Set(['read_filings', 'read_file', 'web_fetch']);

function activityText(searchCount: number, readCount: number, lastTool: string): string {
  if (searchCount + readCount >= 2) {
    const parts: string[] = [];
    if (searchCount > 0) parts.push(`Searched ${searchCount}×`);
    if (readCount > 0) parts.push(`read ${readCount} source${readCount === 1 ? '' : 's'}`);
    return parts.join(', ');
  }
  if (lastTool) return `Ran ${lastTool}`;
  return 'Initializing…';
}

/**
 * Rich description for the spawn_subagent tool, injected into the leader's
 * system prompt to guide when and how to delegate.
 */
export const SPAWN_SUBAGENT_DESCRIPTION = `
Delegate a focused, self-contained sub-task to an isolated subagent that runs its own agent loop and returns a single final answer.

## When to Use

- A sub-task is substantial enough that its intermediate tool output would clutter your own context (deep research on one topic, a standardized company lane in a multi-company comparison, or a bounded dense multi-year financial evidence packet).
- You have multiple INDEPENDENT sub-tasks: emit several spawn_subagent calls in a SINGLE turn and they run in parallel.

## When NOT to Use

- Trivial single-tool lookups you can do directly.
- An ordinary one-company analysis that the main agent can complete with its loaded skill rules and structured tools.
- Sub-tasks that depend on each other's output (run those yourself, or chain across turns).

## How It Works

The subagent runs in isolation — it cannot see this conversation and cannot delegate further. Put everything it needs into \`task\` (and optional \`context\`). It returns one complete answer that you then synthesize.

## Financial Routing

- research: an isolated multi-step current-information lane in a broader company report; request at most five prioritized material findings rather than exhaustive coverage, and require dated, attributed facts, URLs, conflicts, and limitations rather than a company-level investment conclusion.
- technical-analysis: an isolated deterministic technical lane in a broader report; narrow technical-only requests should call technical_analysis directly in the main agent.
- analysis: one standardized company evidence lane in a multi-company comparison, or a tightly bounded dense multi-year evidence packet; never the complete ordinary single-company report.
- general-purpose: only when no specialized type applies; never use it to bypass research, analysis, or technical-analysis for company, stock, market, or technical work.

## Subagent Types

${Object.entries(SUBAGENT_TYPES)
  .map(([key, cfg]) => `- ${key}: ${cfg.whenToUse}`)
  .join('\n')}
`;

const SpawnSubagentInputSchema = z.object({
  description: z
    .string()
    .describe('A short 3-5 word summary of the sub-task, shown in the UI (e.g. "Analyze NVDA moat").'),
  task: z
    .string()
    .describe('The self-contained instruction for the subagent. Include all needed specifics.'),
  subagent_type: z
    .enum(SUBAGENT_TYPE_NAMES)
    .optional()
    .describe(`Which subagent type to use. Defaults to "${DEFAULT_SUBAGENT_TYPE}".`),
  context: z
    .string()
    .optional()
    .describe('Optional background the subagent needs but cannot see from the conversation.'),
});

export function resolveSubagentModel(parentModel: string, typeKey: string): string {
  if (typeKey === 'analysis' && process.env.SUBAGENT_ANALYSIS_MODEL) {
    return process.env.SUBAGENT_ANALYSIS_MODEL;
  }

  if (process.env.SUBAGENT_MODEL) {
    return process.env.SUBAGENT_MODEL;
  }

  return getFastModel(resolveProvider(parentModel).id, parentModel);
}

export function resolveSubagentReasoningEffort(
  typeKey: string,
  model = 'deepseek-v4-pro',
): ReasoningEffort | undefined {
  const provider = resolveProvider(model).id;
  if (provider === 'glm') {
    const configured = typeKey === 'analysis'
      ? process.env.GLM_ANALYSIS_SUBAGENT_REASONING_EFFORT ?? process.env.GLM_SUBAGENT_REASONING_EFFORT
      : process.env.GLM_SUBAGENT_REASONING_EFFORT;
    return resolveGlmReasoningEffort(configured);
  }

  if (provider === 'deepseek') {
    const configured = typeKey === 'analysis'
      ? process.env.DEEPSEEK_ANALYSIS_SUBAGENT_REASONING_EFFORT ?? process.env.DEEPSEEK_SUBAGENT_REASONING_EFFORT
      : process.env.DEEPSEEK_SUBAGENT_REASONING_EFFORT;
    return resolveDeepSeekReasoningEffort(configured);
  }

  return undefined;
}

/**
 * Build the spawn_subagent tool, bound to the given model. Mirrors the other
 * model-bound tool factories in the registry.
 */
export function createSpawnSubagent(model: string, toolContext?: ToolRuntimeContext): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: 'spawn_subagent',
    description: SPAWN_SUBAGENT_DESCRIPTION,
    schema: SpawnSubagentInputSchema,
    func: async (input, _runManager, config?: RunnableConfig) => {
      const onProgress = config?.metadata?.onProgress as ((msg: string) => void) | undefined;
      const signal = config?.signal as AbortSignal | undefined;

      const typeKey = input.subagent_type ?? DEFAULT_SUBAGENT_TYPE;
      const typeCfg = SUBAGENT_TYPES[typeKey] ?? SUBAGENT_TYPES[DEFAULT_SUBAGENT_TYPE];
      const toolAllowlist = resolveSubagentTools(typeKey);
      const subagentModel = resolveSubagentModel(model, typeKey);
      const reasoningEffort = resolveSubagentReasoningEffort(typeKey, subagentModel);

      // Lazy import to break the registry → spawn-subagent → agent → registry cycle.
      // By first invocation all modules are fully loaded.
      const { Agent } = await import('../../agent/agent.js');

      const subagent = await Agent.create({
        model: subagentModel,
        maxIterations: typeCfg.maxIterations,
        signal,
        memoryEnabled: false,
        channel: toolContext?.restrictPrivateFiles ? 'headless' : undefined,
        toolContext: toolContext?.restrictPrivateFiles ? { memory: null, restrictPrivateFiles: true } : undefined,
        toolAllowlist,
        systemPromptOverride: typeCfg.systemPrompt,
        agentLabel: typeKey,
        reasoningEffort,
        toolExecutionBudget: typeCfg.toolExecutionBudget,
        reserveFinalIteration: typeCfg.reserveFinalIteration,
        // Read-only subagents: no approval plumbing needed in v1.
      });

      const query = input.context
        ? `${input.context}\n\n---\n\nTask: ${input.task}`
        : input.task;

      let answer = '';
      let usage: TokenUsage | undefined;

      // Per-agent live stats shipped to the UI row via the progress channel.
      let toolUseCount = 0;
      let streamedChars = 0;
      let lastTool = '';
      let searchCount = 0;
      let readCount = 0;

      const emit = (done = false) => {
        const tokens = usage?.totalTokens ?? (streamedChars > 0 ? Math.round(streamedChars / 4) : null);
        onProgress?.(
          encodeSubagentProgress({
            toolUseCount,
            tokens,
            activity: done ? 'Done' : activityText(searchCount, readCount, lastTool),
            done,
          }),
        );
      };

      emit();
      for await (const ev of subagent.run(query)) {
        switch (ev.type) {
          case 'tool_start':
            toolUseCount++;
            lastTool = ev.tool;
            if (SEARCH_TOOLS.has(ev.tool)) searchCount++;
            else if (READ_TOOLS.has(ev.tool)) readCount++;
            emit();
            break;
          case 'tool_error':
            lastTool = ev.tool;
            emit();
            break;
          case 'stream_progress':
            // Accumulate for the live token estimate; don't emit per chunk
            // (that would flood the parent with progress events).
            streamedChars += ev.charDelta;
            break;
          case 'done':
            answer = ev.answer;
            usage = ev.tokenUsage;
            break;
          default:
            // Swallow thinking/compaction/etc. — only the answer is returned.
            break;
        }
      }
      emit(true);

      if (!answer) {
        return `Subagent (${typeKey}) finished without producing an answer.`;
      }
      return usage
        ? `${answer}\n\n_[subagent ${typeKey}, ${subagentModel}: ${usage.totalTokens} tokens]_`
        : answer;
    },
  });
}
