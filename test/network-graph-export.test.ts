import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ConfigSchema, type SolutionContext } from '../src/config/schema.js';
import * as cabling from '../src/app/cabling.js';
import { setNetwork } from '../src/app/network.js';
import { buildExportData, reduceConfiguration } from '../src/domain/reduce.js';
import { mergeImportedState } from '../src/domain/importLayout.js';
import { DcscService } from '../src/mcp/service.js';
import { registerTools } from '../src/mcp/tools.js';

const capture = JSON.parse(readFileSync(new URL('./fixtures/parity/browser-auto-switch-cabling.json', import.meta.url), 'utf8'));
const services: DcscService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map(service => service.close())); });

const HPC = { solutionMode: 'HPC and AI - Systems', masterSlices: ['HPC'] };
const GENERAL_PURPOSE = { solutionMode: 'General Purpose', masterSlices: ['GP'] };

/** Loads the modes the way any launch does. */
async function loadModes(service: DcscService): Promise<void> {
  const send = vi.spyOn(service.http, 'send').mockResolvedValue({ raw: [
    { mode: 'General Purpose', systemFunctionList: { AutoConnection: false } },
    { mode: 'HPC and AI - Systems', systemFunctionList: { AutoConnection: true } }] } as never);
  await service.solutionModes(service.newCtx());
  send.mockReset();
}

function setup(solution: SolutionContext = HPC) {
  const service = new DcscService(ConfigSchema.parse({ files: { persistSessions: false }, logLevel: 'silent' }));
  services.push(service);
  const raw = { id: 'server-1', code: '7D73CTOHWW', type: 'server', quantity: 1, tabs: [] };
  const session = service.sessions.create({ locale: service.locale, solution: { ...solution }, mode: 'cto', raw,
    configurationId: raw.id, reduced: reduceConfiguration(raw, raw.id), primed: true });
  const workspace = service.sessions.getWorkspace(session.id)!;
  workspace.nonRackArea = [{ id: raw.id, code: raw.code, type: 'server' }];
  return { service, workspace, exportData: () => buildExportData({ workspace, solution, fileTypes: ['XML'], validationMode: 'guided' }) };
}

it('exports the complete accepted graph at both browser locations and aggregates cable parts', async () => {
  const { service, workspace, exportData } = setup();
  const graph = [{ ...capture.connection, futureField: { retained: true }, divider: 1 }];
  vi.spyOn(service.http, 'send').mockResolvedValue({ raw: {
    configurations: [], connections: graph, switchMap: capture.switchMap, errors: [],
  } } as never);
  await service.runAutoConnect(workspace.id, service.newCtx(), workspace.revision);
  const data = exportData();
  expect(data.autoConnectResults).toEqual(graph);
  expect(data.networkingInformation).toMatchObject({ autoConnectResults: graph,
    switchMap: capture.switchMap, cables: capture.export.cables });
  // An authoritative empty graph clears imported mirrors, including on export.
  await service.sessions.transact(workspace.id, {}, async draft => {
    draft.serverState.autoConnectResults = graph;
    draft.serverState.networkingInformation = { autoConnectResults: graph, switchMap: capture.switchMap };
  });
  vi.mocked(service.http.send).mockResolvedValue({ raw: { connections: [], errors: [] } } as never);
  await service.runAutoConnect(workspace.id, service.newCtx(), workspace.revision);
  expect(exportData().autoConnectResults).toEqual([]);
  expect(exportData().networkingInformation).toMatchObject({ autoConnectResults: [], cables: [] });
  await service.sessions.undoWorkspace(workspace.id);
  expect(exportData().autoConnectResults).toEqual(graph);
});

