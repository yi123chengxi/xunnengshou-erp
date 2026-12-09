import { useEffect, useRef, useState } from 'react';

/**
 * 测量表格容器可用高度并让表体铺满剩余空间。
 * 纵向滚动只发生在 .ant-table-body，分页器始终贴在容器底部。
 */
export default function useFillTableHeight<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [scrollY, setScrollY] = useState<number>(240);

  useEffect(() => {
    let frame = 0;
    let resizeObserver: ResizeObserver | null = null;
    let mutationObserver: MutationObserver | null = null;

    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const host = ref.current;
        if (!host) return;
        const header = host.querySelector('.ant-table-thead') as HTMLElement | null;
        const pagination = host.querySelector('.ant-pagination') as HTMLElement | null;
        if (!header) return;
        const paginationSpace = pagination ? pagination.offsetHeight + 16 : 48;
        const available = Math.max(120, Math.floor(host.clientHeight - header.offsetHeight - paginationSpace - 2));
        setScrollY(current => current === available ? current : available);
        const body = host.querySelector('.ant-table-body') as HTMLElement | null;
        const minHeight = `${available}px`;
        if (body && body.style.minHeight !== minHeight) body.style.minHeight = minHeight;
      });
    };

    const timer = window.setTimeout(measure, 80);
    window.addEventListener('resize', measure);
    if (typeof ResizeObserver !== 'undefined' && ref.current) {
      resizeObserver = new ResizeObserver(measure);
      resizeObserver.observe(ref.current);
    }
    if (typeof MutationObserver !== 'undefined' && ref.current) {
      mutationObserver = new MutationObserver(measure);
      mutationObserver.observe(ref.current, { childList: true, subtree: true });
    }

    return () => {
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', measure);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, []);

  return { ref, scrollY };
}
