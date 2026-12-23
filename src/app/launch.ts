import {
  resolveLinkedCloneGroup,
  projectLinkedCloneResponse,
  projectHpcLinkedResponses,
  type LinkedCloneGroup,
} from '../domain/linkedCloneEdit.js';
import { hydrateUnconfiguredCatalog, preserveUnconfiguredSelections, stageUnconfiguredSelection } from '../domain/unconfigured.js';
import { splitStoragePhysicalDerive } from '../domain/storagePhysicalDerive.js';
import { hardwareModeFamily, hardwareEndpointFamily, usesCtoWire } from '../domain/modeFamily.js';
import { SERVER_TYPES, type ConfigMode } from '../config/constants.js';
import type { SolutionContext } from '../config/schema.js';
import { applySoftwareDerivePatch, isSoftwareDerivePatch } from '../domain/softwareDerive.js';
import { mergeLfoSoftwareTab } from '../domain/lfoWire.js';
import {
  buildAutoDeriveRequest,
  buildGroups,
  newConfigurationId,
  reduceConfiguration,
  type ReducedConfiguration,
} from '../domain/reduce.js';
import { withDerivedPlacements, type RackObject } from '../domain/rack.js';
import {
  readStorageConnectionNetworks,
  managedStorageComponentIds,
  configurationCloneDependency,
  storagePhysicalTemplateIds,
} from '../domain/storagePreferences.js';
import { fetchUncorrectedSections, solveRules, withoutLaunchMemory } from '../domain/autoCorrect.js';
import { invalidateConnectionGraph } from '../domain/cabling.js';
import { physicalIds, removeWorkspaceReferences } from '../domain/workspaceReferences.js';
import { buildRackRecustomizeBody, parseRackRecustomizeResult } from '../domain/rackRecustomize.js';
import { configIdTargetCodes } from '../domain/configIdFeatures.js';
import { projectAutoDerivedSelections } from '../domain/autoDerivedSelections.js';
import { buildLfoHardwareDeriveRequest } from '../domain/lfoWire.js';
import { resolveSection } from '../model/index.js';
import { type RequestCtx } from '../http/request.js';
import { DcscThrottledError } from '../http/errors.js';
import { logger } from '../http/trace.js';
import type { RawConfiguration } from '../model/types.js';
import { type CreateSessionInput } from '../session/SessionStore.js';
import type { ConfigIntent, ConfigSession, WorkspaceSession } from '../model/session.js';
import {
  addHistoryFactory,
  catalogCodeSet,
  configurationControlsHistoryFactory,
  prepareConfigurationChanges,
  removeHistoryFactory,
  summariseRackArea,
  updateHistoryFactory,
  assertWorkspaceRevision,
  requireConfiguration,
  linkedGroup,
  rebuildDerived,
} from './serviceHelpers.js';
import { errorMessage } from '../util/coerce.js';
import { autoDerivePath, launchPath, launchQuery } from '../domain/endpoints.js';
import type { Runtime } from './runtime.js';
import { acceptDerivedWorkspaceConfigurations, acceptWorkspaceConfigurations, prepareConfigIdsDraft, refreshRackMetadata, refreshStorageLayoutDraft } from './workspaceRefresh.js';

interface LaunchOptions {
  expectedRevision?: number | undefined;
  productCode: string;
  mode: ConfigMode;
  solution: SolutionContext;
  ctx: RequestCtx;
  label?: string | undefined;
  workspaceId?: string | undefined;
  /** Leave DCSC's recalculation to the next layout sync or settleConfigurations. Until it has run, price and selections may still change. */
  postponeRecalculation?: boolean | undefined;
}

/**
 * Which solution modes' catalogs contain each of these product codes.
 *
 * DCSC resolves a product against the catalog of whichever mode it is asked
 * about, and launch does not enforce membership — so a model can launch and
 * price cleanly under a mode it is not in, then be rejected outright on
 * import. SR685a V3 (7DHCCTO1WW) is General Purpose only and behaves exactly
 * that way. Knowing where a model actually lives makes that visible up front
 * instead of three steps later.
 *
 * Costs at most one request per mode per day thanks to the catalog cache.
 */
export async function modesContaining(rt: Runtime, ctx: RequestCtx, codes: string[]): Promise<Map<string, string[]>> {
  const wanted = new Set(codes.map((c) => c.toUpperCase()));
  const out = new Map<string, string[]>();
  for (const code of wanted) out.set(code, []);
  if (wanted.size === 0) return out;

  const modes = await rt.solutionModes(ctx);
  const catalogs = await Promise.all(modes.map(async info =>
    ({ mode: info.mode, codeSet: catalogCodeSet(await rt.catalog(ctx, await rt.resolveSolution(ctx, info.mode))) })));
  for (const { mode, codeSet } of catalogs) {
    for (const code of wanted) {
      if (codeSet.has(code)) out.get(code)!.push(mode);
    }
  }
  return out;
}

function launchTreeKey(ctx: RequestCtx, solution: SolutionContext, productCode: string): string {
  return JSON.stringify([ctx.locale, solution.solutionMode, productCode]);
}

/** What DCSC offers for a product in a solution mode, without opening a session. */
export function launchTree(rt: Runtime, productCode: string, solution: SolutionContext, ctx: RequestCtx): Promise<RawConfiguration> {
  return rt.launchTrees.get(launchTreeKey(ctx, solution, productCode), async () => (await rt.http.send({
    endpoint: 'cto_launch', method: 'POST', path: launchPath('cto', productCode), query: launchQuery(solution.solutionMode),
    body: { kind: 'json', value: {} }, responseKind: 'json', timeoutClass: 'interactive', ctx: { ...ctx, solution },
  })).raw as RawConfiguration);
}

/** Launches a configuration and opens a session within a workspace. */
export async function launch(rt: Runtime, opts: LaunchOptions): Promise<ConfigSession> {
  return (await launchAll(rt, [opts.productCode], opts))[0]!;
}

