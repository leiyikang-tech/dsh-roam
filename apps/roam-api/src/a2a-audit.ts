// A2A 状态级审计：把 TaskPort 的写操作逐条留痕
//
// 为什么不能只在路由层记一条"收到一次 RPC"：
//   路由层只知道"调用了 SendMessage"，不知道它建了什么任务、把状态从哪推到哪。
//   审计要能回答"谁在什么时候把哪个任务从 RUNNING 改成了 CANCELLED"，就必须贴着 TaskPort 记。
//
// 身份怎么带下来：TaskPort 是进程内共享的一个对象，同时处理多个请求，
// 用模块级变量会串号。这里用 AsyncLocalStorage，在路由里把这次请求的身份放进去，
// 装饰器在写入时取当前异步上下文里的身份。

import { AsyncLocalStorage } from 'node:async_hooks';
import { recordAudit } from '../../../packages/domain/src/index.ts';
import type { TaskPort, TaskRecord, TaskAction, CreateTaskInput } from '../../../packages/a2a/src/task-port.ts';

export interface A2AIdentity {
  principalId: string;
  deviceId?: string;
  authenticated?: boolean;
}

const identity = new AsyncLocalStorage<A2AIdentity>();

/** 在路由层包住一次 A2A 调用，装饰器即可取到这次请求的身份 */
export function withA2AIdentity<T>(who: A2AIdentity, run: () => Promise<T>): Promise<T> {
  return identity.run(who, run);
}

export function currentA2AIdentity(): A2AIdentity | undefined {
  return identity.getStore();
}

/**
 * 装饰 TaskPort：只包写操作。
 * 读（get/list/findByMessage）不记审计——审计是"谁改了什么"，不是访问日志。
 */
export function auditedTaskPort(
  inner: TaskPort,
  deps: { store: any; clock: any },
): TaskPort {
  const who = () => currentA2AIdentity() ?? { principalId: 'a2a:anonymous' };

  const record = async (
    tenantId: string,
    entry: { action: string; taskId: string; detail?: Record<string, unknown> },
  ) => {
    const me = who();
    try {
      await recordAudit(
        deps,
        { tenantId, principalId: me.principalId, deviceId: me.deviceId, channel: 'a2a' },
        { type: 'task', action: entry.action, taskId: entry.taskId, detail: { ...entry.detail, authenticated: me.authenticated } },
      );
    } catch (error) {
      // 审计失败不能把业务打断，但必须吼一声
      console.warn('[roam-api] A2A 状态审计写入失败：', (error as Error).message);
    }
  };

  return {
    async create(input: CreateTaskInput): Promise<TaskRecord> {
      const task = await inner.create(input);
      await record(input.tenantId, {
        action: 'a2a-created',
        taskId: task.taskId,
        detail: { title: task.title, state: task.state, contextId: task.contextId ?? null },
      });
      return task;
    },

    get: (tenantId, taskId) => inner.get(tenantId, taskId),

    list: (tenantId, options) => inner.list(tenantId, options),

    async transition(
      tenantId: string,
      taskId: string,
      action: TaskAction,
      evidence?: Record<string, unknown>,
    ): Promise<TaskRecord> {
      const before = await inner.get(tenantId, taskId);
      const task = await inner.transition(tenantId, taskId, action, evidence);
      await record(tenantId, {
        action: 'a2a-transition',
        taskId,
        detail: {
          requested: action,
          from: before?.state ?? null,
          to: task.state,
          evidence: evidence ?? null,
        },
      });
      return task;
    },

    async appendMessage(tenantId: string, taskId: string, messageId: string, text: string): Promise<TaskRecord> {
      const task = await inner.appendMessage(tenantId, taskId, messageId, text);
      await record(tenantId, {
        action: 'a2a-message',
        taskId,
        detail: { messageId, chars: text.length },
      });
      return task;
    },

    ...(inner.findByMessage ? { findByMessage: (tenantId: string, messageId: string) => inner.findByMessage!(tenantId, messageId) } : {}),
    ...(inner.recordMessage
      ? { recordMessage: (tenantId: string, messageId: string, taskId: string) => inner.recordMessage!(tenantId, messageId, taskId) }
      : {}),
  };
}
