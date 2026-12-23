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

function setup(sections: RawSection[], extra: Obj = {}) {
  const service = new DcscService(ConfigSchema.parse({ files: { persistSessions: false }, logLevel: 'silent' }));
  services.push(service);
  const raw = { id: 'node', code: 'NODE', sliceCtoCode: 'NODE', type: 'server', quantity: 1, totalPrice: 100,
    tabs: [{ title: 'Storage', subTabs: [{ title: 'Drives', sections }] }], ...extra } as RawConfiguration;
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
    expect(found).toMatchObject({ total: 1, options: {
      'storage.nonraid': [{ code: 'NV76', alsoIn: 2 }] } });
    expect(found['hint']).toBeUndefined();
  });

  it('keeps a selected row separate and still addresses each section by name', async () => {
    const { options } = setup([drives('NONRAID'), drives('ARRAY_1', { results: [{ code: 'NV76', quantity: 2 }] })]);
    expect(await options({ query: 'NV76' })).toMatchObject({ total: 2, options: {
      'storage.nonraid': [{ code: 'NV76' }], 'storage.array-1': [{ code: 'NV76', sel: 2 }] } });
    expect(await options({ query: 'NV76', section: 'ARRAY_1' })).toMatchObject({
      total: 1, options: { 'storage.array-1': [{ sel: 2 }] } });
  });

  it.each([['B3220', 0], ['B3220 NVMe', 1]])('points to other solution modes when "%s" is not fully matched', async (query, total) => {
    const { service, options } = setup([drives('NONRAID')]);
    vi.spyOn(service.http, 'send').mockRejectedValue(new Error('offline'));
    const found = await options({ query });
    expect(found).toMatchObject({ total });
    expect(found['hint']).toContain('General Purpose mode');
  });

  it('gives no mode hint when only the caller\'s own filter excludes the part', async () => {
    const found = await setup([drives('NONRAID')]).options({ query: 'NVMe', filter: 'selected' });
    expect(found).toMatchObject({ total: 0 });
    expect(found['hint']).toBeUndefined();
  });
});

it('reports the parts DCSC removes when only a control changes', async () => {
  const { service, call } = setup([drives('NONRAID', { results: [{ code: 'NV76', quantity: 2 }] })]);
  vi.spyOn(service.http, 'send').mockResolvedValue({ raw: { configurations: [{ id: 'node', code: 'NODE', sliceCtoCode: 'NODE', type: 'server',
    totalPrice: 80, tabs: [{ title: 'Storage', subTabs: [{ title: 'Drives', sections: [drives('NONRAID')] }] }] }] } } as never);
  const changed = await call('dcsc_configure', { validationMode: 'expert' });
  expect(changed).toMatchObject({ priceChange: -20, autoChanges: { removed: [{ code: 'NV76', qty: 2 }] } });
  expect(changed).not.toHaveProperty('applied');
});