/** Launches several products into one workspace, all or none. */
export async function launchAll(rt: Runtime, productCodes: string[], opts: Omit<LaunchOptions, 'productCode'>): Promise<ConfigSession[]> {
  const workspace = opts.workspaceId ? rt.sessions.getWorkspace(opts.workspaceId) : undefined;
  if (opts.workspaceId && !workspace) throw new Error(`Workspace ${opts.workspaceId} not found`);
  if (opts.expectedRevision !== undefined && !workspace) throw new Error('expectedRevision requires an existing workspace.');
  if (workspace) assertWorkspaceRevision(workspace, opts.expectedRevision);
  const prepared = await Promise.all(productCodes.map(productCode =>
    prepareLaunch(rt, { ...opts, productCode, ...(workspace ? { workspaceId: workspace.id } : {}) })));
  const result = await rt.sessions.createManyAtomic(prepared, {
    remoteApplied: true,
    actionHistory: addHistoryFactory(...prepared.map(input => input.configurationId)),
    ...(workspace ? { workspaceHandle: workspace.id, expectedRevision: opts.expectedRevision } : {}),
  });
  return result.sessions;
}

export async function prepareLaunch(rt: Runtime, opts: LaunchOptions): Promise<CreateSessionInput> {
  const { productCode, mode, solution, ctx } = opts;
  const path = launchPath(mode, productCode);

  const known = mode === 'cto' ? rt.launchTrees.peek(launchTreeKey(ctx, solution, productCode)) : undefined;
  const send = async (scope?: 'SW' | 'HW'): Promise<{ raw: unknown }> => known ? { raw: structuredClone(await known) } : rt.http.send({
    endpoint: `${mode}_launch`,
    method: 'POST',
    path,
    query: launchQuery(solution.solutionMode, scope),
    body: { kind: 'json', value: {} },
    responseKind: 'json',
    timeoutClass: 'interactive',
    ctx: { ...ctx, solution },
  });
  // The website requests the HW scope, which carries the configurable tree, then the SW scope.
  const { hardware, software } = await (async () => {
    if (mode !== 'lfo') return { hardware: await send(), software: undefined };
    const hardwareResponse = await send('HW');
    return { hardware: hardwareResponse, software: (await send('SW')).raw as RawConfiguration };
  })().catch((err: unknown) => {
    // Verified 2026-08-08: /lfos/{code}/add_options_launch is 404 across
    // models ("No static resource"). The route is gone from this release;
    // lfo-as-cto is the mode that actually yields a configurable tree.
    if (mode === 'lfo-add-options') {
      throw new Error(
        `DCSC has no add-options route for ${productCode} (HTTP 404). This mode appears retired ` +
          'in the current release. Relaunch with mode "lfo-as-cto" to get a configurable tree ' +
          'for a preconfigured model.',
      );
    }
    throw err;
  });

  const withSoftwareTab = (configuration: RawConfiguration): RawConfiguration =>
    software ? mergeLfoSoftwareTab(configuration, software) : configuration;
  let raw = withSoftwareTab(hardware.raw as RawConfiguration);
  if (typeof raw !== 'object' || raw === null || !Array.isArray(raw.tabs)) {
    throw new Error(
      `DCSC returned no configuration tree for ${productCode}. The product code may not be configurable in this solution mode.`,
    );
  }

  const configurationId = newConfigurationId(ctx.locale.country);
  // A preconfigured model comes back with no sections at all, and posting a section-less body is a guaranteed
  // HTTP 400 that also feeds the breaker's failure window.
  const isConfigurable = (raw.tabs ?? []).some(tab => (tab?.subTabs ?? []).some(subTab => (subTab?.sections?.length ?? 0) > 0));
  const canPostpone = opts.postponeRecalculation === true && mode === 'cto';
  let primed = false;
  const reduce = () => reduceConfiguration(raw, configurationId, hardwareModeFamily(mode), solution.solutionMode);
  // DCSC names an unnamed rack by itself in a layout, so give it the name the recalculation would return.
  if (isConfigurable && canPostpone) raw = { ...raw, name: reduce().name, awaitsRecalculation: true };
  else if (isConfigurable) {
    const derived = await recalculateLaunch(rt, { raw, configurationId, mode, solution, ctx });
    if (derived) {
      raw = {
        ...withSoftwareTab(software ? { ...derived, needLaunchSwTab: raw['needLaunchSwTab'], swTabIsAfter: raw['swTabIsAfter'] } : derived),
        hipoDerivedItems: derived.hipoDerivedItems ?? raw.hipoDerivedItems,
        hipoServiceCtoServices: derived.hipoServiceCtoServices ?? raw.hipoServiceCtoServices,
      };
      primed = true;
    }
  }

  return {
    primed,
    configurable: isConfigurable,
    locale: ctx.locale,
    solution,
    mode,
    raw,
    configurationId,
    reduced: reduce(),
    workspaceId: opts.workspaceId,
    ...(opts.label !== undefined ? { label: opts.label } : {}),
  };
}

interface AutoDerivedRecords { autoDerivedResults?: unknown[] }

/** DCSC's recalculation of a fresh launch; undefined when it fails, which leaves the launch usable as it is. */
async function recalculateLaunch(rt: Runtime, launched: {
  raw: RawConfiguration; configurationId: string; mode: ConfigMode; solution: SolutionContext; ctx: RequestCtx;
  autoDerived?: AutoDerivedRecords;
}): Promise<RawConfiguration | undefined> {
  const { raw, configurationId, mode, solution, ctx, autoDerived } = launched;
  try {
    const reduced = reduceConfiguration(raw, configurationId, hardwareModeFamily(mode), solution.solutionMode);
    return await autoDerive(rt, reduced, { ctx, solution, mode, validationMode: 'guided', ...(autoDerived ? { autoDerived } : {}) });
  } catch (err) {
    logger().warn({ productCode: raw.sliceCtoCode, mode, err: errorMessage(err) },
      'Recalculating the launched configuration failed; it stays as launched until a change succeeds');
    return undefined;
  }
}

/** Finishes the recalculations postponed at launch for the workspace of a handle. The revision does not change. */
export async function settleConfigurations(rt: Runtime, handle: string): Promise<void> {
  const waiting = [...rt.sessions.getWorkspace(handle)?.configurations.values() ?? []].filter(session => session.raw.awaitsRecalculation);
  await Promise.all(waiting.map(session => {
    const running = rt.recalculations.get(session.id) ?? settle(rt, session).finally(() => rt.recalculations.delete(session.id));
    rt.recalculations.set(session.id, running);
    return running;
  }));
}

