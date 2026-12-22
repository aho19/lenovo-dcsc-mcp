import type { RawConfiguration } from '../model/types.js';
import type { WorkspaceSession } from '../model/session.js';
import { usesCtoWire } from './modeFamily.js';
import { buildAutoDeriveRequest } from './reduce.js';
import { isObject } from '../util/coerce.js';

/**
 * Builds the derive body the SPA sends when the user chooses Rack > Customize.
 *
 * This is distinct from a summary/workspace derive: every configuration is
 * context for rack rules, while `customizingIds` contains only the rack being
 * opened. DCSC returns a newly hydrated full configuration for that rack.
 */
export function buildRackRecustomizeBody(
  workspace: WorkspaceSession,
  rackConfigurationId: string,
): Record<string, unknown> {
  const session = [...workspace.configurations.values()]
    .find((candidate) => candidate.configurationId === rackConfigurationId);
  if (!session) throw new Error(`Rack ${rackConfigurationId} has no configuration session.`);
  if (!workspace.rackArea.some((rack) => String(rack['id']) === rackConfigurationId)) {
    throw new Error(`Configuration ${rackConfigurationId} is not an active physical rack.`);
  }
  if (!usesCtoWire(session.mode) || [...workspace.configurations.values()].some((candidate) => !usesCtoWire(candidate.mode))) {
    throw new Error('The captured rack recustomization contract currently supports CTO-only workspaces.');
  }
  const autoCorrect = [...workspace.configurations.values()].every((candidate) => candidate.autoCorrect);
  const body = buildAutoDeriveRequest(workspace, {
    validationMode: workspace.validationMode,
    autoCorrect,
  });
  body['customizingIds'] = [rackConfigurationId];
  return body;
}

/**
 * Validates the partial autoDerive response before its rack is atomically
 * published. When the rack holds cloned servers, DCSC also returns the clone
 * source; only the customized rack is taken, so other members stay intact.
 */
export function parseRackRecustomizeResult(
  raw: unknown,
  rackConfigurationId: string,
): RawConfiguration {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('DCSC rack recustomization returned a non-object response. No local state was changed.');
  }
  const response = raw as Record<string, unknown>;
  const matches = (Array.isArray(response['configurations']) ? response['configurations'] : [])
    .filter((candidate): candidate is RawConfiguration => isObject(candidate) && candidate['id'] === rackConfigurationId);
  if (matches.length !== 1) {
    throw new Error(`DCSC rack recustomization returned rack ${rackConfigurationId} ${matches.length} times instead of once. No local state was changed.`);
  }
  const configuration = matches[0]!;
  if (!Array.isArray(configuration.tabs)) {
    throw new Error('DCSC rack recustomization returned an incomplete configuration without tabs. No local state was changed.');
  }
  return structuredClone(configuration);
}