describe('dcsc_configure rule errors', () => {
  it('reports the errors left after a change, in readable form', async () => {
    const { call } = setup([drives('NONRAID', { errors: [
      { message: 'If 1x ##Card(REMOVETAG:GR_X)## is selected, ##Fan[C3RQ]## is not valid. ' }] })]);
    expect(await call('dcsc_configure', { salesQuantity: 2 })).toMatchObject({ ruleErrorCount: 1,
      ruleErrors: [{ section: 'NONRAID', message: 'If 1x Card is selected, Fan[C3RQ] is not valid.' }],
      next: { arguments: { view: 'errors' } } });
  });

  it('counts errors in the sections DCSC hides, which manufacturing validation enforces', async () => {
    const hidden = { message: 'If 1x ##All PCIe Cards(REMOVETAG:GR_X8)## is selected, a Front PCI Riser is required: <br/>',
      hoverMap: { 'All PCIe Cards(REMOVETAG:GR_X8)': [{ featureCode: 'BE4U' }] } };
    const { call } = setup([drives('NONRAID')], { unSelectableCharacters: [
      { name: 'SUPERCAP', description: 'Supercap', errors: [hidden, { ...hidden, message: hidden.message.replace('GR_X8', 'GR_X8_2') }] }] });
    expect(await call('dcsc_configure', { salesQuantity: 2 })).toMatchObject({ ruleErrorCount: 1, ruleErrors: [{
      section: 'Supercap (hidden section)', message: 'If 1x All PCIe Cards is selected, a Front PCI Riser is required:',
      parts: { 'All PCIe Cards': ['BE4U'] } }] });
  });

  it('names the options of a rule that names none, or the selected one it refuses', async () => {
    const errors = [{ message: 'Controller requires selection of an array.', featureCode: ['NV76', 'GONE'] }];
    const open = setup([drives('NONRAID', { errors })]);
    expect(await open.call('dcsc_configure', { salesQuantity: 2 })).toMatchObject({ ruleErrors: [{ parts: { NONRAID: ['NV76'] } }] });
    const chosen = setup([drives('NONRAID', { errors, results: [{ code: 'NV76', quantity: 1 }] })]);
    const { ruleErrors } = await chosen.call('dcsc_configure', { salesQuantity: 2 });
    expect(ruleErrors).toEqual([expect.objectContaining({ hint: expect.stringMatching(/^This rule involves NV76, which is selected/) })]);
  });

  it('adds no hint when the message already names its part', async () => {
    const { call } = setup([drives('NONRAID', { results: [{ code: 'NV76', quantity: 1 }], errors: [
      { message: 'If ##Drive[NV76]## is selected, a controller is required.', featureCode: ['NV76'], hoverMap: { 'Drive[NV76]': [{ featureCode: 'NV76' }] } }] })]);
    const { ruleErrors } = await call('dcsc_configure', { salesQuantity: 2 });
    expect(ruleErrors).toEqual([{ section: 'NONRAID', message: 'If Drive[NV76] is selected, a controller is required.' }]);
  });

  it.each([
    ['115V', 'does not have enough available power', true], ['230V', 'does not have enough available power', false],
    ['115V', 'The CPU is missed or not supplied.', false],
  ])('at %s, "%s" suggests a voltage: %s', async (displayValue, message, isHinted) => {
    const { call } = setup([drives('NONRAID', { errors: [{ message, errorType: 'POWER_VALIDATION' }] })], {
      voltage: { displayValue, type: 'AC' }, optionalVoltages: [{ displayValue: '115V', type: 'AC' }, { displayValue: '230V', type: 'AC' }] });
    const { ruleErrors } = await call('dcsc_configure', { salesQuantity: 2 });
    expect(JSON.stringify(ruleErrors).includes('set 230V@AC with dcsc_power_set')).toBe(isHinted);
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
  it('looks up the supply of every listed option in one request and reports a part DCSC omits as unknown', async () => {
    const { service, options } = setup([drives('NONRAID')]);
    const send = vi.spyOn(service.http, 'send').mockResolvedValue({ raw: [{ ctoCode: 'NODE',
      features: [{ code: 'NV76', shippingStatus: ['10', '10', '30', '30', '30', '30'] }] }] } as never);
    const found = await options({ query: '7.68TB', supply: true });
    expect(send).toHaveBeenCalledTimes(1);
    const supply = Object.fromEntries((found['options'] as Record<string, Array<{ code: string; supply: string }>>)['storage.nonraid']!
      .map(row => [row.code, row.supply]));
    expect(supply).toEqual({ NV76: 'at-risk (available week 1-2, at-risk week 3-13)', SA76: 'unknown' });
  });

  it('pages an oversized upstream lookup instead of failing, covering every code once', async () => {
    const codes = Array.from({ length: 10 }, (_, i) => `PART${i}`);
    const { service, call } = setup([drives('NONRAID', { features: codes.map(code => ({ code, description: 'x'.repeat(700) })) })]);
    vi.spyOn(service.http, 'send').mockImplementation(async (request) => {
      const [{ resultFeatures }] = (request.body as { value: [{ resultFeatures: Array<{ code: string }> }] }).value;
      return { raw: [{ ctoCode: 'NODE', features: resultFeatures.map(({ code }) => ({ code, description: 'x'.repeat(700) })) }] } as never;
    });
    const seen: string[] = [];
    let args: Obj | undefined = { view: 'features', codes, supply: true };
    while (args) {
      const page = await call('dcsc_configuration_get', args);
      const listed = page['features'] as Array<{ code: string; supply?: string }>;
      expect(listed.every(feature => feature.supply !== undefined)).toBe(true);
      seen.push(...listed.map(feature => feature.code));
      args = (page['next'] as { arguments: Obj } | undefined)?.arguments;
    }
    expect(seen).toEqual(codes);
  });
});