/** Asks DCSC outside the transaction, because an open transaction blocks launches in every other workspace. */
async function settle(rt: Runtime, session: ConfigSession): Promise<void> {
  const { awaitsRecalculation: _done, ...launched } = session.raw;
  const { id, configurationId, mode, solution, locale } = session;
  const added: AutoDerivedRecords = {};
  const derived = await recalculateLaunch(rt, { raw: launched, configurationId, mode, solution, ctx: rt.newCtx({ locale, solution }), autoDerived: added });
  // A request cut off by shutdown is not DCSC's answer; the next start asks again.
  if (!derived && rt.isClosing) return;
  await rt.sessions.transact(id, { history: 'settle' }, (workspace, draft) => {
    if (!draft?.raw.awaitsRecalculation) return;
    draft.raw = derived ? { ...derived, quantity: launched.quantity ?? 1,
      hipoDerivedItems: derived.hipoDerivedItems ?? launched.hipoDerivedItems,
      hipoServiceCtoServices: derived.hipoServiceCtoServices ?? launched.hipoServiceCtoServices } : launched;
    draft.primed = derived !== undefined;
    // DCSC puts back a part the user removes unless the request says it was already added once.
    if (added.autoDerivedResults) {
      workspace.serverState.autoDerivedResults = [...workspace.serverState.autoDerivedResults as unknown[] ?? [], ...added.autoDerivedResults];
    }
    rebuildDerived(draft, workspace);
  });
}

export async function autoDerive(rt: Runtime, reduced: ReducedConfiguration,
  opts: {
    ctx: RequestCtx;
    solution: SolutionContext;
    mode: ConfigMode;
    validationMode: 'guided' | 'expert';
    autoCorrect?: boolean;
    softwareEdit?: boolean;
    switchedFullModeToExpress?: boolean;
    sourceRaw?: RawConfiguration;
    workspace?: WorkspaceSession;
    /** Receives the records of the parts DCSC added; the state of the workspace by default. */
    autoDerived?: AutoDerivedRecords;
  },): Promise<RawConfiguration | undefined> {
  const family = hardwareEndpointFamily(opts.mode);
  const isLfo = family === 'lfos';
  const lfoHardware = isLfo && !opts.softwareEdit;
  const storageComponent = !!opts.workspace && managedStorageComponentIds(opts.workspace.serverState).has(reduced.id);
  const rackContext = !isLfo && opts.workspace && opts.sourceRaw?.type === 'rack' &&
    opts.workspace.rackArea.some(rack => rack.id === reduced.id) ? opts.workspace : undefined;
  let rackBody: Record<string, unknown> | undefined;
  if (rackContext) {
    rackBody = buildRackRecustomizeBody(rackContext, reduced.id);
    rackBody.configurations = (rackBody.configurations as ReducedConfiguration[])
      .map(config => config.id === reduced.id ? reduced : config);
  } else if (!lfoHardware && opts.workspace && (storageComponent || configIdTargetCodes(opts.sourceRaw).length > 0 ||
    Array.isArray(opts.workspace.serverState.autoDerivedResults) && opts.workspace.serverState.autoDerivedResults.length > 0)) {
    rackBody = buildAutoDeriveRequest(opts.workspace, { validationMode: opts.validationMode,
      ...(opts.autoCorrect !== undefined ? { autoCorrect: opts.autoCorrect } : {}) });
    rackBody.customizingIds = storageComponent
      ? [...storagePhysicalTemplateIds(opts.workspace)].filter(([id, template]) => template === reduced.id && id !== template)
          .map(([id]) => id).concat(reduced.id)
      : [reduced.id];
    rackBody.configurations = (rackBody.configurations as ReducedConfiguration[])
      .map(config => config.id === reduced.id ? reduced : config);
  }
  const res = await rt.http.send({
    endpoint: isLfo ? 'lfo_autoDerive' : 'cto_autoDerive',
    method: 'POST',
    path: autoDerivePath(family),
    query: { ...(opts.switchedFullModeToExpress ? { isFullModeToExpress: true } : {}),
      configurationId: reduced.id, ...(storageComponent ? {} : { entranceFlag: 'customize' }),
      ...(lfoHardware ? { isLfo: true, scope: 'HW' }
        : opts.softwareEdit ? { isCustomizeOSSoftware: true, isCustomizeNewSoftwareEngine: true }
        : { guideMode: opts.validationMode === 'guided' }) },
    body: {
      kind: 'json',
      value: rackBody ?? (lfoHardware ? buildLfoHardwareDeriveRequest(reduced, opts.workspace)
        : buildAutoDeriveRequest(reduced, { validationMode: opts.validationMode,
        ...(opts.autoCorrect !== undefined ? { autoCorrect: opts.autoCorrect } : {}) })),
    },
    responseKind: 'json',
    timeoutClass: 'heavy',
    ctx: { ...opts.ctx, locale: opts.workspace?.locale ?? opts.ctx.locale, solution: opts.solution },
  });
  const metadata = res.raw as Record<string, unknown>;
  const autoDerived = opts.autoDerived ?? opts.workspace?.serverState;
  // A preconfigured model is sent without the records, so its reply lacks those of the other configurations.
  if (autoDerived && !lfoHardware && Array.isArray(metadata.autoDerivedResults)) {
    autoDerived.autoDerivedResults = structuredClone(metadata.autoDerivedResults);
  }
  if (storageComponent && opts.workspace && Array.isArray(metadata.configurations)) {
    const aliases = new Map([...storagePhysicalTemplateIds(opts.workspace)].filter(([id, template]) => id !== template));
    const split = splitStoragePhysicalDerive([...opts.workspace.configurations.values()].map(session => session.raw), metadata, aliases);
    const updated = split.configurations.find(configuration => configuration.id === reduced.id);
    if (!updated) throw new Error('DCSC did not return the edited storage template. Workspace was not committed.');
    acceptDerivedWorkspaceConfigurations(opts.workspace, metadata);
    return projectAutoDerivedSelections(withDerivedPlacements(updated, metadata), metadata.autoDerivedResults).configuration;
  }
  if (rackContext) return projectAutoDerivedSelections(
    withDerivedPlacements(parseRackRecustomizeResult(res.raw, reduced.id), metadata),
    metadata.autoDerivedResults).configuration;
  const body = res.raw as { configurations?: RawConfiguration[] };
  if (body.configurations?.length) {
    const configuration = body.configurations.find(configuration => configuration.id === reduced.id) ??
      (body.configurations.length === 1 ? body.configurations[0] : undefined);
    return configuration ? projectAutoDerivedSelections(withDerivedPlacements(configuration, metadata), metadata.autoDerivedResults).configuration : undefined;
  }
  if (opts.softwareEdit && opts.sourceRaw && isSoftwareDerivePatch(res.raw)) {
    return applySoftwareDerivePatch(opts.sourceRaw, res.raw);
  }
  return undefined;
}