it('retains imported graph metadata locally but omits prior rows from regeneration', async () => {
  const { service, workspace, exportData } = setup();
  workspace.serverState = { networkingInformation: {
    autoConnectResults: [capture.connection], switchMap: capture.switchMap,
    cables: capture.export.cables, futureNetworkField: { preserved: true },
  } };
  expect(exportData().autoConnectResults).toEqual([capture.connection]);
  expect(exportData().networkingInformation).toMatchObject({ cables: capture.export.cables });
  const send = vi.spyOn(service.http, 'send').mockResolvedValue({ raw: { configurations: [], connections: [capture.connection], errors: [] } } as never);
  await service.runAutoConnect(workspace.id, service.newCtx(), workspace.revision);
  expect(send.mock.calls[0]![0].body).toMatchObject({ kind: 'json', value: {
    switchMap: capture.switchMap,
  } });
  expect((send.mock.calls[0]![0].body as { kind: 'json'; value: Record<string, unknown> }).value)
    .not.toHaveProperty('connections');
  expect(exportData().autoConnectResults).toEqual([capture.connection]);
  expect(exportData().networkingInformation).toMatchObject({ futureNetworkField: { preserved: true } });
});

it('counts cable parts rather than endpoint records and excludes Power from AI/HPC cable groups', () => {
  const { workspace, exportData } = setup();
  workspace.serverState.connections = [capture.connection, { ...capture.connection, destinationPortNumber: '3' },
    { ...capture.connection, network: 'Power', cablePart: 'POWER', cableType: 'power cord' }];
  expect(exportData().networkingInformation).toMatchObject({
    cables: [{ ...capture.export.cables[0], quantity: 2 }],
  });
  workspace.solution.solutionMode = 'General Purpose';
  expect(exportData().networkingInformation).toMatchObject({ cables: [
    { ...capture.export.cables[0], quantity: 2 }, { code: 'POWER', description: 'power cord', quantity: 1 },
  ] });
});

it('merges imported port graphs without dropping existing links or confusing two ports on one node', () => {
  const { workspace, exportData } = setup();
  const first = capture.connection;
  const second = { ...first, sourcePortNumber: '2', destinationPortNumber: '3' };
  workspace.serverState.connections = [first];
  mergeImportedState(workspace, { networkingInformation: { autoConnectResults: [first, second] } });
  expect(exportData().autoConnectResults).toEqual([first, second]);
  expect(workspace.cables).toHaveLength(2);
  expect(() => mergeImportedState(workspace, { networkingInformation: {
    autoConnectResults: [{ ...second, cablePart: 'CONFLICT' }],
  } })).toThrow('conflicts');
  expect(exportData().autoConnectResults).toEqual([first, second]);
});

it('reports local planning links excluded from a Lenovo workspace export without deleting them', async () => {
  const { service, workspace } = setup();
  mergeImportedState(workspace, { networkingInformation: { autoConnectResults: [capture.connection] } });
  const manual = { id: 'manual-planning', fromConfigId: 'server-1', toConfigId: 'server-1',
    fromPort: 'port-a', toPort: 'port-b', cableCode: 'UNVERIFIED' };
  workspace.cables.push(manual);
  vi.spyOn(service.http, 'send').mockResolvedValue({ stream: Readable.from(['fixture']) } as never);
  const result = await service.exportZip(workspace.id, { fileTypes: ['XML'], fileName: 'fixture', ctx: service.newCtx() });
  expect(result.manualPlanningLinksOmitted).toBe(1);
  expect(workspace.cables).toContainEqual(manual);
});
it('reports the observed website import risk without altering exported breakout rows', async () => {
  const { service, workspace, exportData } = setup();
  const graph = JSON.parse(readFileSync(new URL('./fixtures/parity/breakout-native.json', import.meta.url), 'utf8')).connections;
  workspace.serverState.connections = graph;
  vi.spyOn(service.http, 'send').mockResolvedValue({ stream: Readable.from(['fixture']) } as never);
  const result = await service.exportZip(workspace.id, { fileTypes: ['XML'], fileName: 'breakout', ctx: service.newCtx() });
  expect(result.breakoutBranchesAtRisk).toBe(4);
  expect(exportData().autoConnectResults).toEqual(graph);
});

