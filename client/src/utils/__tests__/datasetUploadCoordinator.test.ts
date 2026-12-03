import { DatasetUploadCoordinator, UploadConcurrencyGate, UploadOutcome } from '../datasetUploadCoordinator';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

const ok: UploadOutcome = { ok: true, status: 200, permanent: false };

describe('DatasetUploadCoordinator', () => {
  it('同一 key 上传期间只发送当前版本和最后一个最新版本', async () => {
    const coordinator = new DatasetUploadCoordinator();
    const first = deferred<UploadOutcome>();
    const second = deferred<UploadOutcome>();
    const calls: string[] = [];
    const task = async (value: string) => {
      calls.push(value);
      return calls.length === 1 ? first.promise : second.promise;
    };

    const a = coordinator.request('products', 'A', 1, 'user-a', task);
    const b = coordinator.request('products', 'B', 2, 'user-a', task);
    const c = coordinator.request('products', 'C', 3, 'user-a', task);
    expect(calls).toEqual(['A']);

    first.resolve(ok);
    expect((await a).ok).toBe(true);
    expect((await b).ok).toBe(true); // B 已被 C 取代，不再发送
    await Promise.resolve();
    expect(calls).toEqual(['A', 'C']);

    second.resolve(ok);
    expect((await c).ok).toBe(true);
  });

  it('相同内容已经成功后不再重复上传', async () => {
    const coordinator = new DatasetUploadCoordinator();
    let count = 0;
    const task = async () => { count++; return ok; };
    expect((await coordinator.request('products', 'A', 1, 'user-a', task)).ok).toBe(true);
    expect((await coordinator.request('products', 'A', 2, 'user-a', task)).ok).toBe(true);
    expect(count).toBe(1);
  });

  it('403 永久失败后同一账号不再重试，切换账号后重新允许', async () => {
    const coordinator = new DatasetUploadCoordinator();
    let count = 0;
    const denied = async (): Promise<UploadOutcome> => {
      count++;
      return { ok: false, status: 403, permanent: true };
    };

    expect((await coordinator.request('published_credit_x', 'A', 1, 'user-a', denied)).permanent).toBe(true);
    expect((await coordinator.request('published_credit_x', 'B', 2, 'user-a', denied)).permanent).toBe(true);
    expect(count).toBe(1);
    expect(coordinator.isBlocked('published_credit_x', 'user-a')).toBe(true);

    expect((await coordinator.request('published_credit_x', 'B', 3, 'user-b', denied)).ok).toBe(false);
    expect(count).toBe(2);
  });

  it('上一次上传完成后再次请求必须真正发送（空闲 lane 不得吞请求）', async () => {
    const coordinator = new DatasetUploadCoordinator();
    const calls: string[] = [];
    const task = async (value: string) => { calls.push(value); return ok; };
    // 串行三次：每次都在上一次完成之后才到达（用户连续新增的真实时序）
    expect((await coordinator.request('bills', 'A', 1, 'user-a', task)).ok).toBe(true);
    expect((await coordinator.request('bills', 'B', 2, 'user-a', task)).ok).toBe(true);
    expect((await coordinator.request('bills', 'C', 3, 'user-a', task)).ok).toBe(true);
    expect(calls).toEqual(['A', 'B', 'C']);
  });

  it('上传抛异常时排队版本仍会被重试发送', async () => {
    const coordinator = new DatasetUploadCoordinator();
    const calls: string[] = [];
    const task = async (value: string) => {
      calls.push(value);
      if (calls.length === 1) throw new Error('network reset');
      return ok;
    };
    const a = coordinator.request('orders', 'A', 1, 'user-a', task);
    const b = coordinator.request('orders', 'B', 2, 'user-a', task);
    expect((await a).ok).toBe(false);
    expect((await b).ok).toBe(true);
    expect(calls).toEqual(['A', 'B']);
  });
});

describe('UploadConcurrencyGate', () => {
  it('不同 key 同时提交时全局最多运行两个上传', async () => {
    const gate = new UploadConcurrencyGate(2);
    let active = 0;
    let peak = 0;
    const task = (release: Promise<void>) => gate.run(async () => {
      active++;
      peak = Math.max(peak, active);
      await release;
      active--;
      return ok;
    });
    const a = deferred<void>();
    const b = deferred<void>();
    const c = deferred<void>();
    const p1 = task(a.promise);
    const p2 = task(b.promise);
    const p3 = task(c.promise);
    await Promise.resolve();
    expect(peak).toBe(2);
    a.resolve();
    await p1;
    await Promise.resolve();
    expect(peak).toBe(2);
    b.resolve();
    await p2;
    c.resolve();
    await p3;
    expect(peak).toBe(2);
  });
});
