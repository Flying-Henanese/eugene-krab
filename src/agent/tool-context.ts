import type { MemoryManager } from '../memory/index.js';
import type { CronCallerContext } from '../cron/types.js';
import type { WorkspaceRequest } from '../integrations/notion/workspace.js';
import type { RunArchiveRequest } from '../integrations/notion/archive-requests.js';

/** Immutable trusted context for tools created during one Agent run. */
export type ToolRuntimeContext = Readonly<{
  scheduledTaskCaller?: CronCallerContext;
  /** Read operations pre-bound to the authenticated Feishu caller. */
  notionWorkspace?: (request: WorkspaceRequest, signal?: AbortSignal) => Promise<unknown>;
  /** Research operations bound to the verified caller and the current user message. */
  notionArchive?: RunArchiveRequest;
  /** Undefined preserves CLI behavior; null denies all private memory access. */
  memory?: MemoryManager | null;
  /** Gateway and delegated runs cannot use file tools to access private runtime state. */
  restrictPrivateFiles?: boolean;
  /** Exact large-result files produced by this run; never a directory grant. */
  readableRuntimeFiles?: ReadonlySet<string>;
}>;
