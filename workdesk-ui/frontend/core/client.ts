export type InstanceIdentity = {
  schema: number; channel: string; instance_id: string; process_instance: string;
  program_root: string; user_root: string; data_root: string;
  source_revision: string; source_dirty: boolean; implementation_revision: string; protocol: number;
  core_engine?: string; storage_schema?: number; owner_epoch?: number; legacy_bridge_protocol?: number;
};

export class CoreRequestError extends Error {
  constructor(message: string, public status?: number, public commandId?: string, public unknown = false) {
    super(message); this.name = 'CoreRequestError';
  }
}

type CommandContext = {id: string; kind: string; owner?: string};
const uncertain = new Map<string, CommandContext>();
let identity: InstanceIdentity | null = null;

function pendingKey() {
  return identity ? 'workdesk.core.pending:' + identity.instance_id + ':' + identity.data_root : '';
}

function savePending() {
  const key = pendingKey();
  if (!key || typeof sessionStorage === 'undefined') return;
  try { sessionStorage.setItem(key, JSON.stringify([...uncertain.values()])); } catch { /* The live window still retains the command identities. */ }
}

function restorePending() {
  const key = pendingKey();
  if (!key || typeof sessionStorage === 'undefined') return;
  try {
    const values = JSON.parse(sessionStorage.getItem(key) || '[]');
    if (Array.isArray(values)) for (const value of values) {
      if (typeof value?.id === 'string' && typeof value?.kind === 'string') uncertain.set(value.id, {
        id: value.id, kind: value.kind, owner: typeof value.owner === 'string' ? value.owner : undefined,
      });
    }
  } catch { /* Corrupt local display state never authorizes another send. */ }
}

function updatePending(command: CommandContext, retain: boolean, scope: string) {
  if (scope === pendingKey()) {
    if (retain) uncertain.set(command.id, command); else uncertain.delete(command.id);
    savePending();
    return;
  }
  if (!scope || typeof sessionStorage === 'undefined') return;
  try {
    const saved = JSON.parse(sessionStorage.getItem(scope) || '[]');
    const rows = Array.isArray(saved) ? saved.filter(value => value?.id !== command.id) : [];
    if (retain) rows.push(command);
    sessionStorage.setItem(scope, JSON.stringify(rows));
  } catch { /* An old instance response must never change the newly selected library. */ }
}

const protectedCommands: Readonly<Record<string,string>> = {
  'v2/memory-change/confirm': 'memory.change-confirm',
  'v1/api-keys': 'api-key.manage',
  'v1/chat-api-key': 'chat.api-key.save',
  'v1/chat-api-key/reuse': 'chat.api-key.reuse',
  'v1/chat-api-key/select': 'chat.api-key.select',
};

function commandContext(route: string, options?: RequestInit, owner?: string): CommandContext | undefined {
  if ((route !== 'v1/command' && !protectedCommands[route]) || typeof options?.body !== 'string') return;
  try {
    const value = JSON.parse(options.body);
    const kind = protectedCommands[route] || value.kind;
    if (typeof value.id === 'string' && typeof kind === 'string') return {
      id: value.id, kind, owner: owner || (typeof value.payload?.task_id === 'string' ? value.payload.task_id : undefined),
    };
  } catch { /* Invalid bodies are rejected by the service. */ }
}

function url(route: string) {
  if (!route || route.startsWith('/') || route.includes('://') || route.split('?')[0].split('/').includes('..')) {
    throw new CoreRequestError('读取位置无效。');
  }
  return 'api/' + route;
}

// Keep the deadline active until the body has been consumed. Aborting the
// local wait does not establish the outcome of a submitted command.
async function readResponse<T>(route: string, options: RequestInit | undefined,
    timeoutMs: number, consume: (res: Response) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const caller = options?.signal;
  const abort = () => controller.abort();
  if (caller?.aborted) abort();
  else caller?.addEventListener('abort', abort, {once: true});
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const res = await fetch(url(route), {cache: 'no-store', credentials: 'omit', ...options, signal: controller.signal});
    return await consume(res);
  } catch (error) {
    if (timedOut) throw new CoreRequestError('本机服务响应超时，请重新核对当前记录。');
    throw error;
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener('abort', abort);
  }
}

async function request<T = any>(route: string, options?: RequestInit, owner?: string): Promise<T> {
  const command = commandContext(route, options, owner);
  const scope = pendingKey();
  if (command) updatePending(command, true, scope);
  let res: Response;
  let data: any;
  try {
    const write = options?.method && options.method.toUpperCase() !== 'GET';
    ({res, data} = await readResponse(route, options, write ? 180_000 : 30_000,
      async response => ({res: response, data: await response.json()})));
    if (command && route === 'v1/command' && res.ok &&
        (!data?.receipt || typeof data.receipt !== 'object' || Array.isArray(data.receipt) ||
         (data.command_id !== undefined && data.command_id !== command.id))) {
      throw new CoreRequestError('本机服务未返回本次操作的有效回执。');
    }
  } catch (error) {
    if (command) {
      updatePending(command, true, scope);
      throw new CoreRequestError('操作回执未知，请核对原操作；不会自动重发。', undefined, command.id, true);
    }
    throw error;
  }
  if (!res.ok) {
    const unknown = !!command && data.explicit_rejection !== true &&
      (data.state === 'UNKNOWN' || data.no_resend === true || res.status >= 500);
    if (command) updatePending(command, unknown, scope);
    throw new CoreRequestError(data.error || '记录读取失败，当前状态未知。', res.status, command?.id, unknown);
  }
  if (command) updatePending(command, false, scope);
  return data as T;
}

async function loadIdentity(signal?: AbortSignal) {
  const value = await request<InstanceIdentity>('v1/instance', {signal});
  if (value.schema !== 1 || ![1, 2].includes(value.protocol) ||
      typeof value.instance_id !== 'string' || typeof value.data_root !== 'string') {
    throw new CoreRequestError('实例身份或协议不受支持。');
  }
  if (identity && (identity.instance_id !== value.instance_id || identity.data_root !== value.data_root)) uncertain.clear();
  identity = value;
  restorePending();
  return value;
}

async function command<T = any>(kind: string, payload: unknown, id: string = crypto.randomUUID(), owner?: string) {
  const frozen = structuredClone({id, kind, payload});
  return request<{receipt: T; command_id: string; replayed: boolean}>('v1/command', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(frozen),
  }, owner);
}

async function receipt(id: string) {
  const scope = pendingKey();
  const value = await request('v1/receipt?id=' + encodeURIComponent(id));
  if (value.state === 'RECORDED') updatePending({id,kind:value.kind},false,scope);
  return value;
}

/** Each new read invalidates earlier responses; commands are deliberately not cancelled. */
function createReadScope() {
  let generation = 0;
  let controller: AbortController | undefined;
  return {
    begin() {
      controller?.abort(); controller = new AbortController();
      const current = ++generation;
      return {signal: controller.signal, isCurrent: () => current === generation && !controller?.signal.aborted};
    },
    cancel() { ++generation; controller?.abort(); },
  };
}

export const coreClient = {
  request, command, receipt, loadIdentity, createReadScope,
  identity: () => identity,
  uncertainCommands: (owner?:string) => [...uncertain.values()].filter(item => !owner || !item.owner || item.owner === owner),
  async readText(route: string, options?: RequestInit) {
    return readResponse(route, options, 30_000, async res => {
      if (!res.ok) throw new CoreRequestError('成果读取失败，请重新核对文件版本。', res.status);
      return res.text();
    });
  },
};

export type CoreClient = typeof coreClient;
