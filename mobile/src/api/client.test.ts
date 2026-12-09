jest.mock('../config/storage', () => ({
  getServerUrl: jest.fn(),
  setServerUrl: jest.fn(),
  clearServerUrl: jest.fn(),
  getStoredToken: jest.fn(),
  setStoredToken: jest.fn(),
  clearStoredToken: jest.fn(),
}));

import * as storage from '../config/storage';
import {
  addMaterial,
  ApiError,
  deleteMaterial,
  finishShoppingTrip,
  login,
  patchMaterial,
  pingServer,
  resolveBaseUrl,
  setCachedBaseUrl,
} from './client';

const mockedStorage = storage as jest.Mocked<typeof storage>;

function mockFetchOnce(status: number, body: unknown) {
  (globalThis.fetch as jest.Mock).mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'error',
    text: async () => JSON.stringify(body),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  setCachedBaseUrl(null);
  globalThis.fetch = jest.fn();
});

describe('resolveBaseUrl', () => {
  it('throws when no server URL is cached or stored', async () => {
    mockedStorage.getServerUrl.mockResolvedValueOnce(null);
    await expect(resolveBaseUrl()).rejects.toThrow(ApiError);
  });

  it('reads the stored server URL and caches it', async () => {
    mockedStorage.getServerUrl.mockResolvedValueOnce('https://qtask.example.com');
    await expect(resolveBaseUrl()).resolves.toBe('https://qtask.example.com');
    // Second call should use the cache, not hit storage again.
    await expect(resolveBaseUrl()).resolves.toBe('https://qtask.example.com');
    expect(mockedStorage.getServerUrl).toHaveBeenCalledTimes(1);
  });
});

describe('pingServer', () => {
  it('returns true when the health endpoint responds ok', async () => {
    mockFetchOnce(200, {});
    await expect(pingServer('https://qtask.example.com')).resolves.toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledWith('https://qtask.example.com/health');
  });

  it('strips a trailing slash before requesting /health', async () => {
    mockFetchOnce(200, {});
    await pingServer('https://qtask.example.com/');
    expect(globalThis.fetch).toHaveBeenCalledWith('https://qtask.example.com/health');
  });

  it('returns false when the request throws (offline/unreachable)', async () => {
    (globalThis.fetch as jest.Mock).mockRejectedValueOnce(new Error('network down'));
    await expect(pingServer('https://qtask.example.com')).resolves.toBe(false);
  });
});

describe('login', () => {
  beforeEach(() => {
    setCachedBaseUrl('https://qtask.example.com');
  });

  it('stores the returned token on success', async () => {
    mockFetchOnce(200, { token: 'jwt-token', user: { id: 'u1', email: 'a@example.com' } });
    const result = await login('a@example.com', 'hunter2');
    expect(result.token).toBe('jwt-token');
    expect(mockedStorage.setStoredToken).toHaveBeenCalledWith('jwt-token');
  });

  it('throws an ApiError carrying the server error message on failure', async () => {
    mockFetchOnce(401, { error: 'Invalid credentials' });
    await expect(login('a@example.com', 'wrong')).rejects.toMatchObject({
      message: 'Invalid credentials',
      status: 401,
    });
    expect(mockedStorage.setStoredToken).not.toHaveBeenCalled();
  });
});

describe('shopping item endpoints', () => {
  beforeEach(() => {
    setCachedBaseUrl('https://qtask.example.com');
    mockedStorage.getStoredToken.mockResolvedValue('tok');
  });

  const lastCall = () => (globalThis.fetch as jest.Mock).mock.calls.at(-1) as [string, RequestInit];

  it('adds an item to the task itself', async () => {
    mockFetchOnce(201, { task: { _id: 't1' }, lineId: 'l1' });
    await expect(addMaterial('t1', { description: 'Milk', quantity: 2 })).resolves.toMatchObject({ lineId: 'l1' });
    const [url, init] = lastCall();
    expect(url).toBe('https://qtask.example.com/api/tasks/t1/materials');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ description: 'Milk', quantity: 2 });
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('addresses subtask lines with ?path=', async () => {
    mockFetchOnce(200, { task: { _id: 't1' }, lineId: 'l1' });
    await patchMaterial('t1', 'l1', { status: 'purchased' }, ['s1', 's2']);
    expect(lastCall()[0]).toBe('https://qtask.example.com/api/tasks/t1/materials/l1?path=s1,s2');
    expect(lastCall()[1].method).toBe('PATCH');

    mockFetchOnce(200, { task: { _id: 't1' }, lineId: 'l1' });
    await deleteMaterial('t1', 'l1', []);
    expect(lastCall()[0]).toBe('https://qtask.example.com/api/tasks/t1/materials/l1');
    expect(lastCall()[1].method).toBe('DELETE');
  });

  it('times out a hung shopping request as a retryable (status 0) error', async () => {
    jest.useFakeTimers();
    (globalThis.fetch as jest.Mock).mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
        })
    );
    const pending = patchMaterial('t1', 'l1', { status: 'purchased' });
    const assertion = expect(pending).rejects.toMatchObject({ status: 0, message: 'Request timed out' });
    await jest.advanceTimersByTimeAsync(15_000);
    await assertion;
    jest.useRealTimers();
  });

  it('surfaces the catch-all 404 of a server without finish-trip', async () => {
    mockFetchOnce(404, { error: 'Not found' });
    await expect(finishShoppingTrip('t1')).rejects.toMatchObject({ status: 404, message: 'Not found' });
    expect(lastCall()[0]).toBe('https://qtask.example.com/api/tasks/t1/shopping/finish-trip');
  });
});
