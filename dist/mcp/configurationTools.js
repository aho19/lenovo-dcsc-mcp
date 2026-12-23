import { z } from 'zod';
import { configurationRuleVersions, explainConfiguration, } from '../app/configurationView.js';
import { featureSpecs, findInOtherModes, smartRecommendations, subTabRecommendations } from '../app/catalog.js';
import { applySelections } from '../app/launch.js';
import { assertWorkspaceRevision, linkedGroup } from '../app/serviceHelpers.js';
import { PAGE_BYTE_BUDGET, RESPONSE_BYTE_BUDGET } from '../config/constants.js';
import { logger } from '../http/trace.js';
import { errorMessage } from '../util/coerce.js';
import { configurationListPrice } from '../domain/pricing.js';
import { diffConfigurations } from '../model/diff.js';
import { resolveSection, searchFeatures } from '../model/index.js';
import { projectFeatureDetail, projectOptions, projectResourceTrackers, projectSummary, projectTab, formatConstraints, configurationRuleErrors, } from '../model/project.js';
import { jsonBytes } from '../util/jsonBytes.js';
import { requireSession, writeHeader } from './sessionTools.js';
import { guard } from './toolSupport.js';
const MAX_REPORTED_RULE_ERRORS = 5;
const DROPPED_PARTS = 'DCSC removed priced parts to satisfy its rules. Add back any the user needs in the next call.';
const MAX_LOOKUPS = 8;
/** One text, or several to look up in the same call. */
const lookup = z.union([z.string(), z.array(z.string()).min(1).max(MAX_LOOKUPS)]).optional();
const expectedRevision = z.number().int().min(1).optional().describe('Workspace revision.');
function missingPartHint(solutionMode, checkedOtherModes) {
    return `No option matches every search term in ${solutionMode} mode. ` + (checkedOtherModes
        ? 'offeredIn lists the other solution modes of this product that have the part: relaunch with that solutionMode. Codes already found stay the same. An empty list means no mode has it.'
        : 'Other solution modes could not be checked: dcsc_search kind products lists the modes of a product in availableIn.');
}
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
                const queries = [args.query].flat();
                const sections = [args.section].flat();
                if (queries.length > 1 && sections.length > 1)
                    throw new Error('Pass a list for query or for section, not for both.');
                const lookups = queries.flatMap((query) => sections.map((wanted) => {
                    const section = wanted && (resolveSection(session.index, wanted)?.id ?? wanted);
                    return { query, section, found: searchFeatures(session.index, {
                            ...(query !== undefined ? { query } : {}),
                            ...(args.tab !== undefined ? { tab: args.tab } : {}),
                            ...(section !== undefined ? { section } : {}),
                            filter,
                            limit: args.limit,
                            offset: args.offset,
                        }) };
                }));
                const missing = queries.filter((query) => query !== undefined &&
                    !searchFeatures(session.index, { query, limit: 1 }).matchedAllTerms);
                const [specs, elsewhere] = await Promise.all([
                    fetchSpecs(lookups.flatMap(({ found }) => found.items.map((item) => item.code))),
                    findInOtherModes(service, session, missing).catch((err) => {
                        logger().warn({ err: errorMessage(err) }, 'Checking other solution modes failed');
                        return new Map();
                    }),
                ]);
                const supply = new Map([...specs].map(([code, spec]) => [code, spec.supply]));
                const list = ({ query, section, found }, maxBytes) => {
                    const offers = query === undefined ? undefined : elsewhere.get(query);
                    return projectOptions({
                        sessionId: session.id,
                        revision: workspace.revision,
                        currency: session.locale.currency,
                        items: found.items,
                        total: found.total,
                        offset: found.offset,
                        limit: found.limit,
                        index: session.index,
                        maxBytes,
                        ...(args.supply ? { supply } : {}),
                        ...(section !== undefined ? { section } : {}),
                        ...(query !== undefined ? { query } : {}),
                        ...(args.tab !== undefined ? { tab: args.tab } : {}),
                        filter,
                        ...(offers ? { offeredIn: offers } : {}),
                    });
                };
                const unknownSections = sections.filter((wanted) => wanted !== undefined && !resolveSection(session.index, wanted));
                const hints = [
                    ...(missing.length > 0 ? [missingPartHint(session.solution.solutionMode, elsewhere.size > 0)] : []),
                    ...(unknownSections.length > 0 ? [`This configuration has no section ${unknownSections.join(', ')}: view options with a tab lists them.`] : []),
                ];
                const hint = hints.length > 0 ? { hint: hints.join(' ') } : {};
                if (lookups.length === 1) {
                    const listed = { ...hint, ...list(lookups[0], PAGE_BYTE_BUDGET) };
                    return args.view === 'selections' ? { ...listed, totalPrice: configurationListPrice(session.raw), ...recalculationWarning } : listed;
                }
                let remaining = PAGE_BYTE_BUDGET;
                const results = lookups.map((entry, index) => {
                    const { revision: _revision, currency: _currency, ...listed } = list(entry, Math.floor(remaining / (lookups.length - index)));
                    const label = queries.length > 1 ? { query: entry.query } : { section: entry.section };
                    const isOfferedElsewhere = (listed.offeredIn?.length ?? 0) > 0;
                    const result = isOfferedElsewhere ? { ...label, total: listed.total, offeredIn: listed.offeredIn } : { ...label, ...listed };
                    remaining -= jsonBytes(result);
                    return result;
                });
                return { ...header, currency: session.locale.currency, ...hint, results };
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
        description: 'Applies option changes in one round trip and returns what DCSC refused, replaced or changed by itself (report autoChanges to the user), and remaining rule errors. Optionally sets the sales quantity, Guided/Expert mode or Auto-Correct for the workspace, or the AI Express / Full Mode switch.',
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
        const workspace = service.sessions.getWorkspace(session.workspaceId);
        assertWorkspaceRevision(workspace, args.expectedRevision);
        const ctx = service.newCtx({ locale: session.locale, solution: session.solution });
        const extendedPrice = (target) => {
            const unit = configurationListPrice(target.raw);
            return unit === null ? null : Math.round(unit * (target.raw.quantity ?? 1) * 100) / 100;
        };
        const priceBefore = extendedPrice(session);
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
        if (changes.length > 0) {
            const beforeIndex = session.index;
            const beforeRaw = session.raw;
            const applied = await applySelections(service, session, changes, ctx, args.expectedRevision);
            const updated = applied.session;
            session = updated;
            const diff = diffConfigurations({
                beforeIndex, afterIndex: updated.index, beforeRaw, afterRaw: updated.raw,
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
            const droppedPricedPart = changes.some((change) => change.quantity > 0) && diff.removed.some((part) => isAuto(part) && beforeIndex.byCode.get(part.code)?.some((feature) => feature.selectedQty > 0 && feature.unitPrice > 0));
            diffResult = {
                applied: notApplied.length === 0 && touched,
                ...(notApplied.length > 0 ? {
                    notApplied: notApplied.map((change) => ({ ...change, actual: actualQuantity(change) })),
                    note: 'DCSC rejected the changes in notApplied. Do not report them as configured.',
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
            priceChange: priceBefore === null || priceAfter === null ? null : Math.round((priceAfter - priceBefore) * 100) / 100,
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
    server.registerTool('dcsc_auto_fix', {
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        title: 'Auto-fix rule errors',
        description: 'Resolves rule validation errors for eligible hardware CTO sections, as the website Auto-fix button does.',
        inputSchema: {
            session: z.string(),
            sections: z.array(z.string()).optional().describe('Section character names to fix, e.g. ["PROCESSOR"]. Defaults to all candidates.'),
            expectedRevision,
        },
    }, async (args) => guard(async () => {
        const target = requireSession(service, args.session);
        assertWorkspaceRevision(service.sessions.getWorkspace(target.workspaceId), args.expectedRevision);
        const report = await service.autoFix(args.session, {
            sections: args.sections,
            expectedRevision: target.revision,
            ctx: service.newCtx(),
        });
        return {
            ...writeHeader(service, args.session),
            applied: report.result.applied,
            sectionsChanged: report.result.sectionsChanged,
            notices: report.result.notices,
            message: report.result.message,
            totalPrice: configurationListPrice(report.session.raw),
        };
    }, 'dcsc_auto_fix failed'));
}
//# sourceMappingURL=configurationTools.js.map