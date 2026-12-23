import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AsyncTtlCache, CATALOG_TTL_MS } from '../src/app/runtime.js';
import { ConfigSchema } from '../src/config/schema.js';
import { MetadataCache } from '../src/files/metadataCache.js';
import { DcscService } from '../src/mcp/service.js';
import { registerTools } from '../src/mcp/tools.js';
import type { RawConfiguration } from '../src/model/types.js';

type Obj = Record<string, unknown>;
type Handler = (args: Obj) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

const services: DcscService[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(services.splice(0).map(service => service.close()));
});

const memory = { code: 'MEM1', description: '64GB RDIMM', unitPrice: 10, max: 32 };
const fan = { code: 'FAN1', description: 'Performance fan', unitPrice: 5, max: 6 };
const adapter = { code: 'BF3', description: 'BlueField B3220 adapter', unitPrice: 20, max: 4 };

function tree(totalPrice: number, features: Obj[], selected: number): RawConfiguration {
  return { id: 'node', code: 'NODE', sliceCtoCode: 'NODE', type: 'server', quantity: 1, totalPrice,
    tabs: [{ title: 'Parts', subTabs: [{ title: 'Parts', sections: [{ name: 'PARTS', description: 'Parts', features,
      results: [{ code: 'MEM1', quantity: selected }] }] }] },
    { title: 'Software', type: 'software', subTabs: [{ title: 'OS', sections: [{ name: 'OS', description: 'OS',
      features: [{ code: 'OS1', description: 'Linux', unitPrice: 1, max: 4 }], results: [{ code: 'OS1', quantity: 1 }] }] }] }] } as unknown as RawConfiguration;
}

/** A product sold in two solution modes, only one of which offers the adapter, and which DCSC reprices after launch. */
function setup(recalculate: () => Promise<RawConfiguration>, offered: Obj[] = [memory, fan]) {
  const service = new DcscService(ConfigSchema.parse({ files: { persistSessions: false }, logLevel: 'silent' }));
  services.push(service);
  const modes = ['General Purpose', 'HPC'];
  vi.spyOn(service, 'solutionModes').mockResolvedValue(modes.map(mode => ({ mode })) as never);
  vi.spyOn(service, 'resolveSolution').mockImplementation(async (_ctx, mode = modes[0]!) => ({ solutionMode: mode, masterSlices: ['X'] }));
  vi.spyOn(service, 'catalog').mockResolvedValue({ tree: [], entries: [{ code: 'NODE' }], fetchedAt: 0 } as never);
  const sent: string[] = [];
  vi.spyOn(service.http, 'send').mockImplementation(async (request) => {
    sent.push(request.path);
    if (request.path.endsWith('/launch')) {
      return { raw: tree(100, request.ctx.solution?.solutionMode === 'HPC' ? [...offered, adapter] : offered, 1) } as never;
    }
    if (request.path.endsWith('/autoDerive')) return { raw: { configurations: [await recalculate()] } } as never;
    return { raw: [{ ctoCode: 'NODE', features: [{ code: 'MEM1' }] }] } as never;
  });
  const handlers = new Map<string, Handler>();
  registerTools({ registerTool(name: string, _definition: unknown, callback: Handler) {
    handlers.set(name, callback);
    return { remove() {}, update() {} };
  } } as unknown as McpServer, service);
  const call = async (name: string, args: Obj) => {
    const reply = await handlers.get(name)!(args);
    expect(reply.isError, reply.content[0]!.text).not.toBe(true);
    return JSON.parse(reply.content[0]!.text) as Obj;
  };
  const launch = () => call('dcsc_launch', { mode: 'cto', productCode: 'NODE' });
  const count = (suffix: string) => sent.filter(path => path.endsWith(suffix)).length;
  return { service, handlers, call, launch, count };
}

