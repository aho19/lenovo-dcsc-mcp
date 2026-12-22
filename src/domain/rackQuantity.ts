import { randomUUID } from 'node:crypto';

import type { WorkspaceSession } from '../model/session.js';
import { isObject, type Obj, objectItems, objectOrEmpty } from '../util/coerce.js';

/**
 * Rack quantity, as the website's Summary 'Quantity' input on a rack line sets it.
 *
 * Captured on dcsc.lenovo.com (2026-12-22): changing a rack's quantity from 1 to N
 * sends no quantity to DCSC. The SPA adds N-1 clone racks to the floor grid, each a
 * rack cell whose `sourceId` is the original rack, with fresh ids for the clone rack
 * and every item in it, and records them in `cloneRackMapping`
 * (`{ [cloneId]: { sourceId, type, rootRackId } }`). rackData, the configurations
 * and the Summary groups stay as they were; export_zip expands each clone cell into
 * another copy of the rack's product lines, and import returns the clone cells.
 */
export const RACK_CLONES_KEY = 'rackQuantityClones';
const CLONE_COLOR = '#97a5bb';
/** The same bound as a configuration's sales quantity; the floor grid must also have room. */
export const MAX_RACK_QUANTITY = 99;

/** Clone ids as the website mints them: country prefix and a UUID, without the trailing digit of configuration ids. */
export function newRackCloneId(country: string): string {
  return `${country}__${randomUUID()}`;
}

export interface RackQuantityClone {
  id: string;
  sourceId: string;
  /** Clone id of each physical item (and chassis node) of the source rack, by source id. */
  items: Record<string, string>;
}

/** Clones whose source rack is still in the workspace, in creation order. */
export function readRackClones(workspace: Pick<WorkspaceSession, 'serverState' | 'rackArea'>): RackQuantityClone[] {
  const racks = new Set(workspace.rackArea.map(rack => String(rack.id)));
  const stored = workspace.serverState[RACK_CLONES_KEY];
  if (!Array.isArray(stored)) return [];
  return stored.filter((value): value is RackQuantityClone => isObject(value) &&
    typeof value['id'] === 'string' && typeof value['sourceId'] === 'string' && racks.has(value['sourceId']) &&
    isObject(value['items']))
    .map(clone => ({ id: clone.id, sourceId: clone.sourceId, items: { ...clone.items } }));
}

/** How many of each placed rack the Summary and export carry: the rack plus its clones. */
export function rackQuantities(workspace: Pick<WorkspaceSession, 'serverState' | 'rackArea'>): Map<string, number> {
  const result = new Map(workspace.rackArea.map(rack => [String(rack.id), 1]));
  for (const clone of readRackClones(workspace)) result.set(clone.sourceId, (result.get(clone.sourceId) ?? 1) + 1);
  return result;
}

/** Physical ids in a rack (items and chassis nodes) with their hardware type. */
function rackContents(rack: Obj): Array<{ id: string; type: string; node: boolean }> {
  return objectItems(rack['rackItems']).flatMap(item => [
    { id: String(item['id']), type: String(item['type'] ?? 'server'), node: false },
    ...objectItems(item['nodes']).map(node => ({ id: String(node['id']), type: String(node['type'] ?? 'node'), node: true })),
  ]);
}

/** Every placed configuration id mapped to the quantity of the rack that holds it. */
export function rackQuantityMultipliers(workspace: Pick<WorkspaceSession, 'serverState' | 'rackArea'>): Map<string, number> {
  const quantities = rackQuantities(workspace);
  const result = new Map<string, number>();
  for (const rack of workspace.rackArea) {
    const quantity = quantities.get(String(rack.id)) ?? 1;
    if (quantity === 1) continue;
    result.set(String(rack.id), quantity);
    for (const item of rackContents(rack)) result.set(item.id, quantity);
  }
  return result;
}

/**
 * Sets the rack's quantity by adding or removing clones; the newest clones go first.
 * Returns the stored clone list for serverState.
 */
