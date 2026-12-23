import { z } from 'zod';
import { verifyMandatorySoftware } from '../app/validation.js';
import { guard } from './toolSupport.js';
import { objectOrEmpty } from '../util/coerce.js';
import { PAGE_BYTE_BUDGET } from '../config/constants.js';
import { readableRuleText } from '../model/project.js';
import { jsonBytes } from '../util/jsonBytes.js';
function clipText(value, limit) {
    const characters = [...value];
    return characters.length <= limit
        ? { value, truncated: false }
        : { value: `${characters.slice(0, limit).join('')}…`, truncated: true };
}
function messagePreview(value) {
    const source = objectOrEmpty(value);
    const message = typeof source['message'] === 'string' ? source.message : '';
    const clip = (candidate, limit) => {
        if (typeof candidate !== 'string')
            return candidate;
        return clipText(candidate, limit).value;
    };
    const clippedMessage = clipText(message, 280);
    return {
        ...Object.fromEntries(['severity', 'code', 'section', 'configurationId', 'similar']
            .filter(key => source[key] !== undefined).map(key => [key, clip(source[key], 160)])),
        message: clippedMessage.value,
        ...(clippedMessage.truncated ? { messageTruncated: true } : {}),
    };
}
const WARNING_PREVIEW_CHARACTERS = 500;
const MAX_PREVIEWED = 100;
const SEVERITIES = ['error', 'warning'];
const RULE_TABLE = /^Variant Table \S+?:/;
/** Errors first, without DCSC's progress lines; one entry per rule table, which DCSC repeats for every combination it tried. */
export function listFindings(messages) {
    const findings = new Map();
    for (const severity of SEVERITIES) {
        for (const { sourcePath: _sourcePath, ...entry } of messages.filter(candidate => candidate.severity === severity)) {
            const finding = { ...entry, message: readableRuleText(entry.message) };
            const key = JSON.stringify([finding['configurationId'], RULE_TABLE.exec(entry.message)?.[0] ?? finding]);
            const prior = findings.get(key);
            if (prior)
                prior['similar'] = Number(prior['similar'] ?? 0) + 1;
            else
                findings.set(key, finding);
        }
    }
    return [...findings.values()];
}
/** Keeps ordinary validation results intact; an oversized one previews its messages and pages the rest from the saved job. */
export function projectValidationToolResult(full, options) {
    if (jsonBytes(full) <= PAGE_BYTE_BUDGET)
        return full;
    const inspect = (path) => ({
        tool: 'dcsc_workspace_get',
        arguments: { session: options.session, view: 'validation', jobId: options.jobId, path, offset: 0, limit: 20 },
    });
    const { messages, localDiagnostics, warning, ...rest } = full;
    const paths = { messages: ['report', 'messages'], localDiagnostics: ['projection', 'localDiagnostics'] };
    const lists = Object.entries({ messages, localDiagnostics }).filter((entry) => Array.isArray(entry[1]));
    const clippedWarning = typeof warning === 'string' ? clipText(warning, WARNING_PREVIEW_CHARACTERS) : undefined;
    const project = (previewed, base) => ({
        ...base,
        ...(clippedWarning ? { warning: clippedWarning.value } : {}),
        ...(previewed > 0 ? Object.fromEntries(lists.map(([name, list]) => [name, list.slice(0, previewed).map(messagePreview)])) : {}),
        compacted: true,
        pages: {
            savedJob: { inspect: inspect([]) },
            ...Object.fromEntries(lists.map(([name]) => [name, { inspect: inspect(paths[name]) }])),
            ...(clippedWarning?.truncated ? { warning: { total: [...String(warning)].length, inspect: inspect(['error', 'message']) } } : {}),
        },
    });
    for (let previewed = Math.min(MAX_PREVIEWED, Math.max(0, ...lists.map(([, list]) => list.length))); previewed >= 0; previewed--) {
        const compact = project(previewed, rest);
        if (jsonBytes(compact) <= PAGE_BYTE_BUDGET)
            return compact;
    }
    const { revision, isValid, status, jobId, stale, freshValidationRequired, counts } = full;
    return project(0, { revision, isValid, status, jobId, stale, freshValidationRequired, counts, contextOmitted: true });
}
export function registerValidationTools(server, service) {
    server.registerTool('dcsc_validate', {
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        title: 'Validate for manufacturing',
        description: 'Runs DCSC manufacturing validation on a configuration or workspace and saves the job. Optionally also checks mandatory OS and hypervisor selections.',
        inputSchema: {
            session: z.string(),
            deadlineMs: z.number().int().min(1000).max(300000).optional().describe('Total validation deadline, at most five minutes.'),
            includeMandatorySoftware: z.boolean().optional().describe('Also verify mandatory software (configuration handles only).'),
        },
    }, async (args) => guard(async () => {
        const session = service.sessions.get(args.session);
        const ws = service.sessions.getWorkspace(args.session);
        if (!session && !ws)
            throw new Error(`No such session/workspace: ${args.session}`);
        const ctx = service.newCtx({
            locale: session?.locale ?? ws.locale,
            solution: session?.solution ?? ws.solution,
        });
        const report = await service.validate(args.session, ctx, { deadlineMs: args.deadlineMs });
        const mandatory = args.includeMandatorySoftware
            ? await verifyMandatorySoftware(service, args.session, ctx) : undefined;
        const workspace = service.sessions.resolveHandle(args.session)?.workspace;
        const messages = listFindings(report.messages);
        const localDiagnostics = listFindings(report.localDiagnostics);
        const counts = Object.fromEntries(Object.entries({ error: report.errorCount, warning: report.warningCount, info: report.infoCount,
            localError: report.localErrorCount, localWarning: report.localWarningCount, localInfo: report.localInfoCount })
            .filter(([, count]) => (count ?? 0) > 0));
        const breached = report.headroom.filter((entry) => entry.breached.length > 0)
            .map(({ configuration, breached: names }) => ({ configuration, breached: names }));
        const result = {
            revision: workspace?.revision,
            isValid: report.isValid,
            status: report.status,
            jobId: report.jobId,
            ...(report.validatedRevision !== workspace?.revision ? { validatedRevision: report.validatedRevision } : {}),
            ...(report.stale ? { stale: true } : {}),
            ...(report.freshValidationRequired ? { freshValidationRequired: true } : {}),
            covers: report.validatedScope.covers,
            ...(Object.keys(counts).length > 0 ? { counts } : {}),
            ...(messages.length > 0 ? { messages } : {}),
            ...(localDiagnostics.length > 0 ? { localDiagnostics } : {}),
            ...(breached.length > 0 ? { breached } : {}),
            ...(report.rackDataOmitted ? { rackDataOmitted: true } : {}),
            ...(report.warning !== undefined ? { warning: report.warning } : {}),
            ...(mandatory ? { mandatorySoftware: { ok: mandatory.status, message: mandatory.message,
                    tabs: mandatory.tabs.map(tab => tab.description) } } : {}),
            next: report.isValid
                ? 'dcsc_export for deliverables.'
                : report.freshValidationRequired
                    ? 'Run dcsc_validate again for a fresh validation job.'
                    : 'Fix localDiagnostics errors first (they name the parts), then messages, and validate again.',
        };
        return projectValidationToolResult(result, { session: args.session, jobId: report.jobId });
    }, 'dcsc_validate failed'));
}
//# sourceMappingURL=validationTools.js.map