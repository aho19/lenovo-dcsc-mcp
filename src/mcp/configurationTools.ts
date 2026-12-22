import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  configurationRuleVersions,
  explainConfiguration,
} from '../app/configurationView.js';
import { featureSpecs, smartRecommendations, subTabRecommendations } from '../app/catalog.js';
import { applySelections } from '../app/launch.js';
import { assertWorkspaceRevision, linkedGroup } from '../app/serviceHelpers.js';
import { PAGE_BYTE_BUDGET, RESPONSE_BYTE_BUDGET } from '../config/constants.js';
import { configurationListPrice } from '../domain/pricing.js';
import { diffConfigurations } from '../model/diff.js';
import { resolveSection, searchFeatures } from '../model/index.js';
import {
  projectConfigurationErrors,
  projectFeatureDetail,
  projectOptions,
  projectResourceTrackers,
  projectSummary,
  projectTab,
  formatConstraints,
  summarizeRuleErrors,
} from '../model/project.js';
import { jsonBytes } from '../util/jsonBytes.js';
import type { DcscService } from './service.js';
import { requireSession, writeHeader } from './sessionTools.js';
import { guard } from './toolSupport.js';

const MAX_REPORTED_RULE_ERRORS = 5;

const expectedRevision = z.number().int().min(1).optional().describe('Workspace revision.');