/**
 * Applies selection changes and commits the reconciled result.
 */
export async function configure(rt: Runtime, session: ConfigSession,
  changes: Array<{ section: string; code: string; quantity: number }>,
  ctx: RequestCtx,
  expectedRevision?: number,): Promise<ConfigSession> {
  return rt.sessions.transact(session.id, {
    expectedRevision,
    remoteApplied: true,
    actionHistory: updateHistoryFactory(session.configurationId),
  }, async (workspace, draft) => {
    if (!draft) throw new Error('A configuration handle is required.');
    const isSoftware = ({ section }: { section: string }) => tabTypeOf(draft, section) === 'software';
    const isMixed = changes.some(isSoftware) && !changes.every(isSoftware);
    if (!isMixed || linkedGroup(workspace, draft.configurationId).linked) {
      return configureDraft(rt, draft, changes, ctx, workspace, { solvesRules: true });
    }
    // DCSC derives software in an editing context of its own.
    await configureDraft(rt, draft, changes.filter(change => !isSoftware(change)), ctx, workspace, { solvesRules: true });
    await configureDraft(rt, draft, changes.filter(isSoftware), ctx, workspace, { solvesRules: true });
    // One edit to the user, so undo takes one step back.
    draft.intents.splice(-2, 2, { at: Date.now(), changes });
    return draft;
  });
}

export async function loadUnconfigured(rt: Runtime, handle: string, expectedWorkspaceRevision: number, ctx: RequestCtx) {
  const resolved = requireConfiguration(rt.sessions, handle, 'Choose one configuration handle before loading Unconfigured options.');
  await rt.sessions.transact(handle, { expectedRevision: resolved.session.revision, remoteApplied: false }, async (workspace, session) => {
    assertWorkspaceRevision(workspace, expectedWorkspaceRevision);
    if (!session) throw new Error('A configuration handle is required.');
    const code = session.raw.sliceCtoCode ?? session.raw.ctoCode ?? session.raw.code;
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]+$/.test(code)) throw new Error('Configuration has no native product code.');
    const response = await rt.http.send({ endpoint: 'unconfigured_catalog', method: 'POST', path: `/unconfigured/${code}`,
      responseKind: 'json', timeoutClass: 'heavy', ctx: { ...ctx, locale: workspace.locale, solution: workspace.solution } });
    const group = linkedGroup(workspace, session.configurationId);
    for (const member of workspace.configurations.values()) {
      if (!group.memberIds.includes(member.configurationId)) continue;
      const memberCode = member.raw.sliceCtoCode ?? member.raw.ctoCode ?? member.raw.code;
      if (memberCode !== code) throw new Error('Linked configurations have inconsistent product identities; catalog refresh was not committed.');
      member.raw = hydrateUnconfiguredCatalog(member.raw, response.raw as RawConfiguration);
      rebuildDerived(member, workspace);
    }
    refreshRackMetadata(workspace, true);
  });
  return rt.sessions.get(handle)!;
}

export async function setUnconfigured(rt: Runtime, handle: string, changes: Array<{ section: string; code: string; quantity: number }>, expectedWorkspaceRevision: number) {
  const resolved = requireConfiguration(rt.sessions, handle, 'Choose one configuration handle before editing Unconfigured selections.');
  if (changes.length === 0) throw new Error('Provide at least one Unconfigured selection change.');
  await rt.sessions.transact(resolved.workspace.id, { expectedRevision: expectedWorkspaceRevision, remoteApplied: false }, async workspace => {
    const session = workspace.configurations.get(resolved.session.id);
    if (!session) throw new Error('Configuration is no longer present.');
    const edits = changes.map(change => {
      const section = resolveSection(session.index, change.section);
      if (!section) throw new Error('Load Unconfigured options and use an exact section ID from dcsc_configuration_get.');
      return { ...change, sectionName: section.name };
    });
    const group = linkedGroup(workspace, session.configurationId);
    for (const member of workspace.configurations.values()) {
      if (!group.memberIds.includes(member.configurationId)) continue;
      for (const edit of edits) member.raw = stageUnconfiguredSelection(member.raw, edit);
      rebuildDerived(member, workspace);
      member.intents.push({ at: Date.now(), changes });
    }
    refreshRackMetadata(workspace, true);
    invalidateConnectionGraph(workspace.serverState, 'Unconfigured selections changed. Regenerate connections before handoff.');
  });
  return rt.sessions.get(handle)!;
}

export const isAutoCorrected = (session: ConfigSession): boolean =>
  session.autoCorrect && session.mode === 'cto' && SERVER_TYPES.has(session.product.type);

/** The website's Auto-Correct: DCSC's rule solver completes a change without touching the sections the user edited. */
async function autoCorrect(rt: Runtime, session: ConfigSession, changed: ReducedConfiguration,
  changes: ConfigIntent['changes'], ctx: RequestCtx): Promise<ReducedConfiguration> {
  if (!isAutoCorrected(session)) return changed;
  const intents = [...session.intents, { at: Date.now(), changes }];
  const sections = withoutLaunchMemory(changed.sections, new Set(intents.flatMap(intent => intent.changes.map(change => change.code))));
  const edits = intents.filter(intent => !intent.imported).flatMap(intent => intent.changes);
  const editedSections = edits.flatMap(change => resolveSection(session.index, change.section)?.name ?? []);
  try {
    const uncorrected = await rt.uncorrectedSections.get(session.product.code,
      () => fetchUncorrectedSections(rt.http, session.product.code, ctx));
    const corrected = await solveRules(rt.http, ctx, { ...changed, sections }, [...new Set([...uncorrected, ...editedSections])]);
    return { ...changed, sections: corrected ?? sections };
  } catch (err) {
    if (err instanceof DcscThrottledError) throw err;
    throw new Error('Auto-Correct could not reach the DCSC rule solver, so nothing was changed. Repeat the call; if it fails again, ' +
      'pass autoCorrect false to apply the change without corrections.', { cause: err });
  }
}

