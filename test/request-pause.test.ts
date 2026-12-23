import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ConfigSchema } from '../src/config/schema.js';
import { categoryInfo } from '../src/app/catalog.js';
import { DcscHttpClient } from '../src/http/request.js';
import { DcscService } from '../src/mcp/service.js';

const answer = vi.hoisted(() => vi.fn<() => number>());
vi.mock('undici', async (importOriginal) => ({
  ...await importOriginal<object>(),
  request: async () => {
    const status = answer();
    return { statusCode: status, headers: { 'content-type': 'application/problem+json' }, body: { text: async () => '{}', arrayBuffer: async () => Buffer.from('{}') } };
  },
}));

const config = ConfigSchema.parse({ files: { persistSessions: false }, logLevel: 'silent' });
const { openMs, consecutive5xxTrip } = config.breaker;

beforeEach(() => { vi.useFakeTimers(); answer.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

async function pausedClient() {
  const http = new DcscHttpClient(config);
  const { locale } = new DcscService(config);
  const send = () => http.send({ endpoint: 'test', method: 'GET', path: '/locales', requiresSolution: false, responseKind: 'json',
    ctx: { corrId: 'test', locale } });
  answer.mockReturnValue(500);
  for (let failures = 0; failures < consecutive5xxTrip; failures += 1) await expect(send()).rejects.toThrow(/HTTP 500/);
  expect(http.health.breaker).toBe('open');
  return { http, send };
}

it('waits out the pause after repeated failures instead of handing it to the caller', async () => {
  const { send } = await pausedClient();
  answer.mockReset().mockReturnValue(200);
  const waiting = Promise.all([send(), send()]);
  await vi.advanceTimersByTimeAsync(openMs - 1);
  expect(answer).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await waiting).toHaveLength(2);
});

it('stops waiting, for every request, once DCSC still fails after the pause', async () => {
  const { send } = await pausedClient();
  answer.mockClear();
  const results = Promise.allSettled(Array.from({ length: 10 }, send));
  await vi.advanceTimersByTimeAsync(openMs + 10_000);
  expect((await results).filter(({ status }) => status === 'rejected')).toHaveLength(10);
  const refused = expect(send()).rejects.toThrow('DCSC keeps failing');
  await vi.advanceTimersByTimeAsync(1_000);
  await refused;
  expect(answer).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(openMs);
  answer.mockReturnValue(200);
  const recovered = send().then(() => Promise.all([send(), send(), send()]));
  await vi.advanceTimersByTimeAsync(5_000);
  await recovered;
});

it('answers a product list of one family with the lookup that has it, without asking DCSC', async () => {
  const service = new DcscService(config);
  await expect(categoryInfo(service, { kind: 'products', categoryId: 'STG@Storage@DS Series@DS5200' }))
    .rejects.toThrow('kind "tree" and categoryPath ["Storage","DS Series","DS5200"]');
  expect(answer).not.toHaveBeenCalled();
});
