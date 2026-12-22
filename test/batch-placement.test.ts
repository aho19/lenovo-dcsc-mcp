import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfigSchema } from '../src/config/schema.js';
import { reduceConfiguration } from '../src/domain/reduce.js';
import { DcscService } from '../src/mcp/service.js';
import type { RawConfiguration } from '../src/model/types.js';

const services: DcscService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((service) => service.close())); });
const solution = { solutionMode: 'General Purpose', masterSlices: ['GP'] };

function rackRaw(): RawConfiguration {
  return { code: 'RACKCTO', sliceCtoCode: 'RACKCTO', quantity: 1, totalPrice: 100, tabs: [] };
}

function setup(nodes: number) {
  const service = new DcscService(ConfigSchema.parse({ files: { persistSessions: false }, logLevel: 'error' }));
  services.push(service);
  const rack = rackRaw();
  const session = service.sessions.create({ locale: service.locale, solution, mode: 'cto', raw: rack,
    configurationId: 'US__rack0', reduced: reduceConfiguration(rack, 'US__rack0'), primed: true });
  const workspace = service.sessions.getWorkspace(session.workspaceId)!;
  workspace.rackArea = [
    { id: 'US__rack0', code: 'RACKCTO', type: 'rack', size: 42, rackItems: [] },
  ];
  const nodeRaw = { ...rackRaw(), code: 'NODECTO', sliceCtoCode: 'NODECTO', type: 'server' } as RawConfiguration;
  const created = Array.from({ length: nodes }, (_, index) => service.sessions.create({ locale: service.locale, solution,
    mode: 'cto', raw: structuredClone(nodeRaw), configurationId: `US__node${index}`,
    reduced: reduceConfiguration(nodeRaw, `US__node${index}`), primed: true, workspaceId: workspace.id }));
  return { service, workspace, nodes: created, nodeRaw, ctx: service.newCtx({ solution }) };
}

function state(service: DcscService) {
  const result = structuredClone(service.sessions.listWorkspaces());
  for (const workspace of result) {
    workspace.lastAccessAt = 0;
    for (const session of workspace.configurations.values()) session.lastAccessAt = 0;
  }
  return result;
}

describe('batched rack placement', () => {
  it('places several items with one envelope lookup and one layout round', async () => {
    const { service, workspace, nodes, ctx } = setup(3);
    const paths: string[] = [];
    let nonRackCodes: unknown;
    vi.spyOn(service.http, 'send').mockImplementation(async (request) => {
      paths.push(request.path);
      if (request.path.endsWith('/non_rack')) {
        nonRackCodes = request.body?.kind === 'json' ? request.body.value : undefined;
        return { raw: [{ code: 'NODECTO', type: 'server', size: 1 }] } as never;
      }
      if (request.path.endsWith('/autoDerive')) return { raw: { configurations: [] } } as never;
      const value = request.body?.kind === 'json' ? request.body.value as Record<string, unknown> : {};
      return { raw: { rackArea: value.rackArea, nonRackArea: value.nonRackArea, connections: [] } } as never;
    });
    const before = workspace.revision;
    await service.placeManyInRack(workspace.id, { ctx, placements: nodes.map((node, index) =>
      ({ rackId: 'US__rack0', sessionId: node.id, position: 10 + index * 2 })) });
    expect(paths).toEqual(['/ctos/racks/customize/non_rack', '/ctos/racks/customize', '/ctos/autoDerive', '/ctos/racks/customize']);
    expect(JSON.stringify(nonRackCodes).match(/NODECTO/g)).toHaveLength(1);
    expect(workspace.rackSummaries[0]?.items.map(item => [item.id, item.position])).toEqual([
      ['US__node0', 10], ['US__node1', 12], ['US__node2', 14]]);
    expect(workspace.revision).toBe(before + 1);
  });

  it('moves neighbouring items into each other\'s space in one batch', async () => {
    const { service, workspace, nodes, ctx } = setup(2);
    vi.spyOn(service.http, 'send').mockImplementation(async (request) => {
      if (request.path.endsWith('/non_rack')) return { raw: [{ code: 'NODECTO', type: 'server', size: 1 }] } as never;
      if (request.path.endsWith('/autoDerive')) return { raw: { configurations: [] } } as never;
      const value = request.body?.kind === 'json' ? request.body.value as Record<string, unknown> : {};
      return { raw: { rackArea: value.rackArea, nonRackArea: value.nonRackArea, connections: [] } } as never;
    });
    const placeFrom = (first: number) => service.placeManyInRack(workspace.id, { ctx, placements: nodes.map((node, index) =>
      ({ rackId: 'US__rack0', sessionId: node.id, position: first + index })) });
    await placeFrom(10);
    await placeFrom(11);
    expect(service.sessions.getWorkspace(workspace.id)!.rackSummaries[0]?.items.map(item => [item.id, item.position])).toEqual([
      ['US__node0', 11], ['US__node1', 12]]);
  });

  it('commits nothing when DCSC rejects one item of the batch', async () => {
    const { service, workspace, nodes, ctx } = setup(2);
    const before = state(service);
    vi.spyOn(service.http, 'send').mockImplementation(async (request) => {
      if (request.path.endsWith('/non_rack')) return { raw: [{ code: 'NODECTO', type: 'server', size: 1 }] } as never;
      if (request.path.endsWith('/autoDerive')) return { raw: { configurations: [] } } as never;
      const value = request.body?.kind === 'json' ? request.body.value as Record<string, unknown> : {};
      const racks = value.rackArea as Array<Record<string, unknown>>;
      // DCSC pushes the second node out to the loose area.
      const kept = (racks[0]!.rackItems as Array<Record<string, unknown>>).filter(item => item.id !== 'US__node1');
      return { raw: { rackArea: [{ ...racks[0], rackItems: kept }], connections: [],
        nonRackArea: [{ id: 'US__node1', code: 'NODECTO', type: 'server', size: 1 }] } } as never;
    });
    await expect(service.placeManyInRack(workspace.id, { ctx, placements: nodes.map((node, index) =>
      ({ rackId: 'US__rack0', sessionId: node.id, position: 1 + index })) }))
      .rejects.toThrow(/placement of sess_\w+\. Workspace was not changed/);
    expect(state(service)).toEqual(before);
  });

  it('checks overlaps against earlier items of the same batch before calling DCSC', async () => {
    const { service, workspace, nodes, ctx } = setup(2);
    const before = state(service);
    const send = vi.spyOn(service.http, 'send').mockResolvedValue(
      { raw: [{ code: 'NODECTO', type: 'server', size: 2 }] } as never);
    await expect(service.placeManyInRack(workspace.id, { ctx, placements: [
      { rackId: 'US__rack0', sessionId: nodes[0]!.id, position: 5 },
      { rackId: 'US__rack0', sessionId: nodes[1]!.id, position: 6 },
    ] })).rejects.toThrow('overlaps an existing item');
    expect(send).toHaveBeenCalledTimes(1);
    expect(state(service)).toEqual(before);
  });

  it('rejects a batch that names the same item twice', async () => {
    const { service, workspace, nodes, ctx } = setup(1);
    const send = vi.spyOn(service.http, 'send');
    await expect(service.placeManyInRack(workspace.id, { ctx, placements: [
      { rackId: 'US__rack0', sessionId: nodes[0]!.id, position: 5 },
      { rackId: 'US__rack0', sessionId: nodes[0]!.id, position: 9 },
    ] })).rejects.toThrow('more than once');
    expect(send).not.toHaveBeenCalled();
  });
});
