import type { ConfigMode } from '../config/constants.js';
import type { ConfigSession, WorkspaceSession } from '../model/session.js';
import type { StandaloneSoftwareState } from '../domain/standalone.js';
import { preloadFeatureSpecs } from './catalog.js';
import { launchAll, loadUnconfigured, modesContaining, settleConfigurations } from './launch.js';
import { launchReferenceSolution } from './importExport.js';
import { launchServices, launchSoftware } from './standalone.js';
import type { ImportResult } from './serviceHelpers.js';
import { logger } from '../http/trace.js';
import { errorMessage } from '../util/coerce.js';
import type { Runtime } from './runtime.js';

export const HARDWARE_LAUNCH_MODES = ['cto', 'lfo', 'lfo-as-cto', 'lfo-add-options'] as const satisfies readonly ConfigMode[];
export const LAUNCH_MODES = [...HARDWARE_LAUNCH_MODES, 'reference-solution', 'software', 'services', 'unconfigured'] as const;
/** Keeps the reply inside its size budget and the call inside the request budget. */
export const MAX_LAUNCHES = 8;
export type LaunchEntryMode = (typeof LAUNCH_MODES)[number];

export interface LaunchEntryInput {
  mode: LaunchEntryMode;
  /** Hardware modes accept several, opened in one workspace. */
  productCode?: string | string[] | undefined;
  sid?: string | undefined;
  session?: string | undefined;
  expectedRevision?: number | undefined;
  label?: string | undefined;
  solutionMode?: string | undefined;
  replace: boolean;
  refresh: boolean;
  productQuantity: number;
  productDescription?: string | undefined;
  subCategory: string;
}

export interface LaunchedProduct { productCode: string; session: ConfigSession; availableIn: string[]; outOfCatalog: boolean }

export type LaunchEntryOutcome =
  | { kind: 'hardware'; solutionMode: string; launched: LaunchedProduct[] }
  | { kind: 'unconfigured'; session: ConfigSession }
  | { kind: 'reference-solution'; result: ImportResult }
  | { kind: 'software'; workspace: WorkspaceSession; state: StandaloneSoftwareState }
  | { kind: 'services'; workspace: WorkspaceSession };

function isHardwareMode(mode: LaunchEntryMode): mode is ConfigMode {
  return (HARDWARE_LAUNCH_MODES as readonly string[]).includes(mode);
}

/** Opens whatever the website's Customize entry points open, from one set of inputs. */
export async function launchEntry(rt: Runtime, input: LaunchEntryInput): Promise<LaunchEntryOutcome> {
  if (input.mode === 'unconfigured') {
    if (!input.session) throw new Error('Pass the configuration session to load Unconfigured options for.');
    const workspace = rt.sessions.getWorkspace(input.session);
    if (!workspace) throw new Error(`Session ${input.session} not found.`);
    const session = await loadUnconfigured(rt, input.session, input.expectedRevision ?? workspace.revision, rt.newCtx());
    return { kind: 'unconfigured', session };
  }
  if (input.mode === 'reference-solution') {
    if (!input.sid) throw new Error('sid is required to customize a reference solution.');
    const result = await launchReferenceSolution(rt, input.sid, rt.newCtx(), input.solutionMode);
    return { kind: 'reference-solution', result };
  }
  if (input.mode === 'software') {
    const { workspace, state } = await launchSoftware(rt, {
      session: input.session, solutionMode: input.solutionMode, label: input.label,
      replace: input.replace, refresh: input.refresh, expectedRevision: input.expectedRevision,
    });
    return { kind: 'software', workspace, state };
  }
  if (input.mode === 'services') {
    if (Array.isArray(input.productCode)) throw new Error('Services take one productCode.');
    const workspace = await launchServices(rt, {
      productCode: input.productCode, productQuantity: input.productQuantity,
      productDescription: input.productDescription, subCategory: input.subCategory,
      session: input.session, solutionMode: input.solutionMode, label: input.label,
      replace: input.replace, refresh: input.refresh, expectedRevision: input.expectedRevision,
    });
    return { kind: 'services', workspace };
  }
  if (!isHardwareMode(input.mode)) throw new Error(`Unsupported launch mode ${input.mode}.`);
  const productCodes = [input.productCode || []].flat();
  if (productCodes.length === 0) throw new Error('productCode is required to launch a configuration.');
  if (productCodes.length > 1 && input.label !== undefined) throw new Error('label names one configuration; launch that product on its own.');
  const workspace = input.session ? rt.sessions.getWorkspace(input.session) : undefined;
  if (input.session && !workspace) throw new Error(`Workspace ${input.session} not found.`);
  const ctx = rt.newCtx(workspace ? { locale: workspace.locale, solution: workspace.solution } : {});
  const solution = await rt.resolveSolution(ctx, input.solutionMode ?? workspace?.solution.solutionMode);
  const availability = await modesContaining(rt, ctx, productCodes);
  const sessions = await launchAll(rt, productCodes, {
    mode: input.mode,
    solution,
    ctx,
    workspaceId: input.session,
    expectedRevision: input.expectedRevision,
    postponeRecalculation: true,
    ...(input.label !== undefined ? { label: input.label } : {}),
  });
  settleConfigurations(rt, sessions[0]!.id).catch((err: unknown) => logger().warn({ err: errorMessage(err) }, 'The next call on this session recalculates it'));
  for (const session of sessions) if (session.mode === 'cto') preloadFeatureSpecs(rt, session);
  return {
    kind: 'hardware',
    solutionMode: solution.solutionMode,
    launched: sessions.map((session, index) => {
      const productCode = productCodes[index]!;
      const availableIn = availability.get(productCode.toUpperCase()) ?? [];
      return { productCode, session, availableIn, outOfCatalog: availableIn.length > 0 && !availableIn.includes(solution.solutionMode) };
    }),
  };
}
