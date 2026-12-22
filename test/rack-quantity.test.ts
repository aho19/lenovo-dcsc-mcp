import { expect, it } from 'vitest';
import { buildFloorState } from '../src/domain/floorWire.js';
import {
  cloneRackMapping, importedRackClones, RACK_CLONES_KEY, rackQuantities, rackQuantityMultipliers, readRackClones,
  refreshCloneItems, withRackQuantity,
} from '../src/domain/rackQuantity.js';
import type { WorkspaceSession } from '../src/model/session.js';

const workspace = (clones: unknown[] = []) => ({
  serverState: { [RACK_CLONES_KEY]: clones }, floorItems: [],
  rackArea: [
    { id: 'rack', type: 'rack', code: '7DJVCTO2WW', size: 42, height: 2011, width: 600, rackItems: [
      { id: 'server', type: 'server', code: '7D73CTO1WW', position: 1, size: 1 },
      { id: 'chassis', type: 'chassis', code: '7DD0CTOLWW', position: 3, size: 2,
        nodes: [{ id: 'node', type: 'node', code: '7DD1CTOLWW', occupiedBay: 1 }] },
    ] },
    { id: 'other', type: 'rack', code: '7D6DCTO1WW', size: 42, rackItems: [] },
  ],
}) as unknown as WorkspaceSession;

const ids = () => { let next = 0; return () => `US__clone-${++next}`; };

it('adds and removes clones of one rack, newest first, and counts every rack and its contents', () => {
  const ws = workspace();
  const newId = ids();
  ws.serverState[RACK_CLONES_KEY] = refreshCloneItems(ws, withRackQuantity(ws, 'rack', 4, newId), newId);
  expect(readRackClones(ws).map(clone => clone.id)).toEqual(['US__clone-1', 'US__clone-2', 'US__clone-3']);
  expect(readRackClones(ws)[0]!.items).toEqual({ server: 'US__clone-4', chassis: 'US__clone-5', node: 'US__clone-6' });
  expect(rackQuantities(ws)).toEqual(new Map([['rack', 4], ['other', 1]]));
  expect(rackQuantityMultipliers(ws)).toEqual(new Map([['rack', 4], ['server', 4], ['chassis', 4], ['node', 4]]));

  ws.serverState[RACK_CLONES_KEY] = withRackQuantity(ws, 'rack', 2, newId);
  expect(readRackClones(ws).map(clone => clone.id)).toEqual(['US__clone-1']);
  expect(() => withRackQuantity(ws, 'server', 2, newId)).toThrow(/not found/);
});

it('writes the website floor cells and cloneRackMapping for each clone', () => {
  const ws = workspace([{ id: 'US__copy', sourceId: 'rack', items: { server: 'US__copy-server', chassis: 'US__copy-chassis', node: 'US__copy-node' } }]);
  const { information, items } = buildFloorState(ws);
  const racks = (information.floorGrid as Array<Record<string, unknown>>).filter(cell => cell.type === 'rack');
  expect(racks.map(cell => [cell.id, cell.sourceId, cell.coordinate])).toEqual([
    ['rack', 'rack', 'A1'], ['other', 'other', 'A2'], ['US__copy', 'rack', 'A3'],
  ]);
  expect(racks[2]).toMatchObject({ adjusted: false, height: 2011, width: 600, size: 42, sliceCtoCode: '7DJVCTO2WW',
    items: [{ id: 'US__copy-server', code: '7D73CTO1WW', position: 1 }, { id: 'US__copy-chassis', nodes: [{ id: 'US__copy-node' }] }] });
  expect((racks[2]!.items as Array<Record<string, unknown>>)[0]).not.toHaveProperty('color');
  expect(items.filter(item => (item.rackItem as Record<string, unknown>).type === 'rack')).toHaveLength(3);
  expect(information.cloneRackMapping).toEqual(cloneRackMapping(ws));
  expect(cloneRackMapping(ws)).toEqual({
    'US__copy': { sourceId: 'rack', type: 'rack', rootRackId: 'US__copy' },
    'US__copy-server': { sourceId: 'server', type: 'server', rootRackId: 'US__copy' },
    'US__copy-chassis': { sourceId: 'chassis', type: 'chassis', rootRackId: 'US__copy' },
    'US__copy-node': { sourceId: 'node', type: 'node', rootRackId: 'US__copy' },
  });
});

it('fills the next rack rows when a row is full and drops clones of a removed rack', () => {
  const clones = Array.from({ length: 6 }, (_, index) => ({ id: `US__c${index}`, sourceId: 'rack', items: {} }));
  const { information } = buildFloorState(workspace(clones));
  const coordinates = (information.floorGrid as Array<Record<string, unknown>>).filter(cell => cell.type === 'rack').map(cell => cell.coordinate);
  expect(coordinates).toEqual(['A1', 'A2', 'A3', 'A4', 'A5', 'C1', 'C2', 'C3']);
  const removed = { ...workspace(clones), rackArea: workspace().rackArea.slice(1) } as unknown as WorkspaceSession;
  expect(readRackClones(removed)).toEqual([]);
  expect(cloneRackMapping(removed)).toEqual({});
});

it('restores clones from an import response, keeping the website ids', () => {
  const payload = {
    floorInformation: { floorGrid: [
      { type: 'rack', id: 'rack', sourceId: 'rack' },
      { type: 'rack', id: 'US__a', sourceId: 'rack' },
      { type: 'aisle', id: null },
    ] },
    workspace: { cloneRackMapping: {
      'US__a': { sourceId: 'rack', type: 'rack', rootRackId: 'US__a' },
      'US__a-server': { sourceId: 'server', type: 'server', rootRackId: 'US__a' },
    } },
  };
  expect(importedRackClones(payload, new Set(['rack']))).toEqual([{ id: 'US__a', sourceId: 'rack', items: { server: 'US__a-server' } }]);
});
