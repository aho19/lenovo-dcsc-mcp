import type { WorkspaceSession } from '../model/session.js';
import { type Obj } from '../util/coerce.js';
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
export declare const RACK_CLONES_KEY = "rackQuantityClones";
/** The same bound as a configuration's sales quantity; the floor grid must also have room. */
export declare const MAX_RACK_QUANTITY = 99;
/** Clone ids as the website mints them: country prefix and a UUID, without the trailing digit of configuration ids. */
export declare function newRackCloneId(country: string): string;
export interface RackQuantityClone {
    id: string;
    sourceId: string;
    /** Clone id of each physical item (and chassis node) of the source rack, by source id. */
    items: Record<string, string>;
}
/** Clones whose source rack is still in the workspace, in creation order. */
export declare function readRackClones(workspace: Pick<WorkspaceSession, 'serverState' | 'rackArea'>): RackQuantityClone[];
/** How many of each placed rack the Summary and export carry: the rack plus its clones. */
export declare function rackQuantities(workspace: Pick<WorkspaceSession, 'serverState' | 'rackArea'>): Map<string, number>;
/** Every placed configuration id mapped to the quantity of the rack that holds it. */
export declare function rackQuantityMultipliers(workspace: Pick<WorkspaceSession, 'serverState' | 'rackArea'>): Map<string, number>;
/**
 * Sets the rack's quantity by adding or removing clones; the newest clones go first.
 * Returns the stored clone list for serverState.
 */
export declare function withRackQuantity(workspace: Pick<WorkspaceSession, 'serverState' | 'rackArea'>, rackId: string, quantity: number, newId: () => string): RackQuantityClone[];
/** Fills each clone's item map from the current contents of its source rack, dropping items that left it. */
export declare function refreshCloneItems(workspace: Pick<WorkspaceSession, 'serverState' | 'rackArea'>, clones: RackQuantityClone[], newId: () => string): RackQuantityClone[];
/** The website's cloneRackMapping for the workspace's rack clones. */
export declare function cloneRackMapping(workspace: Pick<WorkspaceSession, 'serverState' | 'rackArea'>): Obj;
/** A clone's floor-grid cell: the source rack's cell with the clone's identities. */
export declare function cloneFloorCell(source: Obj, clone: RackQuantityClone, rack: Obj): Obj;
/**
 * Rack clones in an import response: rack cells whose sourceId names another imported
 * rack, with item ids taken from the response's cloneRackMapping.
 */
export declare function importedRackClones(payload: Obj, rackIds: ReadonlySet<string>): RackQuantityClone[];
