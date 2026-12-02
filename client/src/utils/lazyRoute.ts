import React from 'react';

type RouteModule = { default: React.ComponentType<any> };

function withTimeout<T>(factory: () => Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}页面代码加载超时`)), timeoutMs);
    factory().then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

/**
 * 页面 chunk 首次加载失败时自动重试一次，超时则交给路由错误边界显示“重新加载”。
 * React.Suspense 本身没有超时；没有这一层时，网络挂起会让页面永久停在“页面加载中”。
 */
export function lazyRouteWithRetry(
  factory: () => Promise<RouteModule>,
  label: string,
  timeoutMs = 20_000,
): React.LazyExoticComponent<React.ComponentType<any>> {
  return React.lazy(async () => {
    try {
      return await withTimeout(factory, timeoutMs, label);
    } catch {
      // 新部署瞬间旧 chunk 可能已被替换；短暂等待后用当前 index 再请求一次。
      await new Promise(resolve => setTimeout(resolve, 400));
      return await withTimeout(factory, timeoutMs, label);
    }
  });
}
