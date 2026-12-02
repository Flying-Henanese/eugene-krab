import { Agent } from '../agent/agent.js';
import { InMemoryChatHistory } from '../utils/in-memory-chat-history.js';
import { createMessageQueue, type MessageQueue, type QueuePriority } from '../utils/message-queue.js';
import { HEARTBEAT_OK_TOKEN } from './heartbeat/suppression.js';
import type { AgentEvent, DoneEvent } from '../agent/types.js';
import type { GroupContext } from '../agent/prompts.js';
import type { ToolRuntimeContext } from '../agent/tool-context.js';
import type { ToolExecutionBudgetConfig } from '../agent/tool-budget.js';

type SessionState = {
  history: InMemoryChatHistory;
  tail: Promise<void>;
  queue: MessageQueue;
  isRunning: boolean;
};

const sessions = new Map<string, SessionState>();

function getSession(sessionKey: string, model: string): SessionState {
  const existing = sessions.get(sessionKey);
  if (existing) {
    return existing;
  }
  const created: SessionState = {
    history: new InMemoryChatHistory(model),
    tail: Promise.resolve(),
    queue: createMessageQueue(),
    isRunning: false,
  };
  sessions.set(sessionKey, created);
  return created;
}

/**
 * Check whether an agent is currently running for a given session.
 * Used by the gateway to decide whether to enqueue or start a new turn.
 */
export function isSessionRunning(sessionKey: string): boolean {
  return sessions.get(sessionKey)?.isRunning ?? false;
}

/** Atomically reserve a session before any asynchronous pre-run channel work. */
export function claimSessionForRun(sessionKey: string, model: string): boolean {
  const session = getSession(sessionKey, model);
  if (session.isRunning) {
    return false;
  }
  session.isRunning = true;
  return true;
}

/**
 * Enqueue a message for a session whose agent is currently running.
 * The agent will drain the queue between tool rounds.
 */
export function enqueueForSession(
  sessionKey: string,
  model: string,
  text: string,
  priority: QueuePriority = 'next',
  id?: string,
): void {
  const session = getSession(sessionKey, model);
  session.queue.enqueue({
    text,
    id,
    priority,
    enqueuedAt: Date.now(),
    source: `whatsapp:${sessionKey}`,
  });
}

export type AgentRunRequest = {
  sessionKey: string;
  query: string;
  model: string;
  modelProvider: string;
  maxIterations?: number;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void | Promise<void>;
  messageId?: string;
  /** Keep queued chat messages out of a turn that handles a channel operation. */
  deferQueuedMessages?: boolean;
  onTurnComplete?: (turn: {
    messages: ReadonlyArray<{ id?: string; text: string }>;
    completed: boolean;
    answer: string;
    toolCalls: DoneEvent['toolCalls'];
  }) => void | Promise<void>;
  isHeartbeat?: boolean;
  /** Run without persistent session history or memory (minimal context, ~95% token savings). */
  isolatedSession?: boolean;
  channel?: string;
  groupContext?: GroupContext;
  /** Trusted context used to bind context-sensitive tools to this run. */
  toolContext?: ToolRuntimeContext;
  followUpToolContext?: ToolRuntimeContext;
  /** Optional structural tool restriction for this run. */
  toolAllowlist?: string[];
  /** Optional hard per-run tool execution budget. */
  toolExecutionBudget?: ToolExecutionBudgetConfig;
  /** Reserve the final allowed iteration for synthesis. */
  reserveFinalIteration?: boolean;
};

export async function runAgentForMessage(req: AgentRunRequest): Promise<string> {
  const isolated = req.isolatedSession ?? false;
  const session = isolated ? null : getSession(req.sessionKey, req.model);
  let finalAnswer = '';

  const run = async () => {
    if (session) session.isRunning = true;
    try {
      const runTurn = async (query: string, inputs: Array<{ id?: string; text: string }>, toolContext?: ToolRuntimeContext, deferQueue = false) => {
        session?.history.saveUserQuery(query);
        let done: DoneEvent | undefined;
        try {
          const agent = await Agent.create({
            model: req.model,
            modelProvider: req.modelProvider,
            maxIterations: req.maxIterations ?? 10,
            signal: req.signal,
            channel: req.channel ?? 'headless',
            groupContext: req.groupContext,
            toolContext: { ...toolContext, restrictPrivateFiles: true },
            toolAllowlist: req.toolAllowlist,
            toolExecutionBudget: req.toolExecutionBudget,
            reserveFinalIteration: req.reserveFinalIteration,
            memoryEnabled: !isolated,
            messageQueue: deferQueue ? undefined : session?.queue,
          });
          for await (const event of agent.run(query, session?.history)) {
            await req.onEvent?.(event);
            if (event.type === 'queue_drain' && req.onTurnComplete) {
              inputs.push(...(event.messages ?? event.texts.map(text => ({ text }))));
            }
            if (event.type === 'done') done = event;
          }
        } catch (error) {
          await req.onTurnComplete?.({ messages: inputs, answer: '', toolCalls: [], completed: false });
          throw error;
        }
        if (done) finalAnswer = done.answer;
        if (req.onTurnComplete) {
          const cancelled = req.signal?.aborted;
          await req.onTurnComplete({ messages: inputs, answer: cancelled ? '' : done?.answer ?? '',
            toolCalls: done?.toolCalls ?? [], completed: !cancelled && done?.completed === true });
          if (done?.answer && session && !cancelled) await session.history.saveAnswer(done.answer);
        }
      };

      await runTurn(req.query, [{ id: req.messageId, text: req.query }], req.toolContext, req.deferQueuedMessages);
      // Messages arriving after the last in-turn drain belong to a fresh turn.
      while (session && !req.signal?.aborted && !session.queue.isEmpty()) {
        const remaining = session.queue.dequeueAll();
        await runTurn(remaining.map(m => m.text).join('\n\n'), remaining, req.followUpToolContext ?? req.toolContext);
        if (!req.onTurnComplete) break;
      }

      if (finalAnswer && session && !req.onTurnComplete) {
        await session.history.saveAnswer(finalAnswer);
      }

      // Prune HEARTBEAT_OK turns to avoid context pollution
      if (session && req.isHeartbeat && finalAnswer.trim().toUpperCase().includes(HEARTBEAT_OK_TOKEN)) {
        session.history.pruneLastTurn();
      }
    } finally {
      if (session) {
        session.isRunning = false;
      }
    }
  };

  if (session) {
    // Serialize per-session turns while allowing cross-session concurrency.
    session.tail = session.tail.then(run, run);
    await session.tail;
  } else {
    await run();
  }
  return finalAnswer;
}