interface ConfigureOptions {
  /** Set for a change the user asked for; a change that must stay exactly as sent, such as a cable's parts, leaves it out. */
  solvesRules?: boolean;
  switchedFullModeToExpress?: boolean;
}

/** Operates only on a detached transaction draft; never acquires another lock. */
export async function configureDraft(rt: Runtime, session: ConfigSession,
  changes: Array<{ section: string; code: string; quantity: number }>,
  ctx: RequestCtx,
  workspace?: WorkspaceSession,
  { solvesRules = false, switchedFullModeToExpress = false }: ConfigureOptions = {},): Promise<ConfigSession> {
const previousSelections = new Map(session.index.selected);
if (workspace) await prepareConfigIdsDraft(rt, workspace, ctx);
if (workspace) {
  const group = linkedGroup(workspace, session.configurationId);
  if (group.linked) return configureLinkedDraft(rt, workspace, session, changes, ctx, group, solvesRules);
}
// Client-held fabric fields: keep across autoDerive, but do not post them
// in the derive body — DCSC rejects unknown/extra topology shapes (400).
const preservedTopologies = session.reduced.selectedTopologies ?? {};
const preservedRole = session.reduced.nodeRole ?? '';

const { reduced, softwareEdit, hardwareEdit } = prepareConfigurationChanges(session, changes);
const forDerive = solvesRules && hardwareEdit ? await autoCorrect(rt, session, reduced, changes, ctx) : reduced;

const updated = await autoDerive(rt, forDerive, {
  ctx,
  solution: session.solution,
  mode: session.mode,
  validationMode: session.validationMode,
  autoCorrect: session.autoCorrect,
  softwareEdit,
  switchedFullModeToExpress,
  sourceRaw: session.raw,
  ...(workspace ? { workspace } : {}),
});
if (!updated) {
  throw new Error('DCSC returned no configuration after applying the change.');
}

session.primed = true;
const updatedTopologies =
  typeof (updated as Record<string, unknown>)['selectedTopologies'] === 'object' &&
  (updated as Record<string, unknown>)['selectedTopologies'] !== null
    ? ((updated as Record<string, unknown>)['selectedTopologies'] as Record<string, unknown>)
    : undefined;
const updatedRole =
  typeof (updated as Record<string, unknown>)['nodeRole'] === 'string'
    ? ((updated as Record<string, unknown>)['nodeRole'] as string)
    : undefined;
const mergedUpdated = {
  ...preserveUnconfiguredSelections(session.raw, updated),
  quantity: session.raw.quantity ?? updated.quantity ?? 1,
  ...(Object.hasOwn(session.raw, 'selectedStorageNetwork')
    ? { selectedStorageNetwork: structuredClone(session.raw.selectedStorageNetwork) } : {}),
  hipoDerivedItems: updated.hipoDerivedItems ?? session.raw.hipoDerivedItems,
  hipoServiceCtoServices: updated.hipoServiceCtoServices ?? session.raw.hipoServiceCtoServices,
  selectedTopologies:
    updatedTopologies && Object.keys(updatedTopologies).length > 0
      ? updatedTopologies
      : preservedTopologies,
  nodeRole: updatedRole && updatedRole !== '' ? updatedRole : preservedRole,
};
session.raw = mergedUpdated;
rebuildDerived(session, session);
if (workspace) await prepareConfigIdsDraft(rt, workspace, ctx);
if (workspace) refreshRackMetadata(workspace, true);
if (workspace && (previousSelections.size !== session.index.selected.size ||
    [...previousSelections].some(([code, quantity]) => session.index.selected.get(code) !== quantity))) {
  invalidateConnectionGraph(workspace.serverState, 'Configuration selections changed. Regenerate connections before exporting or validating.');
}
if (workspace && managedStorageComponentIds(workspace.serverState).has(session.configurationId) &&
    [...storagePhysicalTemplateIds(workspace).values()].includes(session.configurationId)) {
  await refreshStorageLayoutDraft(rt, workspace, ctx);
}
session.intents.push({ at: Date.now(), changes });
return session;
}

