import { randomBytes, randomUUID } from 'node:crypto';
import { NotionStore } from './store.js';
import { NotionOAuth } from './oauth.js';
import { NotionArchiveService, type ExistingWorkspaceSelection } from './service.js';
import { notionId } from './mcp.js';
import { callerSchema, digest, ownerFor, NotionError, type ArchiveCaller } from './types.js';

type Setup = { id: string; ticketHash: string; root: string; expiresAt: number;
  caller?: ArchiveCaller; grantId?: string; complete?: boolean };

/** Only a terminal-issued bearer ticket can enroll the deployment's one personal chat. */
export class NotionPersonalSetup {
  constructor(private readonly store: NotionStore, private readonly oauth: NotionOAuth,
    private readonly archive: NotionArchiveService, private readonly now = Date.now) {}

  async issue(root: string): Promise<{ id: string; ticket: string; expiresAt: number }> {
    const normalizedRoot = notionId(root);
    return this.store.exclusive('personal:operation', async () => this.store.transaction(() => {
      const old = this.store.getSecret<Setup>('personal:setup');
      if (old && !old.complete && old.expiresAt > this.now()) throw new NotionError('setup_in_progress');
      const ticket = randomBytes(24).toString('base64url');
      const setup: Setup = { id: randomUUID(), ticketHash: digest(ticket), root: normalizedRoot, expiresAt: this.now() + 600_000 };
      this.store.putSecret('personal:setup', setup);
      return { id: setup.id, ticket, expiresAt: setup.expiresAt };
    }), this.now);
  }

  claim(caller: ArchiveCaller, ticket: string): void {
    callerSchema.parse(caller);
    this.store.transaction(() => {
      const setup = this.current();
      if (setup.caller || setup.ticketHash !== digest(ticket)) throw new NotionError('invalid_pairing_ticket');
      const allowed = this.store.getSecret<ArchiveCaller>('personal:caller');
      if (allowed && !this.sameCaller(allowed, caller)) throw new NotionError('personal_chat_required');
      this.store.putSecret('personal:caller', caller);
      this.store.putSecret('personal:setup', { ...setup, caller });
    });
  }

  paired(id: string): boolean { const setup = this.current(id); return Boolean(setup.caller); }

  async begin(id: string): Promise<string> {
    return this.store.exclusive('personal:operation', async () => {
      const setup = this.current(id);
      if (!setup.caller || setup.grantId) throw new NotionError('pairing_required');
      const start = await this.oauth.begin(setup.caller);
      this.current(id);
      this.store.putSecret('personal:setup', { ...setup, grantId: start.id,
        expiresAt: Math.min(setup.expiresAt, start.expiresAt) });
      return start.url;
    }, this.now);
  }

  cancel(id: string): void {
    this.store.transaction(() => {
      const setup = this.store.getSecret<Setup>('personal:setup');
      if (setup?.id === id && !setup.complete) this.store.remove('secrets', 'personal:setup');
    });
  }

  async command(caller: ArchiveCaller, command: string, argument?: string): Promise<string> {
    if (command === 'pair') {
      this.claim(caller, argument ?? '');
      return '配对成功。请回到管理员终端打开授权链接，完成后在本私聊发送 /notion status。';
    }
    this.requireCaller(caller);
    if (command === 'status') {
      const setup = this.store.getSecret<Setup>('personal:setup');
      if (setup && !setup.complete && setup.expiresAt <= this.now()) {
        return '本次 Notion 配对或授权已过期，尚未激活新的绑定。请让管理员重新运行配置脚本，按新配对码重新授权并确认。';
      }
      if (setup && !setup.complete && setup.expiresAt > this.now() && setup.grantId) {
        const pending = this.oauth.pending(caller, setup.grantId);
        if (pending) return `待确认工作区：${pending.workspaceName ?? pending.workspaceId}\n目标页面：https://www.notion.so/${setup.root.replaceAll('-', '')}\n确认后会在此页面初始化两个研究数据库。\n/notion confirm ${setup.id}`;
        return '等待浏览器授权，请在管理员终端打开链接。';
      }
      const connection = this.archive.connection(caller);
      return connection ? `Notion ${connection.enabled ? '已连接' : '已暂停或解绑'}；${connection.workspace ? '数据库已初始化' : '数据库未初始化'}。` : '尚未连接 Notion。请在管理员终端启动配置。';
    }
    return this.store.exclusive('personal:operation', async () => {
      this.requireCaller(caller);
      if (command === 'pause' || command === 'disconnect') {
        const setup = this.store.getSecret<Setup>('personal:setup');
        if (setup && !setup.complete) this.cancel(setup.id);
        if (command === 'pause') this.archive.pause(caller); else this.archive.disconnect(caller);
        return command === 'pause' ? 'Notion 已暂停。重新运行配置脚本可恢复连接。' : 'Notion 已解绑，历史档案保留。';
      }
      if (command !== 'confirm') return '命令：/notion status、/notion confirm <确认码>、/notion pause、/notion disconnect';
      const setup = this.current(argument ?? '');
      if (!setup.caller || !this.sameCaller(setup.caller, caller) || !setup.grantId) throw new NotionError('pairing_required');
      this.oauth.confirm(caller, setup.grantId);
      await this.archive.connect(caller, setup.grantId, setup.root);
      await this.archive.initialize(caller);
      this.store.putSecret('personal:setup', { ...setup, complete: true });
      return 'Notion 授权、私聊绑定和数据库初始化已完成。现在可在本私聊查询工作台或按明确指令归档研究记录。';
    }, this.now);
  }

  /** Administrator repair after the original chat already confirmed and connected this target. */
  async completeInitialization(existing: ExistingWorkspaceSelection): Promise<void> {
    await this.store.exclusive('personal:operation', async () => {
      const setup = this.store.getSecret<Setup>('personal:setup');
      if (!setup?.caller || !setup.grantId) throw new NotionError('confirmed_binding_required');
      this.requireCaller(setup.caller);
      const connection = this.archive.connection(setup.caller);
      const grant = this.store.get<{ confirmed: boolean }>('grants', setup.grantId);
      if (!grant?.confirmed || !connection?.enabled || connection.id !== setup.grantId || connection.root !== setup.root) {
        throw new NotionError('confirmed_binding_required');
      }
      // Expiry gates the user's first confirmation; it does not undo an already confirmed binding.
      await this.archive.initialize(setup.caller, existing);
      this.store.putSecret('personal:setup', { ...setup, complete: true });
    }, this.now);
  }

  private current(id?: string): Setup {
    const setup = this.store.getSecret<Setup>('personal:setup');
    if (!setup || setup.complete || setup.expiresAt <= this.now() || (id !== undefined && setup.id !== id)) throw new NotionError('setup_expired_or_missing');
    return setup;
  }
  private requireCaller(caller: ArchiveCaller): void {
    const allowed = this.store.getSecret<ArchiveCaller>('personal:caller');
    if (!allowed || !this.sameCaller(allowed, caller)) throw new NotionError('personal_chat_required');
  }
  private sameCaller(a: ArchiveCaller, b: ArchiveCaller): boolean { return ownerFor(a) === ownerFor(b) && a.chatId === b.chatId; }
}