describe('recalculation after launch', () => {
  it('answers the launch without a price, and recalculates it once, for the first call that needs the price', async () => {
    const finish: Array<(raw: RawConfiguration) => void> = [];
    const { call, launch, count } = setup(() => new Promise(resolve => { finish.push(resolve); }));
    const launched = await launch();
    expect(launched).not.toHaveProperty('totalPrice');
    expect((await launch())['workspace']).not.toBe(launched['workspace']);
    expect((await call('dcsc_session_list', { limit: 15, offset: 0 }))['sessions']).not.toContainEqual(expect.objectContaining({ totalPrice: 100 }));

    const session = launched['session'] as string;
    const reading = call('dcsc_configuration_get', { session, view: 'selections', filter: 'all', limit: 25, offset: 0 });
    const isWaiting = await Promise.race([reading.then(() => false), new Promise(resolve => setTimeout(resolve, 50, true))]);
    expect(isWaiting).toBe(true);
    for (const resolve of finish) resolve(tree(250, [memory], 2));
    expect(await reading).toMatchObject({ totalPrice: 250, options: { 'parts.parts': [{ code: 'MEM1', sel: 2 }] } });

    const changed = await call('dcsc_configure', { session, expectedRevision: launched['revision'], salesQuantity: 3 });
    expect(changed).toMatchObject({ totalPrice: 250, extendedPrice: 750, priceChange: 500 });
    expect(count('/autoDerive')).toBe(1);
  });

  it('lets the first change stand in for the recalculation of the launch', async () => {
    const { call, launch, count } = setup(async () => tree(250, [memory], 2));
    const { session } = await launch();
    await call('dcsc_configuration_get', { session, view: 'options', query: 'RDIMM', filter: 'all', limit: 25, offset: 0 });
    expect(count('/autoDerive')).toBe(0);

    const changed = await call('dcsc_configure', { session, changes: [{ section: 'parts.parts', code: 'MEM1', quantity: 2 }] });
    expect(changed).toMatchObject({ totalPrice: 250, applied: true });
    expect(changed).not.toHaveProperty('priceChange');
    expect(await call('dcsc_configuration_get', { session, view: 'summary' })).toMatchObject({ totalPrice: 250 });
    expect(count('/autoDerive')).toBe(1);
  });

  it.each([
    ['a quantity', { salesQuantity: 3 }, 1],
    ['a software part', { changes: [{ section: 'OS', code: 'OS1', quantity: 2 }] }, 2],
    ['a part to remove that DCSC has yet to add', { changes: [{ section: 'parts.parts', code: 'FAN1', quantity: 0 }] }, 2],
  ])('recalculates the launch before a first change of %s', async (_what, change, derives) => {
    const { call, launch, count } = setup(async () => tree(250, [memory, fan], 2));
    const { session } = await launch();
    expect(await call('dcsc_configure', { session, ...change })).toMatchObject({ totalPrice: 250, priceChange: expect.any(Number) });
    expect(count('/autoDerive')).toBe(derives);
  });

  it('applies hardware and software changes of one call in the two editing contexts of DCSC, as one step to undo', async () => {
    const { service, call, launch } = setup(async () => tree(250, [memory], 2));
    const { session } = await launch() as { session: string };
    await call('dcsc_configuration_get', { session, view: 'summary' });
    const { revision, intents } = service.sessions.get(session)!;
    vi.mocked(service.http.send).mockClear();
    await call('dcsc_configure', { session, changes: [{ section: 'OS', code: 'OS1', quantity: 2 }, { section: 'PARTS', code: 'MEM1', quantity: 3 }] });
    const derives = vi.mocked(service.http.send).mock.calls.map(([request]) => request).filter(({ path }) => path.endsWith('/autoDerive'));
    const deltas = derives.map(({ query, body }) => [query?.['isCustomizeOSSoftware'] === true,
      (body as unknown as { value: { configurations: Array<{ delta: { featureCode: string } }> } }).value.configurations[0]!.delta.featureCode]);
    expect(deltas).toEqual([[false, 'MEM1'], [true, 'OS1']]);
    expect(service.sessions.get(session)!.revision).toBe(revision + 1);
    await call('dcsc_undo', { session, action: 'undo', scope: 'configuration' });
    expect(service.sessions.get(session)!.intents).toEqual(intents);
  });

  it('names the section of a part when the section is wrong, and the way on when the configuration lacks the part', async () => {
    const { handlers, launch } = setup(async () => tree(250, [memory], 2));
    const { session } = await launch();
    const refusal = async (code: string) => (await handlers.get('dcsc_configure')!({ session, changes: [{ section: 'T1KB', code, quantity: 1 }] })).content[0]!.text;
    expect(await refusal('MEM1')).toContain('MEM1 is in parts.parts.');
    expect(await refusal('7S1S000JWW')).toContain('dcsc_basket_set');
  });

  it('refuses more lookups than a launch reply can hold before it opens anything', async () => {
    const { service, handlers } = setup(async () => tree(250, [memory], 2));
    const refused = await handlers.get('dcsc_launch')!({ mode: 'cto', productCode: Array(3).fill('NODE'), find: Array(6).fill('RDIMM') });
    expect(refused.isError).toBe(true);
    expect(service.sessions.listWorkspaces()).toHaveLength(0);
  });

  it('opens several products in one workspace, or none when one fails', async () => {
    const { service, call, handlers } = setup(async () => tree(250, [memory], 2));
    const several = await call('dcsc_launch', { mode: 'cto', productCode: ['NODE', 'NODE'] });
    const configurations = several['configurations'] as Obj[];
    expect(new Set(configurations.map(configuration => configuration['session'])).size).toBe(2);
    expect(service.sessions.getWorkspace(configurations[1]!['session'] as string)!.id).toBe(several['workspace']);
    for (const { session } of configurations) {
      expect(await call('dcsc_configuration_get', { session, view: 'summary' })).toMatchObject({ totalPrice: 250 });
    }
    const send = vi.mocked(service.http.send);
    const answer = send.getMockImplementation()!;
    send.mockImplementation(async request => { if (request.path.includes('BAD')) throw new Error('no such product'); return answer(request); });
    expect((await handlers.get('dcsc_launch')!({ mode: 'cto', productCode: ['NODE', 'BAD'] })).isError).toBe(true);
    expect(service.sessions.listWorkspaces()).toHaveLength(1);
  });

  it('keeps the launch usable, and does not try again, when DCSC cannot recalculate it', async () => {
    const { call, launch, count } = setup(() => Promise.reject(new Error('refused')));
    const { session } = await launch();
    expect(await call('dcsc_workspace_get', { session, view: 'summary' })).toMatchObject({ totalPrice: 100, primed: false });
    expect(await call('dcsc_configuration_get', { session, view: 'summary' })).toMatchObject({ totalPrice: 100, warning: expect.stringContaining('may be wrong') });
    expect(count('/autoDerive')).toBe(1);
  });
});