/** Fan out the explicit updateConfigurationIds contract for GP and shared HPC node/chassis/switch/materialized-storage edits. */
async function configureLinkedDraft(rt: Runtime, workspace: WorkspaceSession, initiating: ConfigSession,
  changes: Array<{ section: string; code: string; quantity: number }>, ctx: RequestCtx, group: LinkedCloneGroup,
  solvesRules: boolean): Promise<ConfigSession> {
  const members = group.memberIds.map(id => [...workspace.configurations.values()].find(value => value.configurationId === id)!);
  const editor = members.find(member => member.configurationId === group.rootId)!;
  const hpcNodes = workspace.solution.solutionMode === 'HPC and AI - Systems' && members.every(member => member.raw.type === 'node');
  const hpcChassis = workspace.solution.solutionMode === 'HPC and AI - Systems' && members.every(member => member.raw.type === 'chassis');
  const managed = managedStorageComponentIds(workspace.serverState);
  const hpcSwitches = workspace.solution.solutionMode === 'HPC and AI - Systems' &&
    members.every(member => member.raw.type === 'switch' && !managed.has(member.configurationId));
  const physicalTemplates = storagePhysicalTemplateIds(workspace);
  const hpcStorage = workspace.solution.solutionMode === 'HPC and AI - Systems' &&
    members.every(member => member.raw.type === 'storage' && !managed.has(member.configurationId) &&
      (physicalTemplates.get(member.configurationId) ?? member.configurationId) === member.configurationId);
  const hpcLinked = hpcNodes || hpcChassis || hpcSwitches || hpcStorage;
  if ((!hpcLinked && workspace.solution.solutionMode !== 'General Purpose') || members.some(member =>
    !usesCtoWire(member.mode) || member.product.code !== initiating.product.code ||
    (member.raw.quantity ?? 1) !== 1 || member.validationMode !== initiating.validationMode || member.autoCorrect !== initiating.autoCorrect)) {
    throw new Error('Linked edits require matching General Purpose CTO configurations or HPC node/chassis/switch/materialized-storage configurations at quantity one with the same validation controls.');
  }
  const savedHistory = workspace.serverState.linkedConfigurationEdits;
  if (savedHistory !== undefined && (!savedHistory || typeof savedHistory !== 'object' || Array.isArray(savedHistory))) {
    throw new Error('Linked configuration history is malformed. Use workspace history or inspect recovery data.');
  }
  const histories = (savedHistory ?? {}) as Record<string, unknown>;
  const previousEdits = histories[group.rootId] ?? [];
  if (!Array.isArray(previousEdits)) throw new Error('Linked configuration history is malformed.');
  const beforeMembers = members.map(member => ({ configurationId: member.configurationId,
    revision: member.revision, intentCount: member.intents.length }));
  // Reject previously diverged commercial selections before posting a new linked edit.
  buildGroups(workspace);
  const prepared = members.map(member => ({ member, ...prepareConfigurationChanges(member, changes) }));
  const softwareEdit = prepared[0]!.softwareEdit;
  if (prepared.some(value => value.softwareEdit !== softwareEdit)) throw new Error('Linked members disagree on the selected editing context.');
  if (solvesRules && prepared[0]!.hardwareEdit) {
    const { sections } = await autoCorrect(rt, initiating, prepared.find(({ member }) => member === initiating)!.reduced, changes, ctx);
    for (const value of prepared) value.reduced = { ...value.reduced, sections: structuredClone(sections) };
  }
  const body = buildAutoDeriveRequest(workspace, { validationMode: initiating.validationMode, autoCorrect: initiating.autoCorrect });
  body.customizingIds = [...group.memberIds];
  const byId = new Map(prepared.map(value => [value.member.configurationId, value.reduced]));
  body.configurations = (body.configurations as ReducedConfiguration[]).map(value => byId.get(value.id) ?? value);
  if (hpcLinked) {
    // Native HPC keeps shared configurations at clone roots. Repeated response
    // records may still occur after a fresh physical clone.
    const dependency = configurationCloneDependency(workspace);
    const ids = [...workspace.configurations.values()].map(member => member.configurationId);
    body.configurations = (body.configurations as ReducedConfiguration[]).filter(value =>
      resolveLinkedCloneGroup(dependency, ids, value.id).rootId === value.id);
  }

  const response = await rt.http.send({ endpoint: 'cto_autoDerive', method: 'POST', path: autoDerivePath('ctos'),
    query: { configurationId: editor.configurationId, ...(!hpcLinked ? { entranceFlag: 'customize' } : {}),
      ...(softwareEdit ? { isCustomizeOSSoftware: true, isCustomizeNewSoftwareEngine: true }
        : { guideMode: initiating.validationMode === 'guided' }) },
    body: { kind: 'json', value: body }, responseKind: 'json', timeoutClass: 'heavy',
    ctx: { ...ctx, locale: workspace.locale, solution: workspace.solution } });
  const result = response.raw as { configurations?: RawConfiguration[]; autoDerivedResults?: unknown };
  let projected: RawConfiguration[];
  if (hpcLinked) {
    const dependency = configurationCloneDependency(workspace);
    const ids = [...workspace.configurations.values()].map(member => member.configurationId);
    const allowedRoots = new Set([group.rootId]);
    const sharedChildRoots = new Set<string>();
    if (hpcSwitches || hpcStorage) {
      // Native linked switch/storage edits may return their containing rack.
      for (const rack of workspace.rackArea) {
        const items = Array.isArray(rack['rackItems']) ? rack['rackItems'] as Record<string, unknown>[] : [];
        if (!items.some(item => group.memberIds.includes(String(item['configurationId'] ?? item['id'])))) continue;
        allowedRoots.add(resolveLinkedCloneGroup(dependency, ids, String(rack['id'])).rootId);
        for (const item of items) {
          const id = String(item['configurationId'] ?? item['id']);
          if (hpcSwitches && item['type'] === 'switch' && ids.includes(id) && !managed.has(id)) {
            allowedRoots.add(resolveLinkedCloneGroup(dependency, ids, id).rootId);
          }
        }
      }
    }
    const physicalItems = [...workspace.rackArea.flatMap(rack => Array.isArray(rack['rackItems']) ? rack['rackItems'] as Record<string, unknown>[] : []), ...workspace.nonRackArea];
    for (const item of physicalItems) {
      const nodes = Array.isArray(item['nodes']) ? item['nodes'] as Record<string, unknown>[] : [];
      if (hpcChassis && item['type'] === 'chassis' && group.memberIds.includes(String(item['configurationId'] ?? item['id']))) {
        for (const node of nodes) {
          const childRoot = resolveLinkedCloneGroup(dependency, ids, String(node['configurationId'] ?? node['id'])).rootId;
          allowedRoots.add(childRoot); sharedChildRoots.add(childRoot);
        }
      }
      if (hpcNodes && item['type'] === 'chassis' && nodes.some(node => group.memberIds.includes(String(node['configurationId'] ?? node['id'])))) {
        allowedRoots.add(resolveLinkedCloneGroup(dependency, ids, String(item['configurationId'] ?? item['id'])).rootId);
      }
    }
    if (!Array.isArray(result.configurations)) throw new Error('DCSC omitted HPC linked configurations.');
    projected = projectHpcLinkedResponses(result.configurations, [...workspace.configurations.values()].map(member => member.raw),
      dependency, group.rootId, allowedRoots, sharedChildRoots);
  } else {
    const raw = result.configurations?.[0];
    if (!Array.isArray(result.configurations) || result.configurations.length !== 1 || !raw ||
      raw.id !== editor.configurationId || !Array.isArray(raw.tabs) || raw.type !== initiating.raw.type ||
      String(raw.code || raw.sliceCtoCode || '') !== initiating.product.code) {
      throw new Error('DCSC returned an unexpected linked-clone edit response. No linked configurations were committed.');
    }
    projected = projectLinkedCloneResponse(raw, group);
  }
  const dependentUpdates = projected.some(configuration => !group.memberIds.includes(String(configuration.id)));
  if (Array.isArray(result.autoDerivedResults)) workspace.serverState.autoDerivedResults = structuredClone(result.autoDerivedResults);
  acceptWorkspaceConfigurations(workspace, projected);
  const editAt = Date.now();
  for (const member of members) {
    member.primed = true;
    member.intents.push({ at: editAt, changes: structuredClone(changes) });
  }
  if (changes.length > 0) {
    workspace.serverState.linkedConfigurationEdits = { ...histories,
      [group.rootId]: [...previousEdits, { at: editAt, members: beforeMembers, ...(dependentUpdates ? { requiresWorkspaceUndo: true } : {}) }].slice(-10) };
  }
  await prepareConfigIdsDraft(rt, workspace, ctx);
  refreshRackMetadata(workspace, true);
  buildGroups(workspace);
  invalidateConnectionGraph(workspace.serverState, 'Linked configuration selections changed.');
  return initiating;
}

