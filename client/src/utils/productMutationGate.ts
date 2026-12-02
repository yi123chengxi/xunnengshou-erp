/**
 * 商品批量/回收站变更的串行闸门。
 *
 * 批量转回收站、恢复和永久删除都同时涉及商品表与回收站表，而且包含多次网络往返。
 * 查询不能在旧操作仍持有一份旧快照时并行开始，否则会把旧状态重新写回。
 * 这里只串行商品写操作；普通编辑不进入该队列，避免不必要地阻塞日常保存。
 */
let mutationTail: Promise<void> = Promise.resolve();

export function runProductMutation<T>(operation: () => Promise<T>): Promise<T> {
  const task = mutationTail.then(operation, operation);
  mutationTail = task.then(() => undefined, () => undefined);
  return task;
}

export function waitForProductMutations(): Promise<void> {
  return mutationTail;
}
