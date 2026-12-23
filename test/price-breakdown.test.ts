import { readFileSync } from 'node:fs';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { expect, it } from 'vitest';

import { ConfigSchema } from '../src/config/schema.js';
import { priceBreakdown } from '../src/domain/priceBreakdown.js';
import { reduceConfiguration } from '../src/domain/reduce.js';
import { DcscService } from '../src/mcp/service.js';
import { registerTools } from '../src/mcp/tools.js';
import type { RawConfiguration } from '../src/model/types.js';

const section = (name: string, code: string, unitPrice: number, quantity: number, type = 'hardware') => ({
  name, description: name, features: [{ code, description: code, unitPrice, max: 32 }], results: [{ code, quantity, type }] });

/** The way DCSC prices a server or array: totalPrice covers lines that no selected part shows. */
const raw = {
  id: 'US__array', code: 'ARRAY', type: 'storage', quantity: 1, unitPrice: 0.01, totalPrice: 16_321.51,
  tabs: [{ title: 'Parts', type: 'hardware', subTabs: [{ title: 'Parts', sections: [
    section('DRIVES', 'DRIVE', 500, 10),
    section('LICENSE', 'XCLARITY', 324.5, 1),
    section('RECOMMENDED', 'SUPPORT', 789, 1, 'service'),
    section('A_LA_CARTE', 'SUPPORT', 789, 1, 'service'),
    section('RESPONSE', 'QA08', 0, 1, 'service'),
  ] }] }],
  unSelectableCharacters: [section('SYSTEM_BOARD', 'BOARD', 1429.5, 1), section('FILLERS', 'FILLER', 4.5, 3)],
  hipoDerivedItems: [
    { targetCtoCode: 'SW1', targetCtoCodeDescription: 'Capacity licence', targetCtoPrice: 4000, targetCtoUnitPrice: 0, targetCtoQuantity: 1,
      features: [{ featureCode: 'CAPACITY', description: 'Capacity license per 0.1TB', quantity: 80, unitPrice: 50 }] },
    { targetCtoCode: 'SW2', targetCtoCodeDescription: 'XClarity One', targetCtoPrice: 324.5, targetCtoUnitPrice: 1, targetCtoQuantity: 1,
      features: [{ featureCode: 'XCLARITY', description: 'XClarity One', quantity: 1, unitPrice: 324.5 }] },
  ],
  hipoServiceCtoServices: [{ targetCto: '7Q01', description: 'SERVER PREMIER 24X7 4HR RESP', price: 4764 }],
} as unknown as RawConfiguration;

const breakdown = {
  hardware: 6443.01,
  software: [{ code: 'SW1', description: 'Capacity licence', price: 4000 }, { code: 'SW2', description: 'XClarity One', price: 325.5 }],
  services: [{ code: '7Q01', description: 'SERVER PREMIER 24X7 4HR RESP', price: 4764 }, { code: 'SUPPORT', description: 'SUPPORT', price: 789 }],
};

const sumOf = ({ hardware, software, services }: NonNullable<ReturnType<typeof priceBreakdown>>) =>
  Math.round([{ price: hardware }, ...software, ...services].reduce((sum, { price }) => sum + price!, 0) * 100) / 100;

it('accounts for the whole DCSC total: licences, support and parts that cannot be selected', () => {
  expect(priceBreakdown(raw)).toMatchObject(breakdown);
  for (const quantity of [1, 4]) expect(sumOf(priceBreakdown({ ...raw, quantity })!)).toBe(raw.totalPrice);
  expect(priceBreakdown({ ...raw, priceNotAvailable: true })).toBeUndefined();
});

it('prices a preconfigured model and the options added to it once each', () => {
  const lfo = JSON.parse(readFileSync('test/fixtures/parity/lfo-export-groups.json', 'utf8')) as { mode: 'lfo'; raw: RawConfiguration };
  const lines = priceBreakdown(lfo.raw, lfo.mode)!;
  expect(sumOf(lines)).toBe(lfo.raw.totalPrice);
  expect(lines.hardware).toBe(3934.5);
  expect(lines.services.map(({ description }) => description).join()).toContain('Premier');
});

it('says how much of the total its lines leave out', () => {
  const [licence, ...others] = raw['hipoDerivedItems'] as object[];
  const withActivation = { ...raw, totalPrice: 16_421.51, hipoDerivedItems: [{ ...licence, targetCtoPrice: 4100, features: [
    { featureCode: 'CAPACITY', description: 'Capacity license per 0.1TB', quantity: 80, unitPrice: 50 },
    { featureCode: 'ACTIVATION', description: 'Activation', subCategory: 'Single-use', quantity: 1, unitPrice: 100 }] }, ...others] };
  expect(priceBreakdown(raw)).not.toHaveProperty('notItemised');
  expect(priceBreakdown(withActivation as unknown as RawConfiguration)?.notItemised).toBeCloseTo(100, 1);
});

it('comes with the whole list of selections, not with a filtered one', async () => {
  const service = new DcscService(ConfigSchema.parse({ files: { persistSessions: false }, logLevel: 'silent' }));
  try {
    const { id } = service.sessions.create({ raw, configurationId: raw.id!, locale: service.locale, mode: 'cto', primed: true,
      solution: { solutionMode: 'General Purpose', masterSlices: ['GP'] }, reduced: reduceConfiguration(raw, raw.id!) });
    let read!: (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
    registerTools({ registerTool(name: string, _definition: unknown, callback: typeof read) {
      if (name === 'dcsc_configuration_get') read = callback;
      return { remove() {}, update() {} };
    } } as unknown as McpServer, service);
    const selections = async (args: object) => JSON.parse((await read({ session: id, view: 'selections', limit: 25, offset: 0, ...args })).content[0]!.text);
    expect(await selections({})).toMatchObject({ totalPrice: 16_321.51, priceBreakdown: breakdown });
    expect(await selections({ section: 'DRIVES' })).not.toHaveProperty('priceBreakdown');
  } finally { await service.close(); }
});