export function withRackQuantity(workspace: Pick<WorkspaceSession, 'serverState' | 'rackArea'>, rackId: string,
  quantity: number, newId: () => string): RackQuantityClone[] {
  if (!Number.isInteger(quantity) || quantity < 1) throw new Error('Rack quantity must be a positive integer.');
  if (!workspace.rackArea.some(rack => rack.id === rackId)) throw new Error(`Rack ${rackId} not found in this workspace.`);
  const clones = readRackClones(workspace);
  const own = clones.filter(clone => clone.sourceId === rackId);
  if (own.length + 1 > quantity) {
    const removed = new Set(own.slice(quantity - 1).map(clone => clone.id));
    return clones.filter(clone => !removed.has(clone.id));
  }
  const added = Array.from({ length: quantity - 1 - own.length }, () => ({ id: newId(), sourceId: rackId, items: {} }));
  return [...clones, ...added];
}

/** The clone's id for a source item, created when the source rack gained the item after the clone. */
function cloneItemId(clone: RackQuantityClone, sourceItemId: string): string {
  return clone.items[sourceItemId] ?? `${clone.id.replace(/0$/, '')}-${sourceItemId.replace(/^[A-Z]{2}__/, '')}`;
}

/** Fills each clone's item map from the current contents of its source rack, dropping items that left it. */
export function refreshCloneItems(workspace: Pick<WorkspaceSession, 'serverState' | 'rackArea'>,
  clones: RackQuantityClone[], newId: () => string): RackQuantityClone[] {
  const racks = new Map(workspace.rackArea.map(rack => [String(rack.id), rack]));
  return clones.map(clone => {
    const contents = rackContents(racks.get(clone.sourceId) ?? {});
    return { ...clone, items: Object.fromEntries(contents.map(item => [item.id, clone.items[item.id] ?? newId()])) };
  });
}

/** The website's cloneRackMapping for the workspace's rack clones. */
export function cloneRackMapping(workspace: Pick<WorkspaceSession, 'serverState' | 'rackArea'>): Obj {
  const racks = new Map(workspace.rackArea.map(rack => [String(rack.id), rack]));
  const mapping: Obj = {};
  for (const clone of readRackClones(workspace)) {
    mapping[clone.id] = { sourceId: clone.sourceId, type: 'rack', rootRackId: clone.id };
    for (const item of rackContents(racks.get(clone.sourceId)!)) {
      mapping[cloneItemId(clone, item.id)] = { sourceId: item.id, type: item.type, rootRackId: clone.id };
    }
  }
  return mapping;
}

/** A clone's floor-grid cell: the source rack's cell with the clone's identities. */
export function cloneFloorCell(source: Obj, clone: RackQuantityClone, rack: Obj): Obj {
  // The website's clone items carry no colour of their own.
  const items = objectItems(source['items']).map(({ color: _color, ...item }) => ({
    ...structuredClone(item), id: cloneItemId(clone, String(item['id'])),
    nodes: objectItems(item['nodes']).map(node => ({ ...structuredClone(node), id: cloneItemId(clone, String(node['id'])) })),
  }));
  const { key: _key, aisle: _aisle, ...cell } = structuredClone(source);
  return {
    ...cell, id: clone.id, sourceId: clone.sourceId, adjusted: false, color: CLONE_COLOR,
    ...(rack['height'] !== undefined ? { height: rack['height'] } : {}),
    ...(rack['width'] !== undefined ? { width: rack['width'] } : {}),
    items,
  };
}

/**
 * Rack clones in an import response: rack cells whose sourceId names another imported
 * rack, with item ids taken from the response's cloneRackMapping.
 */
export function importedRackClones(payload: Obj, rackIds: ReadonlySet<string>): RackQuantityClone[] {
  const grid = objectItems(objectOrEmpty(payload['floorInformation'])['floorGrid']);
  const mapping = {
    ...objectOrEmpty(objectOrEmpty(payload['floorInformation'])['cloneRackMapping']),
    ...objectOrEmpty(objectOrEmpty(payload['workspace'])['cloneRackMapping']),
  };
  const clones: RackQuantityClone[] = [];
  for (const cell of grid) {
    const id = String(cell['id'] ?? '');
    const sourceId = String(cell['sourceId'] ?? '');
    if (cell['type'] !== 'rack' || !id || id === sourceId || !rackIds.has(sourceId) || rackIds.has(id)) continue;
    const items: Record<string, string> = {};
    for (const [cloneId, value] of Object.entries(mapping)) {
      const entry = objectOrEmpty(value);
      if (entry['rootRackId'] === id && entry['type'] !== 'rack' && typeof entry['sourceId'] === 'string') items[entry['sourceId']] = cloneId;
    }
    clones.push({ id, sourceId, items });
  }
  return clones;
}
