import { z } from 'zod';
import { configurationRuleVersions, explainConfiguration, } from '../app/configurationView.js';
import { featureSpecs, smartRecommendations, subTabRecommendations } from '../app/catalog.js';
import { applySelections, isAutoCorrected, recalculatesHardware, settleConfigurations } from '../app/launch.js';
import { lookUpOptions, MAX_LOOKUPS } from '../app/optionLookup.js';
import { assertWorkspaceRevision, linkedGroup } from '../app/serviceHelpers.js';
import { PAGE_BYTE_BUDGET, RESPONSE_BYTE_BUDGET } from '../config/constants.js';
import { MEMORY_SECTION } from '../domain/autoCorrect.js';
import { priceBreakdown } from '../domain/priceBreakdown.js';
import { configurationListPrice } from '../domain/pricing.js';
import { diffConfigurations } from '../model/diff.js';
import { resolveSection } from '../model/index.js';
import { projectFeatureDetail, projectResourceTrackers, projectSummary, projectTab, formatConstraints, configurationRuleErrors, } from '../model/project.js';
import { jsonBytes } from '../util/jsonBytes.js';
import { requireSession } from './sessionTools.js';
import { guard } from './toolSupport.js';
const MAX_REPORTED_RULE_ERRORS = 5;
const DROPPED_PARTS = 'DCSC removed priced parts to satisfy its rules. Add back any the user needs in the next call.';
/** One text, or several to look up in the same call. */
const lookup = z.union([z.string(), z.array(z.string()).min(1).max(MAX_LOOKUPS)]).optional();
const expectedRevision = z.number().int().min(1).optional().describe('Workspace revision.');
/** Reported with a price when DCSC refused the recalculation that follows a launch. */
const NOT_RECALCULATED = 'DCSC could not recalculate this launch, so the price and default parts may be wrong. A successful dcsc_configure corrects them.';
export function registerConfigurationTools(server, service) {
    server.registerTool('dcsc_configuration_get', {
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        title: 'Read a configuration',
        description: 'Reads one configuration: summary, options (search, tab or section; rows are grouped by the section id dcsc_configure takes), selected parts, feature detail (attributes, every section offering the part), rule errors, resource tracker (slot and bay occupancy), DCSC rule changes, recommendations or rule versions.',
        inputSchema: {
            session: z.string().optional().describe('Required except for view rules with ctoCode.'),
            ctoCode: z.string().optional().describe('rules: CTO code to inspect without a session.'),
            view: z.enum(['summary', 'options', 'selections', 'features', 'errors', 'resources', 'explain', 'recommendations', 'rules'])
                .optional().default('summary'),
            query: lookup.describe('options: free text, e.g. "64gb rdimm" or a feature code. Pass a list to look up several parts in one call.'),
            tab: z.string().optional().describe('options: tab title, e.g. "Processors".'),
            section: lookup.describe('options: section id, name or title, or a list.'),
            filter: z.enum(['all', 'selected', 'selectable']).optional().default('all').describe('options: which options to list.'),
            codes: z.array(z.string()).min(1).max(50).optional().describe('features: option codes to detail.'),
            supply: z.boolean().optional().describe('options, selections, features: add each part\'s supply status. Not in the section outline of a tab.'),
            sinceRevision: z.number().int().optional().describe('explain: compare against this configuration revision.'),
            recommendation: z.enum(['subtab', 'summary', 'smart-lfo']).optional().default('subtab').describe('recommendations: which kind.'),
            country: z.string().optional().describe('recommendations smart-lfo: 2-letter country code.'),
            ruleTableCode: z.string().optional().describe('rules: rule table code, default 203.'),
            limit: z.number().int().min(1).max(100).optional().default(25),
            offset: z.number().int().min(0).optional().default(0),
        },
    }, async (args) => guard(async () => {
        if (args.view === 'rules' && !args.session) {
            if (!args.ctoCode)
                throw new Error('Pass session, or ctoCode for view rules.');
            return configurationRuleVersions(service, args.ctoCode, args.ruleTableCode);
        }
        if (!args.session)
            throw new Error('session is required.');
        const readsSelections = args.view !== 'options' || args.filter !== 'all';
        if (readsSelections)
            await settleConfigurations(service, args.session);
        const session = requireSession(service, args.session);
        const workspace = service.sessions.getWorkspace(session.workspaceId);
        const header = { revision: workspace.revision };
        const summary = () => projectSummary({
            sessionId: session.id,
            revision: workspace.revision,
            raw: session.raw,
            index: session.index,
            currency: session.locale.currency,
            country: session.locale.country,
        });
        const fetchSpecs = async (codes) => args.supply && codes.length > 0
            ? featureSpecs(service, session, codes) : new Map();
        const recalculationWarning = session.mode === 'cto' && session.configurable && !session.primed ? { warning: NOT_RECALCULATED } : {};
        switch (args.view) {
            case 'summary':
                return { ...summary(), ...recalculationWarning };
            case 'selections':
            case 'options': {
                const filter = args.view === 'selections' ? 'selected' : args.filter;
                if (args.tab && !args.query && !args.section && args.offset === 0 && filter === 'all') {
                    return projectTab({
                        revision: workspace.revision, index: session.index, tab: args.tab, currency: session.locale.currency,
                    });
                }
                if (args.view === 'options')
                    return lookUpOptions(service, session, { ...args, filter });
                const isWholeList = args.offset === 0 && !args.query && !args.section && !args.tab;
                const price = { totalPrice: configurationListPrice(session.raw), ...(isWholeList ? { priceBreakdown: priceBreakdown(session.raw, session.mode) } : {}) };
                return { ...price, ...await lookUpOptions(service, session, { ...args, filter }, PAGE_BYTE_BUDGET - jsonBytes(price)), ...recalculationWarning };
            }
            case 'features': {
                if (!args.codes)
                    throw new Error('codes is required for view features.');
                const specs = await fetchSpecs(args.codes);
                const found = args.codes.map((code) => {
                    const detail = projectFeatureDetail(session.index, session.raw, code);
                    return detail || specs.has(code) ? { ...(args.supply ? { supply: 'unknown' } : {}), ...specs.get(code), ...detail } : { code, notFound: true };
                });
                const project = (count) => ({
                    ...header,
                    currency: session.locale.currency,
                    features: found.slice(0, count),
                    ...(count < found.length ? { next: { tool: 'dcsc_configuration_get', arguments: { session: session.id,
                                view: 'features', codes: args.codes.slice(count), supply: args.supply } } } : {}),
                });
                let count = found.length;
                while (count > 1 && jsonBytes(project(count)) > PAGE_BYTE_BUDGET)
                    count--;
                return project(count);
            }
            case 'errors': {
                const errors = configurationRuleErrors(session.raw, session.index);
                const project = (count) => ({
                    ...header, total: errors.length, errors: errors.slice(args.offset, args.offset + count),
                    ...(args.offset + count < errors.length ? { next: { tool: 'dcsc_configuration_get',
                            arguments: { session: session.id, view: 'errors', offset: args.offset + count, limit: args.limit } } } : {}),
                });
                let count = Math.min(args.limit, Math.max(0, errors.length - args.offset));
                while (count > 1 && jsonBytes(project(count)) > PAGE_BYTE_BUDGET)
                    count--;
                return project(count);
            }
            case 'resources':
                return { ...header, resourceTrackers: projectResourceTrackers(session.raw) };
            case 'explain':
                return { ...header, ...explainConfiguration(session, args.sinceRevision) };
            case 'recommendations':
                return { ...header, kind: args.recommendation, ...(args.recommendation === 'subtab'
                        ? await subTabRecommendations(service, { session: session.id })
                        : await smartRecommendations(service, { type: args.recommendation, session: session.id, country: args.country })) };
            default:
                return { ...header, ...(await configurationRuleVersions(service, args.ctoCode ?? session.product.code, args.ruleTableCode)) };
        }
    }, 'dcsc_configuration_get failed'));
    server.registerTool('dcsc_configure', {
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        title: 'Change a configuration',
        description: 'Applies option changes in one round trip and returns what DCSC refused, replaced or changed by itself (report autoChanges and replaced parts marked auto to the user), and remaining rule errors. Optionally sets the sales quantity, Guided/Expert mode or Auto-Correct for the workspace, or the AI Express / Full Mode switch.',
        inputSchema: {
            session: z.string(),
            changes: z
                .array(z.object({
                section: z.string().describe('Section id, name or title.'),
                code: z.string().describe('Feature code, e.g. "BYWK".'),
                quantity: z.number().int().min(0).describe('0 removes the option.'),
            }))
                .max(20)
                .optional(),
            salesQuantity: z.number().int().min(1).max(99).optional().describe('How many units of this configuration.'),
            validationMode: z.enum(['guided', 'expert']).optional().describe('Applies to the whole workspace.'),
            autoCorrect: z.boolean().optional().describe('Applies to the whole workspace; Expert mode forces it off.'),
            expressMode: z.boolean().optional().describe('true: Lenovo AI Express; false: Full Mode. Only for configurations with an Express mode.'),
            expectedRevision,
        },
    }, async (args) => guard(async () => {
        const changes = args.changes ?? [];
        const wantsControls = args.validationMode !== undefined || args.autoCorrect !== undefined;
        if (changes.length === 0 && args.salesQuantity === undefined && !wantsControls && args.expressMode === undefined) {
            throw new Error('Provide changes, salesQuantity, validationMode, autoCorrect or expressMode.');
        }
        let session = requireSession(service, args.session);
        // DCSC adds a part at the recalculation of a launch even when that request removes it.
        const removesPartYetToBeAdded = changes.some(({ code, quantity }) => quantity === 0 && !session.index.selected.has(code));
        const completesLaunch = !wantsControls && args.expressMode === undefined && !removesPartYetToBeAdded && recalculatesHardware(session, changes);
        if (!completesLaunch) {
            await settleConfigurations(service, args.session);
            session = requireSession(service, args.session);
        }
        const workspace = service.sessions.getWorkspace(session.workspaceId);
        assertWorkspaceRevision(workspace, args.expectedRevision);
        const ctx = service.newCtx({ locale: session.locale, solution: session.solution });
        const extendedPrice = (target) => {
            const unit = configurationListPrice(target.raw);
            return unit === null ? null : Math.round(unit * (target.raw.quantity ?? 1) * 100) / 100;
        };
        const priceBefore = extendedPrice(session);
        const { index: startIndex, raw: startRaw } = session;
        const isFirstPrice = session.raw.awaitsRecalculation === true;
        if (wantsControls) {
            await service.setConfigurationControls(session.id, {
                validationMode: args.validationMode, autoCorrect: args.autoCorrect,
                expectedRevision: args.expectedRevision, ctx,
            });
            session = requireSession(service, args.session);
        }
        if (args.expressMode !== undefined) {
            session = await service.setExpressMode(session, args.expressMode, ctx, session.revision);
        }
        if (args.salesQuantity !== undefined) {
            session = await service.setQuantity(session, args.salesQuantity, session.revision);
        }
        let diffResult = {};
        const recalculates = changes.length > 0 || wantsControls || args.expressMode !== undefined;
        if (recalculates) {
            const beforeIndex = session.index;
            if (changes.length > 0) {
                session = (await applySelections(service, session, changes, ctx, args.expectedRevision)).session;
            }
            const updated = session;
            const diff = diffConfigurations({
                beforeIndex: startIndex, afterIndex: updated.index, beforeRaw: startRaw, afterRaw: updated.raw,
                currency: updated.locale.currency, requested: new Set(changes.map((c) => c.code)),
            });
            const actualQuantity = (change) => {
                const beforeSection = resolveSection(beforeIndex, change.section);
                const afterSection = beforeSection && updated.index.sections.find((section) => section.name === beforeSection.name && section.tab === beforeSection.tab && section.subTab === beforeSection.subTab);
                if (!afterSection)
                    return 0;
                return Math.max(0, ...updated.index.features.filter((feature) => feature.section === afterSection.id && feature.code === change.code).map((feature) => feature.selectedQty));
            };
            const notApplied = changes.filter((change) => actualQuantity(change) !== change.quantity);
            const touched = diff.added.length > 0 || diff.removed.length > 0 || diff.replaced.length > 0 || diff.quantityChanged.length > 0;
            const isAuto = (part) => part.auto === true;
            const autoChanges = Object.fromEntries(Object.entries({
                added: diff.added.filter(isAuto), removed: diff.removed.filter(isAuto), quantityChanged: diff.quantityChanged.filter(isAuto),
            }).flatMap(([kind, parts]) => parts.length > 0 ? [[kind, parts.map(({ auto: _auto, ...part }) => part)]] : []));
            const added = changes.filter((change) => change.quantity > 0);
            const memory = beforeIndex.sections.find((section) => section.name === MEMORY_SECTION)?.id;
            const choosesMemory = memory !== undefined && added.some((change) => resolveSection(beforeIndex, change.section)?.id === memory);
            const droppedPricedPart = added.length > 0 && diff.removed.some((part) => isAuto(part) &&
                beforeIndex.byCode.get(part.code)?.some((feature) => feature.selectedQty > 0 && feature.unitPrice > 0 &&
                    !(choosesMemory && feature.section === memory)));
            diffResult = {
                ...(changes.length > 0 ? { applied: notApplied.length === 0 && touched } : {}),
                ...(notApplied.length > 0 ? {
                    notApplied: notApplied.map((change) => ({ ...change, actual: actualQuantity(change) })),
                    note: `DCSC rejected the changes in notApplied. Do not report them as configured.${isAutoCorrected(session) ?
                        ' Auto-Correct puts back parts the rules need: repeat the change with autoCorrect false to see which rule.' : ''}`,
                } : {}),
                ...(diff.replaced.length > 0 ? { replaced: diff.replaced } : {}),
                ...(Object.keys(autoChanges).length > 0 ? { autoChanges } : {}),
                ...(droppedPricedPart ? { autoChangesNote: DROPPED_PARTS } : {}),
                constraints: formatConstraints(diff.constraints),
            };
        }
        const current = service.sessions.getWorkspace(session.workspaceId);
        const group = linkedGroup(current, session.configurationId);
        const connectionsStale = current.serverState.connectionGraphInvalidation !== undefined;
        const priceAfter = extendedPrice(session);
        const totalPrice = configurationListPrice(session.raw);
        const ruleErrors = configurationRuleErrors(session.raw, session.index);
        const response = {
            revision: current.revision,
            ...(connectionsStale ? { connectionGraphStale: true } : {}),
            ...(group.linked ? { linkedUpdate: { configurationIds: group.memberIds, rootConfigurationId: group.rootId } } : {}),
            ...(wantsControls ? { validationMode: session.validationMode, autoCorrect: session.autoCorrect } : {}),
            ...(args.expressMode !== undefined ? { expressMode: session.reduced.showExpressMode } : {}),
            ...((session.raw.quantity ?? 1) !== 1 ? { quantity: session.raw.quantity, extendedPrice: priceAfter } : {}),
            totalPrice,
            ...(isFirstPrice ? {} : {
                priceChange: priceBefore === null || priceAfter === null ? null : Math.round((priceAfter - priceBefore) * 100) / 100,
            }),
            currency: session.locale.currency,
            ...diffResult,
        };
        const withRuleErrors = (reported) => ({
            ...response,
            ruleErrorCount: ruleErrors.length,
            ...(ruleErrors.length > 0 ? { ruleErrors: ruleErrors.slice(0, reported),
                next: { tool: 'dcsc_configuration_get', arguments: { session: session.id, view: 'errors' } } } : {}),
        });
        // The change is already applied, so its response must not fail over the size of the error report.
        for (let reported = Math.min(ruleErrors.length, MAX_REPORTED_RULE_ERRORS); reported >= 0; reported--) {
            const result = withRuleErrors(reported);
            if (jsonBytes(result) <= RESPONSE_BYTE_BUDGET)
                return result;
        }
        return response;
    }, 'dcsc_configure failed'));
}
//# sourceMappingURL=configurationTools.js.map