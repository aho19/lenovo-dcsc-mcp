import { afterEach, expect, it, vi } from 'vitest';

import { ConfigSchema } from '../src/config/schema.js';
import { reduceConfiguration } from '../src/domain/reduce.js';
import type { SendInput } from '../src/http/request.js';
import { DcscService } from '../src/mcp/service.js';
import type { ConfigIntent } from '../src/model/session.js';
import type { RawConfiguration } from '../src/model/types.js';

const services: DcscService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map(service => service.close())); });

type Selections = Record<string, Record<string, number>>;
const LAUNCHED: Selections = { PROCESSOR: { CPU_A: 1 }, MEMORY: { LAUNCH_DIMM: 1 }, HSK: { HEATSINK: 1 }, POWERSUPPLY: { PSU_800W: 2 } };
const OFFERED = { PROCESSOR: ['CPU_A', 'CPU_B'], MEMORY: ['LAUNCH_DIMM', 'BIG_DIMM'], HSK: ['HEATSINK'], POWERSUPPLY: ['PSU_800W', 'PSU_1300W'] };

function server(selections: Selections): RawConfiguration {
  return { id: 'US__server', code: 'SERVER', sliceCtoCode: 'SERVER', type: 'server', quantity: 1, totalPrice: 100,
    tabs: [{ title: 'Parts', type: 'hardware', subTabs: [{ title: 'Parts', sections: Object.entries(OFFERED).map(([name, codes]) => ({
      name, multipleSelectable: true, features: codes.map(code => ({ code, max: 32, description: code })),
      results: Object.entries(selections[name] ?? {}).map(([code, quantity]) => ({ code, quantity })),
    })) }] }] };
}

function setup(solve: () => unknown, options: { autoCorrect?: boolean; intents?: ConfigIntent[] } = {}) {
  const service = new DcscService(ConfigSchema.parse({ files: { persistSessions: false }, logLevel: 'silent' }));
  services.push(service);
  const raw = server(LAUNCHED);
  const session = service.sessions.create({ raw, configurationId: raw.id!, locale: service.locale, mode: 'cto', primed: true,
    solution: { solutionMode: 'General Purpose', masterSlices: ['GP'] }, reduced: reduceConfiguration(raw, raw.id!), ...options });
  const solverRequests: Array<{ requiredSections: string[]; currentSelections: Array<{ name: string; results: unknown[] }> }> = [];
  let derived: Selections = {};
  vi.spyOn(service.http, 'send').mockImplementation(async ({ path, body }: SendInput) => {
    if (path === '/cto/hardware/autoFix/config') return { raw: [{ characterName: 'PROCESSOR' }] } as never;
    const value = (body as unknown as { value: never }).value;
    if (path === '/cto/hardware/autoFix') { solverRequests.push(value); return { raw: solve() } as never; }
    const { sections } = (value as { configurations: Array<{ sections: Array<{ name: string; results: Array<{ code: string; quantity: number }> }> }> }).configurations[0]!;
    derived = Object.fromEntries(sections.map(({ name, results }) => [name, Object.fromEntries(results.map(({ code, quantity }) => [code, quantity]))]));
    return { raw: { configurations: [server(derived)] } } as never;
  });
  const change = () => service.configure(session, [{ section: 'MEMORY', code: 'BIG_DIMM', quantity: 16 }], service.newCtx());
  const remove = () => service.configure(session, [{ section: 'HSK', code: 'HEATSINK', quantity: 0 }], service.newCtx());
  return { session, change, remove, solverRequests, derived: () => derived };
}

const solved = (selections: Selections) => ({ autoFixResult: 'FIX_SUCCESS', sections: Object.entries(selections).map(([name, results]) => ({
  name, type: 'hardware', results: Object.entries(results).map(([code, quantity]) => ({ code, quantity })) })) });

it('applies the corrections of the DCSC solver around the requested parts, and keeps the power supplies redundant', async () => {
  const { session, change, solverRequests, derived } = setup(() => solved({ PROCESSOR: { CPU_A: 2 }, MEMORY: { BIG_DIMM: 16 },
    HSK: { HEATSINK: 2 }, POWERSUPPLY: { PSU_1300W: 1 } }));
  await change();
  expect(solverRequests).toHaveLength(1);
  expect(solverRequests[0]!.requiredSections).toEqual(['PROCESSOR', 'MEMORY']);
  expect(solverRequests[0]!.currentSelections).toContainEqual({ name: 'MEMORY', results: [{ featureCode: 'BIG_DIMM', quantity: 16 }] });
  expect(derived()).toEqual({ PROCESSOR: { CPU_A: 2 }, MEMORY: { BIG_DIMM: 16 }, HSK: { HEATSINK: 2 }, POWERSUPPLY: { PSU_1300W: 2 } });
  expect(session.index.selected.get('HEATSINK')).toBe(2);
});

it('applies the change as requested when the solver finds no valid combination', async () => {
  const { change, derived } = setup(() => ({ autoFixResult: 'FIX_FAIL', sections: null }));
  await change();
  expect(derived()).toEqual({ ...LAUNCHED, MEMORY: { BIG_DIMM: 16 } });
});

it('changes nothing when the solver cannot be reached, and says how to go on without it', async () => {
  const { session, change, derived } = setup(() => { throw new Error('unavailable'); });
  await expect(change()).rejects.toThrow(/nothing was changed.*autoCorrect false/);
  expect(derived()).toEqual({});
  expect(session.index.selected.get('LAUNCH_DIMM')).toBe(1);
});

it('names the sections the user edited or emptied to the solver, on later changes too', async () => {
  const { change, remove, solverRequests } = setup(() => ({ autoFixResult: 'CURRENT_VALID', sections: null }));
  await remove();
  await change();
  expect(solverRequests.map(request => request.requiredSections)).toEqual([['PROCESSOR', 'HSK'], ['PROCESSOR', 'HSK', 'MEMORY']]);
});

it('lets the solver replace imported parts, but does not take imported memory for the DIMM of a launch', async () => {
  const intents: ConfigIntent[] = [{ at: 1, imported: true, changes: [{ section: 'MEMORY', code: 'LAUNCH_DIMM', quantity: 1 }] }];
  const { change, remove, solverRequests } = setup(() => ({ autoFixResult: 'CURRENT_VALID', sections: null }), { intents });
  await remove();
  expect(solverRequests[0]!.requiredSections).toEqual(['PROCESSOR', 'HSK']);
  await change();
  expect(solverRequests[1]!.currentSelections.find(({ name }) => name === 'MEMORY')!.results).toHaveLength(2);
});

it('sends the change untouched when Auto-Correct is off', async () => {
  const { change, solverRequests, derived } = setup(() => solved({}), { autoCorrect: false });
  await change();
  expect(solverRequests).toHaveLength(0);
  expect(derived()).toEqual({ ...LAUNCHED, MEMORY: { LAUNCH_DIMM: 1, BIG_DIMM: 16 } });
});
