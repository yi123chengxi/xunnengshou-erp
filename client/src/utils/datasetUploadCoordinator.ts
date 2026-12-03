export interface UploadOutcome {
  ok: boolean;
  status: number;
  permanent: boolean;
}

interface Waiter {
  value: string;
  ts: number;
  resolve: (outcome: UploadOutcome) => void;
}

interface Lane {
  account: string;
  current: Waiter;
  promise: Promise<UploadOutcome>;
  queued: Waiter | null;
  lastAckedValue: string;
  blocked: boolean;
  blockedStatus: number;
}

/**
 * 同一 dataset key 的“单飞行 + 最新版本排队”协调器。
 *
 * - 相同内容已经成功上传：直接跳过。
 * - 请求正在上传：新内容只保留最后一份，旧排队版本视为已被更新版本取代。
 * - 403/400 等永久失败：当前会话不再重复请求同一 key。
 * - 账号或令牌变化：清空状态，允许新会话重新判断权限。
 * - 上传完成且无排队时立即释放 lane：否则空闲 lane 会吞掉后续请求
 *   （queued 挂上后已无运行中的执行流去 drain，表现为“第一次同步、第二次静默丢失”）。
 */
export class DatasetUploadCoordinator {
  private readonly lanes = new Map<string, Lane>();
  /** 已成功上传的内容指纹（lane 释放后仍保留，用于同内容去重） */
  private readonly acked = new Map<string, { account: string; value: string }>();

  request(
    key: string,
    value: string,
    ts: number,
    account: string,
    task: (value: string, ts: number) => Promise<UploadOutcome>,
  ): Promise<UploadOutcome> {
    const existing = this.lanes.get(key);
    if (existing && existing.account !== account) this.lanes.delete(key);
    const lane = this.lanes.get(key);
    if (lane) {
      if (lane.blocked) {
        return Promise.resolve({ ok: false, status: lane.blockedStatus, permanent: true });
      }
      if (lane.lastAckedValue === value) {
        return Promise.resolve({ ok: true, status: 200, permanent: false });
      }
      if (lane.current.value === value) return lane.promise;

      // 相同 key 正在上传时，只保留最新版本。被取代的版本不再需要由调用方重试。
      if (lane.queued?.value !== value) {
        lane.queued?.resolve({ ok: true, status: 200, permanent: false });
        return new Promise(resolve => {
          lane.queued = { value, ts, resolve };
        });
      }
      return new Promise(resolve => {
        const old = lane.queued!;
        const waiters = [old.resolve, resolve];
        lane.queued = {
          value,
          ts,
          resolve: outcome => waiters.forEach(fn => fn(outcome)),
        };
      });
    }
    // 无飞行中的 lane（含上一次已完成释放）：同内容已成功上传过则跳过，否则重新起飞
    const done = this.acked.get(key);
    if (done && done.account === account && done.value === value) {
      return Promise.resolve({ ok: true, status: 200, permanent: false });
    }
    return this.start(key, value, ts, account, task);
  }

  isBlocked(key: string, account: string): boolean {
    const lane = this.lanes.get(key);
    return !!lane && lane.account === account && lane.blocked;
  }

  private start(
    key: string,
    value: string,
    ts: number,
    account: string,
    task: (value: string, ts: number) => Promise<UploadOutcome>,
  ): Promise<UploadOutcome> {
    let resolveCurrent!: (outcome: UploadOutcome) => void;
    const promise = new Promise<UploadOutcome>(resolve => { resolveCurrent = resolve; });
    const lane: Lane = {
      account,
      current: { value, ts, resolve: resolveCurrent },
      promise,
      queued: null,
      lastAckedValue: '',
      blocked: false,
      blockedStatus: 0,
    };
    this.lanes.set(key, lane);

    void (async () => {
      try {
        const outcome = await task(value, ts);
        if (outcome.ok) {
          lane.lastAckedValue = value;
          this.acked.set(key, { account, value });
        }
        if (outcome.permanent) {
          lane.blocked = true;
          lane.blockedStatus = outcome.status;
        }
        lane.current.resolve(outcome);
        if (lane.queued && !lane.blocked) {
          const next = lane.queued;
          lane.queued = null;
          this.restart(key, lane, next, task);
        } else if (lane.blocked && lane.queued) {
          lane.queued.resolve({ ok: false, status: outcome.status, permanent: true });
          lane.queued = null;
        } else if (!lane.blocked && !lane.queued) {
          // 空闲即释放：后续请求必须能重新起飞，不能挂在已结束的 lane 上
          this.lanes.delete(key);
        }
      } catch {
        lane.current.resolve({ ok: false, status: 0, permanent: false });
        if (lane.queued && !lane.blocked) {
          // 上传抛异常时排队版本不能陪葬：交给 restart 重试
          const next = lane.queued;
          lane.queued = null;
          this.restart(key, lane, next, task);
        } else if (!lane.queued) {
          this.lanes.delete(key);
        }
      }
    })();
    return promise;
  }

  private restart(
    key: string,
    oldLane: Lane,
    next: Waiter,
    task: (value: string, ts: number) => Promise<UploadOutcome>,
  ): void {
    let resolveCurrent!: (outcome: UploadOutcome) => void;
    const promise = new Promise<UploadOutcome>(resolve => { resolveCurrent = resolve; });
    const lane: Lane = {
      account: oldLane.account,
      current: { value: next.value, ts: next.ts, resolve: resolveCurrent },
      promise,
      queued: null,
      lastAckedValue: oldLane.lastAckedValue,
      blocked: false,
      blockedStatus: 0,
    };
    this.lanes.set(key, lane);
    void promise.then(next.resolve);
    void (async () => {
      try {
        const outcome = await task(next.value, next.ts);
        if (outcome.ok) {
          lane.lastAckedValue = next.value;
          this.acked.set(key, { account: lane.account, value: next.value });
        }
        if (outcome.permanent) {
          lane.blocked = true;
          lane.blockedStatus = outcome.status;
        }
        lane.current.resolve(outcome);
        if (lane.queued && !lane.blocked) {
          const queued = lane.queued;
          lane.queued = null;
          this.restart(key, lane, queued, task);
        } else if (lane.blocked && lane.queued) {
          lane.queued.resolve({ ok: false, status: outcome.status, permanent: true });
          lane.queued = null;
        } else if (!lane.blocked && !lane.queued) {
          this.lanes.delete(key);
        }
      } catch {
        lane.current.resolve({ ok: false, status: 0, permanent: false });
        if (lane.queued && !lane.blocked) {
          const queued = lane.queued;
          lane.queued = null;
          this.restart(key, lane, queued, task);
        } else if (!lane.queued) {
          this.lanes.delete(key);
        }
      }
    })();
  }
}

/** 全局上传并发闸门：不同 key 也限制同时写入数量，避免大量小 PUT 把数据库锁等拖到十几秒。 */
export class UploadConcurrencyGate {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit = 2) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}