export function registerConfigurationTools(server: McpServer, service: DcscService): void {

  server.registerTool(
    'dcsc_configuration_get',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: 'Read a configuration',
      description:
        'Reads one configuration: summary, options (search, tab or section; rows are grouped by the section id dcsc_configure takes), selected parts, feature detail (attributes, every section offering the part), rule errors, resource tracker (slot and bay occupancy), DCSC rule changes, recommendations or rule versions.',
      inputSchema: {
        session: z.string().optional().describe('Required except for view rules with ctoCode.'),
        ctoCode: z.string().optional().describe('rules: CTO code to inspect without a session.'),
        view: z.enum(['summary', 'options', 'selections', 'features', 'errors', 'resources', 'explain', 'recommendations', 'rules'])
          .optional().default('summary'),
        query: z.string().optional().describe('options: free text, e.g. "64gb rdimm" or a feature code.'),
        tab: z.string().optional().describe('options: tab title, e.g. "Processors".'),
        section: z.string().optional().describe('options: section id, name or title.'),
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
    },
    async (args) =>
      guard(async () => {
        if (args.view === 'rules' && !args.session) {
          if (!args.ctoCode) throw new Error('Pass session, or ctoCode for view rules.');
          return configurationRuleVersions(service, args.ctoCode, args.ruleTableCode);
        }
        if (!args.session) throw new Error('session is required.');
        const session = requireSession(service, args.session);
        const workspace = service.sessions.getWorkspace(session.workspaceId)!;
        const header = { revision: workspace.revision };
        const summary = () => projectSummary({
          sessionId: session.id,
          revision: workspace.revision,
          raw: session.raw,
          index: session.index,
          currency: session.locale.currency,
          country: session.locale.country,
        });
        const fetchSpecs = async (codes: string[]) => new Map(args.supply && codes.length > 0
          ? (await featureSpecs(service, { session: session.id, codes: [...new Set(codes)] })).features.map((spec) => [spec.code, spec]) : []);
        switch (args.view) {
          case 'summary':
            return summary();
          case 'selections':
          case 'options': {
            const filter = args.view === 'selections' ? 'selected' : args.filter;
            if (args.tab && !args.query && !args.section && args.offset === 0 && filter === 'all') {
              return projectTab({
                revision: workspace.revision, index: session.index, tab: args.tab, currency: session.locale.currency,
              });
            }
            const section = args.section && (resolveSection(session.index, args.section)?.id ?? args.section);
            const found = searchFeatures(session.index, {
              ...(args.query !== undefined ? { query: args.query } : {}),
              ...(args.tab !== undefined ? { tab: args.tab } : {}),
              ...(section !== undefined ? { section } : {}),
              filter,
              limit: args.limit,
              offset: args.offset,
            });
            const isMissingFromConfiguration = !found.matchedAllTerms &&
              !searchFeatures(session.index, { query: args.query, limit: 1 }).matchedAllTerms;
            const specs = await fetchSpecs(found.items.map((item) => item.code));
            const listed = projectOptions({
              sessionId: session.id,
              revision: workspace.revision,
              currency: session.locale.currency,
              items: found.items,
              total: found.total,
              offset: found.offset,
              limit: found.limit,
              index: session.index,
              ...(args.supply ? { supply: new Map([...specs].map(([code, spec]) => [code, spec.supply])) } : {}),
              ...(section !== undefined ? { section } : {}),
              ...(args.query !== undefined ? { query: args.query } : {}),
              ...(args.tab !== undefined ? { tab: args.tab } : {}),
              filter,
              ...(isMissingFromConfiguration ? { hint: `No option matches every search term. This configuration is in ${session.solution.solutionMode} mode and ` +
                'other solution modes offer different parts: dcsc_search kind products lists the modes of a product in availableIn, and dcsc_launch opens it with solutionMode.' } : {}),
            });
            return args.view === 'selections' ? { ...listed, totalPrice: configurationListPrice(session.raw) } : listed;
          }
          case 'features': {
            if (!args.codes) throw new Error('codes is required for view features.');
            const specs = await fetchSpecs(args.codes);
            const found = args.codes.map((code) => {
              const detail = projectFeatureDetail(session.index, session.raw, code);
              return detail || specs.has(code) ? { ...(args.supply ? { supply: 'unknown' } : {}), ...specs.get(code), ...detail } : { code, notFound: true };
            });
            const project = (count: number) => ({
              ...header,
              currency: session.locale.currency,
              features: found.slice(0, count),
              ...(count < found.length ? { next: { tool: 'dcsc_configuration_get', arguments: { session: session.id,
                view: 'features', codes: args.codes!.slice(count), supply: args.supply } } } : {}),
            });
            let count = found.length;
            while (count > 1 && jsonBytes(project(count)) > PAGE_BYTE_BUDGET) count--;
            return project(count);
          }
          case 'errors': {
            const errors = summarizeRuleErrors(projectConfigurationErrors(session.index));
            const project = (count: number) => ({
              ...header, total: errors.length, errors: errors.slice(args.offset, args.offset + count),
              ...(args.offset + count < errors.length ? { next: { tool: 'dcsc_configuration_get',
                arguments: { session: session.id, view: 'errors', offset: args.offset + count, limit: args.limit } } } : {}),
            });
            let count = Math.min(args.limit, Math.max(0, errors.length - args.offset));
            while (count > 1 && jsonBytes(project(count)) > PAGE_BYTE_BUDGET) count--;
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
      }, 'dcsc_configuration_get failed'),
  );

  server.registerTool(
    'dcsc_configure',
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      title: 'Change a configuration',
      description:
        'Applies option changes in one round trip and returns what DCSC refused, replaced or changed by itself (report autoChanges to the user), and remaining rule errors. Optionally sets the sales quantity, Guided/Expert mode or Auto-Correct for the workspace, or the AI Express / Full Mode switch.',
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
    },
    async (args) =>
      guard(async () => {
        const changes = args.changes ?? [];
        const wantsControls = args.validationMode !== undefined || args.autoCorrect !== undefined;
        if (changes.length === 0 && args.salesQuantity === undefined && !wantsControls && args.expressMode === undefined) {
          throw new Error('Provide changes, salesQuantity, validationMode, autoCorrect or expressMode.');
        }
        let session = requireSession(service, args.session);
        const workspace = service.sessions.getWorkspace(session.workspaceId)!;
        assertWorkspaceRevision(workspace, args.expectedRevision);
        const ctx = service.newCtx({ locale: session.locale, solution: session.solution });
        const extendedPrice = (target: { raw: Parameters<typeof configurationListPrice>[0] }): number | null => {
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
        let diffResult: Record<string, unknown> = {};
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
          const actualQuantity = (change: { section: string; code: string }): number => {
            const beforeSection = resolveSection(beforeIndex, change.section);
            const afterSection = beforeSection && updated.index.sections.find((section) =>
              section.name === beforeSection.name && section.tab === beforeSection.tab && section.subTab === beforeSection.subTab);
            if (!afterSection) return 0;
            return Math.max(0, ...updated.index.features.filter((feature) =>
              feature.section === afterSection.id && feature.code === change.code).map((feature) => feature.selectedQty));
          };
          const notApplied = changes.filter((change) => actualQuantity(change) !== change.quantity);
          const touched = diff.added.length > 0 || diff.removed.length > 0 || diff.replaced.length > 0 || diff.quantityChanged.length > 0;
          const isAuto = (part: { auto?: boolean }) => part.auto === true;
          const autoChanges = Object.fromEntries(Object.entries({
            added: diff.added.filter(isAuto), removed: diff.removed.filter(isAuto), quantityChanged: diff.quantityChanged.filter(isAuto),
          }).flatMap(([kind, parts]) => parts.length > 0 ? [[kind, parts.map(({ auto: _auto, ...part }) => part)]] : []));
          diffResult = {
            applied: notApplied.length === 0 && touched,
            ...(notApplied.length > 0 ? {
              notApplied: notApplied.map((change) => ({ ...change, actual: actualQuantity(change) })),
              note: 'DCSC rejected the changes in notApplied. Do not report them as configured.',
            } : {}),
            ...(diff.replaced.length > 0 ? { replaced: diff.replaced } : {}),
            ...(Object.keys(autoChanges).length > 0 ? { autoChanges } : {}),
            constraints: formatConstraints(diff.constraints),
          };
        }
        const current = service.sessions.getWorkspace(session.workspaceId)!;
        const group = linkedGroup(current, session.configurationId);
        const connectionsStale = current.serverState.connectionGraphInvalidation !== undefined;
        const priceAfter = extendedPrice(session);
        const totalPrice = configurationListPrice(session.raw);
        const ruleErrors = summarizeRuleErrors(projectConfigurationErrors(session.index));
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
        const withRuleErrors = (reported: number) => ({
          ...response,
          ruleErrorCount: ruleErrors.length,
          ...(ruleErrors.length > 0 ? { ruleErrors: ruleErrors.slice(0, reported),
            next: { tool: 'dcsc_configuration_get', arguments: { session: session.id, view: 'errors' } } } : {}),
        });
        // The change is already applied, so its response must not fail over the size of the error report.
        for (let reported = Math.min(ruleErrors.length, MAX_REPORTED_RULE_ERRORS); reported >= 0; reported--) {
          const result = withRuleErrors(reported);
          if (jsonBytes(result) <= RESPONSE_BYTE_BUDGET) return result;
        }
        return response;
      }, 'dcsc_configure failed'),
  );

  server.registerTool(
    'dcsc_auto_fix',
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: 'Auto-fix rule errors',
      description: 'Resolves rule validation errors for eligible hardware CTO sections, as the website Auto-fix button does.',
      inputSchema: {
        session: z.string(),
        sections: z.array(z.string()).optional().describe('Section character names to fix, e.g. ["PROCESSOR"]. Defaults to all candidates.'),
        expectedRevision,
      },
    },
    async (args) =>
      guard(async () => {
        const target = requireSession(service, args.session);
        assertWorkspaceRevision(service.sessions.getWorkspace(target.workspaceId)!, args.expectedRevision);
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
      }, 'dcsc_auto_fix failed'),
  );
}
