import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfigSchema } from '../src/config/schema.js';
import { reduceConfiguration } from '../src/domain/reduce.js';
import { DcscService } from '../src/mcp/service.js';
import { registerTools } from '../src/mcp/tools.js';
import type { RawConfiguration, RawSection } from '../src/model/types.js';

type Obj = Record<string, unknown>;
type Handler = (args: Obj) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
const services: DcscService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map(service => service.close())); });

function setup(sections: RawSection[]) {
  const service = new DcscService(ConfigSchema.parse({ files: { persistSessions: false }, logLevel: 'silent' }));
  services.push(service);
  const raw = { id: 'node', code: 'NODE', sliceCtoCode: 'NODE', type: 'server', quantity: 1, totalPrice: 100,
    tabs: [{ title: 'Storage', subTabs: [{ title: 'Drives', sections }] }] } as RawConfiguration;
  const session = service.sessions.create({ locale: service.locale,
    solution: { solutionMode: 'General Purpose', masterSlices: ['GP'] }, mode: 'cto', raw,
    configurationId: raw.id!, reduced: reduceConfiguration(raw, raw.id!), primed: true });
  const handlers = new Map<string, Handler>();
  registerTools({ registerTool(name: string, _definition: unknown, callback: Handler) {
    handlers.set(name, callback);
    return { remove() {}, update() {} };
  } } as unknown as McpServer, service);
  const call = async (name: string, args: Obj) => {
    const reply = await handlers.get(name)!({ session: session.id, ...args });
    expect(reply.isError, reply.content[0]!.text).not.toBe(true);
    return JSON.parse(reply.content[0]!.text) as Obj;
  };
  const options = (args: Obj) => call('dcsc_configuration_get', { view: 'options', filter: 'all', limit: 25, offset: 0, ...args });
  return { service, call, options };
}

const nvme = { code: 'NV76', description: 'Drive 7.68TB NVMe', unitPrice: 10, max: 8 };
const sas = { code: 'SA76', description: 'Drive 7.68TB SAS', unitPrice: 5, max: 8 };
const drives = (name: string, extra: Partial<RawSection> = {}): RawSection =>
  ({ name, description: name, features: [nvme, sas], results: [], ...extra });

describe('option search', () => {
  it('lists a part once with every section that offers it, and drops partial matches when a full match exists', async () => {
    const { options } = setup([drives('NONRAID'), drives('ARRAY_1'), drives('ARRAY_2')]);
    const found = await options({ query: '7.68TB NVMe' });
    expect(found).toMatchObject({ page: { total: 1 }, options: [
      { code: 'NV76', sectionId: 'storage.nonraid', otherSections: ['storage.array-1', 'storage.array-2'] }] });
    expect(found['hint']).toBeUndefined();
  });

  it('keeps a selected row separate and still addresses each section by name', async () => {
    const { options } = setup([drives('NONRAID'), drives('ARRAY_1', { results: [{ code: 'NV76', quantity: 2 }] })]);
    expect(await options({ query: 'NV76' })).toMatchObject({ page: { total: 2 }, options: [
      { sectionId: 'storage.nonraid' }, { sectionId: 'storage.array-1', sel: 2 }] });
    expect(await options({ query: 'NV76', section: 'ARRAY_1' })).toMatchObject({
      section: 'storage.array-1', page: { total: 1 }, options: [{ sel: 2 }] });
  });

  it.each([['B3220', 0], ['B3220 NVMe', 1]])('points to other solution modes when "%s" is not fully matched', async (query, total) => {
    const found = await setup([drives('NONRAID')]).options({ query });
    expect(found).toMatchObject({ page: { total } });
    expect(found['hint']).toContain('General Purpose mode');
  });

  it('gives no mode hint when only the caller\'s own filter excludes the part', async () => {
    const found = await setup([drives('NONRAID')]).options({ query: 'NVMe', filter: 'selected' });
    expect(found).toMatchObject({ page: { total: 0 } });
    expect(found['hint']).toBeUndefined();
  });
});

describe('dcsc_configure rule errors', () => {
  it('reports the errors left after a change, in readable form', async () => {
    const { call } = setup([drives('NONRAID', { errors: [
      { message: 'If 1x ##Card(REMOVETAG:GR_X)## is selected, ##Fan[C3RQ]## is not valid. ' }] })]);
    expect(await call('dcsc_configure', { salesQuantity: 2 })).toMatchObject({ ruleErrorCount: 1,
      ruleErrors: [{ section: 'NONRAID', message: 'If 1x Card is selected, Fan[C3RQ] is not valid.' }],
      next: { arguments: { view: 'errors' } } });
  });

  it('never fails an applied change because the errors are too long to report', async () => {
    const errors = Array.from({ length: 60 }, (_, i) => ({ message: `${i} ${'é'.repeat(2000)}` }));
    const { call } = setup([drives('N'.repeat(1500), { errors })]);
    const { ruleErrorCount, ruleErrors } = await call('dcsc_configure', { salesQuantity: 2 });
    expect(ruleErrorCount).toBe(60);
    expect((ruleErrors as unknown[]).length).toBeLessThan(5);
  });
});

describe('feature details', () => {
  it('pages an oversized upstream lookup instead of failing, covering every code once', async () => {
    const codes = Array.from({ length: 10 }, (_, i) => `PART${i}`);
    const { service, call } = setup([drives('NONRAID', { features: codes.map(code => ({ code, description: 'x'.repeat(700) })) })]);
    vi.spyOn(service.http, 'send').mockImplementation(async (request) => {
      const [{ resultFeatures }] = (request.body as { value: [{ resultFeatures: Array<{ code: string }> }] }).value;
      return { raw: [{ ctoCode: 'NODE', features: resultFeatures.map(({ code }) => ({ code, description: 'x'.repeat(700) })) }] } as never;
    });
    const seen: string[] = [];
    let args: Obj | undefined = { view: 'features', codes, upstream: true };
    while (args) {
      const page = await call('dcsc_configuration_get', args);
      const listed = (page['upstream'] as Array<{ code: string }>).map(spec => spec.code);
      expect((page['features'] as Array<{ code: string }>).map(feature => feature.code)).toEqual(listed);
      seen.push(...listed);
      args = (page['next'] as { arguments: Obj } | undefined)?.arguments;
    }
    expect(seen).toEqual(codes);
  });
});
