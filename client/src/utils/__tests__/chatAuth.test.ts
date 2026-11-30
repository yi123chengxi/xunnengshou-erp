import { fetchUnreadCount } from '../chatSocket';

describe('chat REST authentication', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    localStorage.clear();
  });

  it('未读数请求会携带登录 JWT，避免服务端返回 401', async () => {
    localStorage.setItem('username', 'owner001');
    localStorage.setItem('token', 'signed-token');
    let capturedInit: RequestInit | undefined;
    global.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return {
        ok: true,
        json: async () => ({ count: 3 }),
      } as Response;
    }) as typeof fetch;

    const count = await fetchUnreadCount();
    expect(count).toBe(3);

    const headers = capturedInit?.headers as Headers;
    expect(headers.get('Authorization')).toBe('Bearer signed-token');
    expect(headers.get('X-Username')).toBe('owner001');
  });
});