/** Website controls apply consistently to the complete workspace. */
export async function setConfigurationControls(rt: Runtime, handle: string, opts: {
  validationMode?: 'guided' | 'expert' | undefined;
  autoCorrect?: boolean | undefined;
  expectedRevision?: number | undefined;
  ctx: RequestCtx;
}): Promise<{ workspace: string; revision: number; validationMode: 'guided' | 'expert'; autoCorrect: boolean }> {
  const resolved = rt.sessions.resolveHandle(handle);
  if (!resolved?.workspace) throw new Error(`Session or workspace ${handle} not found.`);
  const transaction = { expectedRevision: opts.expectedRevision, keepEmptyWorkspace: true, remoteApplied: false,
    actionHistory: configurationControlsHistoryFactory() };
  await rt.sessions.transact(resolved.workspace.id, transaction, async (workspace) => {
    const mode = opts.validationMode ?? workspace.validationMode;
    if (mode === 'expert' && opts.autoCorrect === true) throw new Error('Auto-Correct cannot be enabled in Expert mode.');
    const autoCorrect = mode === 'expert' ? false : opts.autoCorrect
      ?? [...workspace.configurations.values()].every((session) => session.autoCorrect);
    const turnsOnAutoCorrect = autoCorrect && [...workspace.configurations.values()].some((session) => !session.autoCorrect);
    // Switching Auto-Correct off only affects later changes; the website sends nothing for it either.
    const recalculates = mode !== workspace.validationMode || turnsOnAutoCorrect;
    workspace.validationMode = mode;
    for (const session of workspace.configurations.values()) {
      session.validationMode = mode;
      session.autoCorrect = autoCorrect;
    }
    const applied = new Set<string>();
    for (const session of workspace.configurations.values()) {
      if (!recalculates || !session.configurable || applied.has(session.configurationId)) continue;
      const group = linkedGroup(workspace, session.configurationId);
      await configureDraft(rt, session, [], { ...opts.ctx, locale: workspace.locale }, workspace);
      transaction.remoteApplied = true;
      for (const id of group.memberIds) applied.add(id);
    }
    workspace.serverState.configurationControls = { validationMode: mode, autoCorrect };
  });
  const workspace = rt.sessions.getWorkspace(resolved.workspace.id)!;
  const controls = workspace.serverState.configurationControls as { validationMode: 'guided' | 'expert'; autoCorrect: boolean };
  return { workspace: workspace.id, revision: workspace.revision, ...controls };
}

/** The configurator's Lenovo AI Express / Full Mode switch: re-derives with showExpressMode flipped. */
export async function setExpressMode(rt: Runtime, session: ConfigSession, express: boolean, ctx: RequestCtx,
  expectedRevision?: number): Promise<ConfigSession> {
  return rt.sessions.transact(session.id, { expectedRevision, remoteApplied: true,
    actionHistory: updateHistoryFactory(session.configurationId) }, async (workspace, draft) => {
    if (!draft) throw new Error('A configuration handle is required.');
    if (draft.reduced.showExpressMode === express) return draft;
    if (!draft.reduced.expressModeAvailable) throw new Error('This configuration has no AI Express mode.');
    draft.raw = { ...draft.raw, showExpressMode: express };
    rebuildDerived(draft, workspace);
    return configureDraft(rt, draft, [], { ...ctx, locale: workspace.locale }, workspace, { switchedFullModeToExpress: express });
  });
}

/**
 * Sets how many identical units of this configuration are wanted.
 */
export async function setQuantity(rt: Runtime, session: ConfigSession, quantity: number, expectedRevision?: number): Promise<ConfigSession> {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) throw new Error('Quantity must be an integer from 1 to 99.');
  return rt.sessions.transact(session.id, { expectedRevision }, (workspace, draft) => {
    if (!draft) throw new Error('A configuration handle is required.');
    if (managedStorageComponentIds(workspace.serverState).has(draft.configurationId) && quantity !== 1) {
      throw new Error('Managed storage templates retain quantity one. Add or remove physical storage network placements to change installed quantities.');
    }
    if (quantity !== 1 && workspace.rackArea.some(rack => rack.id === draft.configurationId)) {
      throw new Error('This configuration is a placed rack. Its quantity is the number of identical racks, contents included: ' +
        'use dcsc_rack_edit with action "quantity", rackId and quantity, which the Summary, Quote and XML export follow.');
    }
    const group = linkedGroup(workspace, draft.configurationId);
    if (group.linked && quantity !== 1) {
      throw new Error('Linked physical clones each have quantity one. Use dcsc_rack_edit with action "clone" and placement "same-rack" to add physical instances, or close an unwanted clone configuration.');
    }
    draft.raw.quantity = quantity;
    return draft;
  });
}