it('exports current network definitions without requiring a mirrored import envelope', () => {
  const { workspace, exportData } = setup();
  const cluster = [{ name: 'Management', networkType: '1GbE_Copper' }];
  const storage = [{ name: 'SAN', controller: {}, mainSwitch: {} }];
  workspace.serverState = { clusterPreference: cluster, storageConnectionNetworks: storage };
  expect(exportData().networkingInformation).toMatchObject({ clusterPreference: cluster, storageNetworks: storage });
  workspace.serverState.networkingInformation = { clusterPreference: cluster, storageNetworks: storage, futureField: 1 };
  workspace.serverState.clusterPreference = [];
  workspace.serverState.storageConnectionNetworks = [];
  expect(exportData().networkingInformation).toMatchObject({ clusterPreference: [], storageNetworks: [], futureField: 1 });
  delete workspace.serverState.clusterPreference;
  delete workspace.serverState.storageConnectionNetworks;
  expect(exportData().networkingInformation).toMatchObject({ clusterPreference: cluster, storageNetworks: storage });
});

it('refuses Auto-Connect and network preferences before any request in a mode without network design, and names the way out', async () => {
  const { service, workspace } = setup(GENERAL_PURPOSE);
  await loadModes(service);
  const wayOut = /General Purpose mode has no Auto-Connect.*networkDesign.*dcsc_cabling_set/s;
  await expect(service.runAutoConnect(workspace.id, service.newCtx(), workspace.revision)).rejects.toThrow(wayOut);
  await expect(setNetwork(service, workspace.id, { kind: 'preferences', selections: [{ networkTypeId: 'network-type:Management' }] }, undefined))
    .rejects.toThrow(wayOut);
  expect(service.http.send).not.toHaveBeenCalled();
});

it('selects a topology without Auto-Connect in a mode without network design, unless asked', async () => {
  for (const [solution, isConnected] of [[GENERAL_PURPOSE, false], [HPC, true]] as const) {
    const { service, workspace } = setup(solution);
    await loadModes(service);
    const applyTopology = vi.spyOn(cabling, 'applyTopology').mockResolvedValue({ topology: 'IB_XDR', selectedTopologies: {} } as never);
    let set!: (args: object) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
    registerTools({ registerTool(name: string, definition: { inputSchema: z.ZodRawShape }, callback: typeof set) {
      if (name === 'dcsc_network_set') set = args => callback(z.object(definition.inputSchema).parse(args));
      return { remove() {}, update() {} };
    } } as unknown as McpServer, service);
    await set({ session: workspace.id, change: { kind: 'topology', topology: 'IB_XDR' } });
    expect(applyTopology.mock.lastCall![1]).toMatchObject({ autoConnect: isConnected });
    applyTopology.mockRestore();
  }
});

it('leaves current hand-made cables alone in a mode without network design', async () => {
  const { service, workspace } = setup(GENERAL_PURPOSE);
  await loadModes(service);
  workspace.serverState = { connections: [{ ...capture.connection, type: 'MANUAL' }] };
  await expect(service.runAutoConnect(workspace.id, service.newCtx(), workspace.revision)).rejects.toThrow('has no Auto-Connect');
  expect(service.http.send).not.toHaveBeenCalled();
});

it('counts the hand-made cables Auto-Connect drops, and still clears a stale graph in a mode without network design', async () => {
  for (const solution of [HPC, GENERAL_PURPOSE]) {
    const { service, workspace, exportData } = setup(solution);
    await loadModes(service);
    workspace.serverState = { connections: [{ ...capture.connection, type: 'MANUAL' }], connectionGraphInvalidation: { reason: 'changed' } };
    vi.spyOn(service.http, 'send').mockResolvedValue({ raw: { configurations: [], connections: [], errors: [] } } as never);
    const result = await service.runAutoConnect(workspace.id, service.newCtx(), workspace.revision);
    expect(result.removedManualCables).toBe(1);
    expect(exportData().autoConnectResults).toEqual([]);
  }
});
