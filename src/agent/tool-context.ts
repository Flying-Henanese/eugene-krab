import type { MemoryManager } from '../memory/index.js';
import type { CronCallerContext } from '../cron/types.js';

/** Immutable trusted context for tools created during one Agent run. */
export type ToolRuntimeContext = Readonly<{
  scheduledTaskCaller?: CronCallerContext;
  /** Undefined preserves CLI behavior; null denies all private memory access. */
  memory?: MemoryManager | null;
  /** Gateway and delegated runs cannot use file tools to access private runtime state. */
  restrictPrivateFiles?: boolean;
  /** Exact large-result files produced by this run; never a directory grant. */
  readableRuntimeFiles?: ReadonlySet<string>;
}>;