describe('part lookups', () => {
  const recalculated = async () => tree(100, [memory, fan], 1);

  it('answers several searches at once and names the solution mode that has a missing part', async () => {
    const { call, launch, count } = setup(recalculated);
    const { session } = await launch();
    const search = { session, view: 'options', filter: 'all', limit: 25, offset: 0, supply: true };
    const found = await call('dcsc_configuration_get', { ...search, query: ['RDIMM', 'B3220', 'nowhere'] });
    expect(found['results']).toMatchObject([
      { query: 'RDIMM', total: 1, options: { 'parts.parts': [{ code: 'MEM1' }] } },
      { query: 'B3220', total: 0, offeredIn: [{ solutionMode: 'HPC', code: 'BF3' }] },
      { query: 'nowhere', total: 0, offeredIn: [] },
    ]);
    await call('dcsc_configuration_get', { ...search, query: 'fan' });
    expect(count('/featureDetails')).toBe(1);

    expect((await call('dcsc_configuration_get', { ...search, section: ['parts.parts', 'parts.typo'] }))['hint']).toContain('no section parts.typo');

    await call('dcsc_launch', { mode: 'cto', productCode: 'NODE', solutionMode: 'HPC' });
    expect(count('/launch')).toBe(2);
  });
});

describe('part lookups with a launch', () => {
  it('finds the parts of every launched product in the launch reply', async () => {
    const { call, count } = setup(async () => tree(100, [memory, fan], 1));
    const parts = [{ query: 'RDIMM', options: { 'parts.parts': [{ code: 'MEM1' }] } }, { query: 'B3220', offeredIn: [{ solutionMode: 'HPC' }] }];
    const find = ['RDIMM', 'B3220'];
    expect(await call('dcsc_launch', { mode: 'cto', productCode: 'NODE', find })).toMatchObject({ results: parts });
    expect(await call('dcsc_launch', { mode: 'cto', productCode: ['NODE', 'NODE'], find })).toMatchObject({ configurations: [{ results: parts }, { results: parts }] });

    const launched = await call('dcsc_launch', { mode: 'cto', productCode: Array(8).fill('NODE'), find: find.map(part => `${part} `.repeat(30)) });
    expect(launched).toMatchObject({ workspace: expect.any(String), note: expect.stringContaining('dcsc_configuration_get') });
    expect(launched['configurations']).toHaveLength(8);
    expect(count('/autoDerive')).toBe(0);
  });

  it('keeps the parts of eight long lookups in one launch reply', async () => {
    const dimms = Array.from({ length: 60 }, (_, index) => ({ ...memory, code: `MEM${index}` }));
    const { call } = setup(async () => tree(100, dimms, 1), dimms);
    const find = Array.from({ length: 8 }, (_, index) => `64GB RDIMM ${'x'.repeat(40)}${index}`);
    const { results } = await call('dcsc_launch', { mode: 'cto', productCode: 'NODE', find });
    expect(results).toHaveLength(find.length);
  });

  it('does not claim that no mode has a part that AI Express mode hides', async () => {
    const { service, call, launch } = setup(async () => tree(100, [memory], 1));
    const { session } = await launch();
    service.sessions.get(session as string)!.reduced.showExpressMode = true;
    const found = await call('dcsc_configuration_get', { session, view: 'options', query: 'H200', filter: 'all', limit: 25, offset: 0 });
    expect(found['hint']).toContain('expressMode false');
    expect(found['hint']).not.toContain('no mode has it');

    service.sessions.get(session as string)!.reduced.showExpressMode = false;
    expect(await call('dcsc_configure', { session, expressMode: false })).toMatchObject({ expressMode: false });
  });
});

describe('metadata on disk', () => {
  it('survives a restart for a day, and ignores a damaged file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dcsc-metadata-'));
    try {
      const config = ConfigSchema.parse({ files: { persistSessions: true, sessionFile: join(root, 'sessions.json') } });
      const load = vi.fn(async () => ({ entries: ['NODE'] }));
      const read = () => new AsyncTtlCache<{ entries: string[] }>(CATALOG_TTL_MS, { name: 'catalog', files: new MetadataCache(config) }).get('US', load);
      vi.useFakeTimers({ toFake: ['Date'] });
      expect(await read()).toEqual(await read());
      expect(load).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + CATALOG_TTL_MS);
      await read();
      expect(load).toHaveBeenCalledTimes(2);

      const [file] = readdirSync(join(root, 'metadata'));
      writeFileSync(join(root, 'metadata', file!), '{"version":1');
      expect(await read()).toEqual({ entries: ['NODE'] });
      expect(load).toHaveBeenCalledTimes(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
