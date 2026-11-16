import type { AgentConfig } from './types.js';
import { MemoryManager } from '../memory/index.js';
import { createMemoryScopeId } from '../memory/scope.js';

/** Fail closed for gateway requests without a trusted private-chat route. */
export function resolveAgentMemory(config: AgentConfig): MemoryManager | null | undefined {
  if (config.memoryEnabled === false || config.toolContext?.memory === null) return null;
  const isCli = !config.channel || config.channel === 'cli';
  if (isCli && !config.toolContext?.restrictPrivateFiles) return undefined;
  const caller = config.toolContext?.scheduledTaskCaller;
  if (config.channel !== 'feishu' || caller?.channel !== 'feishu') return null;
  const memory = MemoryManager.createScoped(createMemoryScopeId(caller));
  return memory.isEnabled() ? memory : null;
}