export async function undo(rt: Runtime, session: ConfigSession, expectedRevision?: number): Promise<boolean> {
  return rt.sessions.transact(session.id, { history: 'restore', expectedRevision }, (workspace, draft) => {
    if (!draft) throw new Error('A configuration handle is required.');
    if ([...storagePhysicalTemplateIds(workspace).values()].includes(draft.configurationId)) {
      throw new Error('This storage configuration has physical instances. Use dcsc_undo with scope "workspace" to restore its selections, physical instances, prices and connection graph together.');
    }
    const group = linkedGroup(workspace, draft.configurationId);
    if (group.linked) {
      const histories = workspace.serverState.linkedConfigurationEdits as Record<string, unknown> | undefined;
      const entries = histories?.[group.rootId];
      const marker = Array.isArray(entries) ? entries.at(-1) as {
        at?: unknown; requiresWorkspaceUndo?: boolean; members?: Array<{ configurationId: string; revision: number; intentCount: number }>;
      } | undefined : undefined;
      const message = 'No matching atomic linked edit can be undone. Use dcsc_undo with scope "workspace" to restore the complete workspace.';
      if (!Array.isArray(entries) || !marker || marker.requiresWorkspaceUndo || typeof marker.at !== 'number' || !Array.isArray(marker.members) ||
        marker.members.some(member => !member || typeof member !== 'object' || typeof member.configurationId !== 'string') ||
        marker.members.length !== group.memberIds.length ||
        new Set(marker.members.map(member => member.configurationId)).size !== group.memberIds.length ||
        marker.members.some(member => !group.memberIds.includes(member.configurationId))) throw new Error(message);
      const targets = marker.members.map(previous => {
        const member = [...workspace.configurations.values()].find(value => value.configurationId === previous.configurationId)!;
        const snapshot = member.snapshots.at(-1);
        if (!snapshot || snapshot.revision !== previous.revision || !Number.isInteger(previous.intentCount) ||
          previous.intentCount < 0 || member.intents.length !== previous.intentCount + 1 ||
          member.intents.at(-1)?.at !== marker.at) throw new Error(message);
        return { member, snapshot, intentCount: previous.intentCount };
      });
      for (const { member, snapshot, intentCount } of targets) {
        member.snapshots.pop();
        member.raw = structuredClone(snapshot.raw);
        member.intents = member.intents.slice(0, intentCount);
      }
      buildGroups(workspace);
      workspace.serverState.linkedConfigurationEdits = { ...histories, [group.rootId]: entries.slice(0, -1) };
      refreshRackMetadata(workspace, true);
      invalidateConnectionGraph(workspace.serverState, 'Linked configuration selections were undone.');
      return true;
    }
    const snapshot = draft.snapshots.pop();
    if (!snapshot) return false;
    draft.raw = structuredClone(snapshot.raw);
    draft.intents.pop();
    refreshRackMetadata(workspace, true);
    invalidateConnectionGraph(workspace.serverState, 'Configuration selections were undone. Regenerate connections before exporting or validating.');
    return true;
  });
}

export async function closeSession(rt: Runtime, handle: string, expectedRevision?: number): Promise<boolean> {
  const resolved = rt.sessions.resolveHandle(handle);
  if (!resolved?.workspace) return false;
  if (resolved.kind === 'workspace') return rt.sessions.deleteWorkspace(resolved.workspace.id, expectedRevision);
  return rt.sessions.transact(handle, { expectedRevision, actionHistory: removeHistoryFactory(handle) }, (workspace, target) => {
    if (!target) {
      workspace.configurations.clear();
      return true;
    }
    const id = target.configurationId;
    const storageDefinitions = readStorageConnectionNetworks(workspace.serverState)
      .filter(network => [network.controller, network.mainSwitch].some(selection => selection?.id === id));
    if (storageDefinitions.length > 0) {
      throw new Error(`This managed component belongs to storage network ${storageDefinitions.map(network => `"${network.name}"`).join(', ')}. Use dcsc_storage_set to remove the definition and its managed components together.`);
    }
    const physicalItems = [...workspace.rackArea, ...workspace.nonRackArea];
    for (const item of physicalItems) {
      if (item.id === id && physicalIds(item).size > 1) {
        throw new Error(`This ${item.type ?? 'container'} contains configurations. Use dcsc_rack_edit with an explicit contents disposition before closing it.`);
      }
      for (const field of ['rackItems', 'nodes']) {
        if (Array.isArray(item[field])) physicalItems.push(...item[field] as RackObject[]);
      }
    }
    workspace.configurations.delete(target.id);
    removeWorkspaceReferences(workspace, new Set([id]));
    workspace.rackSummaries = summariseRackArea(workspace.rackArea);
    return true;
  });
}

const tabTypeOf = (session: ConfigSession, sectionReference: string): string | null | undefined => {
  const section = resolveSection(session.index, sectionReference);
  return section && session.raw.tabs?.find((tab) => tab.title === section.tab)?.type;
};

/** Whether DCSC answers these changes with a whole new configuration, which also completes a fresh launch. */
export const recalculatesHardware = (session: ConfigSession, changes: ConfigIntent['changes']): boolean =>
  changes.length > 0 && changes.every(({ section }) => !['software', 'UNCONFIGURED_TAB'].includes(tabTypeOf(session, section) ?? ''));

/** Unconfigured selections are client-held, so they never go through DCSC derivation. */
export async function applySelections(rt: Runtime, session: ConfigSession,
  changes: Array<{ section: string; code: string; quantity: number }>,
  ctx: RequestCtx,
  expectedWorkspaceRevision?: number,): Promise<{ unconfigured: boolean; session: ConfigSession }> {
  const targetsUnconfigured = changes.map((change) => tabTypeOf(session, change.section) === 'UNCONFIGURED_TAB');
  if (targetsUnconfigured.some(Boolean)) {
    if (!targetsUnconfigured.every(Boolean)) {
      throw new Error('Send Unconfigured selections in a dcsc_configure call of their own, apart from hardware or software sections.');
    }
    const workspace = rt.sessions.getWorkspace(session.workspaceId)!;
    const updated = await setUnconfigured(rt, session.id, changes, expectedWorkspaceRevision ?? workspace.revision);
    return { unconfigured: true, session: updated };
  }
  return { unconfigured: false, session: await configure(rt, session, changes, ctx, session.revision) };
}
