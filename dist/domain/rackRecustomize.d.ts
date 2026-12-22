import type { RawConfiguration } from '../model/types.js';
import type { WorkspaceSession } from '../model/session.js';
/**
 * Builds the derive body the SPA sends when the user chooses Rack > Customize.
 *
 * This is distinct from a summary/workspace derive: every configuration is
 * context for rack rules, while `customizingIds` contains only the rack being
 * opened. DCSC returns a newly hydrated full configuration for that rack.
 */
export declare function buildRackRecustomizeBody(workspace: WorkspaceSession, rackConfigurationId: string): Record<string, unknown>;
/**
 * Validates the partial autoDerive response before its rack is atomically
 * published. When the rack holds cloned servers, DCSC also returns the clone
 * source; only the customized rack is taken, so other members stay intact.
 */
export declare function parseRackRecustomizeResult(raw: unknown, rackConfigurationId: string): RawConfiguration;
