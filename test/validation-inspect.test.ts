import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigSchema } from '../src/config/schema.js';
import { reduceConfiguration } from '../src/domain/reduce.js';
import { DcscService } from '../src/mcp/service.js';
import { registerTools } from '../src/mcp/tools.js';
import { listFindings, projectValidationToolResult } from '../src/mcp/validationTools.js';
import { registerSessionTools } from '../src/mcp/sessionTools.js';
import { projectJsonPage } from '../src/model/pagedJson.js';
import type { RawConfiguration } from '../src/model/types.js';

const services: DcscService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map(service => service.close())); });
function setup() {
  const service = new DcscService(ConfigSchema.parse({ files: { persistSessions: false }, logLevel: 'silent' }));
  services.push(service);
  const raw: RawConfiguration = { code: 'NODE', sliceCtoCode: 'NODE', quantity: 1, totalPrice: 100, tabs: [] };
  const solution = { solutionMode: 'General Purpose', masterSlices: ['GP'] };
  const session = service.sessions.create({ locale: service.locale, solution, mode: 'cto', raw,
    configurationId: 'US__node', reduced: reduceConfiguration(raw, 'US__node'), primed: true });
  const send = vi.spyOn(service.http, 'send').mockImplementation(async request => ({
    raw: request.path.endsWith('/result') ? ['finish'] : [{ buildEntityNumber: 'BUILD', uuid: 'job' }],
  }) as never);
  return { service, session, send };
}

describe('saved validation inspection', () => {
  it('persists target scope, recomputes hash/revision staleness and never repeats retrieval', async () => {
    const { service, session, send } = setup();
    const report = await service.validate(session.id, service.newCtx());
    expect(report.isValid).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    let job = service.validationJobs(session.workspaceId)[0]!;
    expect(job.target).toEqual({ handle: session.id, scope: 'configuration' });
    expect(job.isValid).toBe(true);
    expect(job.stale).toBe(false);
    expect(job.projection).toMatchObject({
      rackDataOmitted: false,
      validatedScope: { scope: 'configuration', configurations: 1 },
      localDiagnostics: [],
      headroom: [expect.objectContaining({ productCode: 'NODE' })],
    });
    await service.sessions.transact(session.workspaceId, {}, draft => { draft.label = 'unchanged configuration'; });
    expect(service.validationJobs(session.id)[0]!.stale).toBe(false);
    await service.setQuantity(session, 2);
    job = service.validationJobs(session.id)[0]!;
    expect(job.isValid).toBe(false);
    expect(job.stale).toBe(true);
    expect(job.freshValidationRequired).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not trust an older job whose validated scope was never stored', async () => {
    const { service, session, send } = setup();
    await service.validate(session.id, service.newCtx());
    const jobs = service.sessions.getWorkspace(session.id)!.serverState.validationJobs as Record<string, unknown>[];
    delete jobs[0]!.target;
    expect(service.validationJobs(session.id)[0]).toMatchObject({ isValid: false, stale: true, freshValidationRequired: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('publishes the terminal projection atomically and samples freshness after a queued edit', async () => {
    const { service, session, send } = setup();
    let enteredResult!: () => void;
    let releaseResult!: () => void;
    const resultStarted = new Promise<void>(resolve => { enteredResult = resolve; });
    const resultBlocked = new Promise<void>(resolve => { releaseResult = resolve; });
    send.mockImplementation(async request => {
      if (!request.path.endsWith('/result')) {
        return { raw: [{ buildEntityNumber: 'BUILD', uuid: 'job' }] } as never;
      }
      enteredResult();
      await resultBlocked;
      return { raw: ['finish'] } as never;
    });

    const validating = service.validate(session.id, service.newCtx());
    await resultStarted;
    await service.setQuantity(session, 2);
    releaseResult();

    const report = await validating;
    expect(report).toMatchObject({
      status: 'unavailable', isValid: false, stale: true, freshValidationRequired: true,
      warning: 'Configuration changed during validation; validate the current revision again.',
    });
    const saved = service.validationJobs(session.id)[0]!;
    expect(saved).toMatchObject({
      terminal: true,
      projection: {
        rackDataOmitted: false,
        validatedScope: { scope: 'configuration', configurations: 1 },
        localDiagnostics: [],
      },
      stale: true,
      isValid: false,
      currentStatus: 'unavailable',
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('offers executable list/detail continuations and rejects foreign job IDs', async () => {
    const { service, session, send } = setup();
    await service.validate(session.id, service.newCtx());
    type Reply = { isError?: boolean; content: Array<{ text: string }> };
    let handler!: (args: { session: string; view: string; jobId?: string; path: string[]; offset: number; limit: number }) => Promise<Reply>;
    registerSessionTools({ registerTool(name: string, _config: unknown, fn: typeof handler) { if (name === 'dcsc_workspace_get') handler = fn; } } as unknown as McpServer, service);
    const args = { session: session.workspaceId, view: 'validation', path: [], offset: 0, limit: 20 };
    const list = JSON.parse((await handler(args)).content[0]!.text);
    const next = list.items[0].value.next;
    expect(next.tool).toBe('dcsc_workspace_get');
    const detail = await handler({ ...args, ...next.arguments });
    expect(detail.isError).not.toBe(true);
    expect(Buffer.byteLength(detail.content[0]!.text)).toBeLessThan(8000);
    expect((await handler({ ...args, jobId: 'foreign' })).isError).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('bounded validation result projection', () => {
  it('counts local info messages without listing them', async () => {
    const { service, session } = setup();
    session.raw.expansionMessages = Array.from({ length: 30 }, (_, index) => ({
      type: 'info',
      message: `Informational local diagnostic ${index}: ${'captured context '.repeat(40)}`,
    }));
    type Reply = { isError?: boolean; content: Array<{ text: string }> };
    type Handler = (args: { session: string; deadlineMs?: number }) => Promise<Reply>;
    let handler: Handler | undefined;
    registerTools({ registerTool(name: string, _definition: unknown, callback: Handler) {
      if (name === 'dcsc_validate') handler = callback;
    } } as unknown as McpServer, service);
    if (!handler) throw new Error('dcsc_validate was not registered');

    const reply = await handler({ session: session.id });
    expect(reply.isError).not.toBe(true);
    expect(Buffer.byteLength(reply.content[0]!.text)).toBeLessThan(8_000);
    expect(JSON.parse(reply.content[0]!.text)).toMatchObject({
      status: 'valid',
      isValid: true,
      counts: { localInfo: 30 },
    });
    expect(reply.content[0]!.text).not.toContain('Informational local diagnostic');
  });

  it('keeps a complete small result unchanged', () => {
    const full = {
      status: 'valid', isValid: true, jobId: 'job', payloadSha256: 'a'.repeat(64),
      messages: [], localDiagnostics: [], headroom: [],
    };
    expect(projectValidationToolResult(full, { session: 'ws', jobId: 'job' })).toBe(full);
  });

  it('lists errors before warnings, drops progress lines and folds the combinations of one rule table', () => {
    const findings = listFindings([
      { severity: 'info', message: 'Slot Adapter Check Start=====' },
      { severity: 'warning', message: 'Efficiency mode', sourcePath: '$.tabs[0]' },
      { severity: 'error', message: 'Variant Table B1-7D9C-RISER_W.2: when BLKB Quantity is 0' },
      { severity: 'error', message: 'Variant Table B1-7D9C-RISER_W.2: when BLKF Quantity is 0' },
      { severity: 'error', message: 'If 1x ##All PCIe Cards(REMOVETAG:GR_X8)## is selected, a riser is required: <br/>' },
      { severity: 'error', configurationId: 'B', message: 'Variant Table B1-7D9C-RISER_W.2: when BLKF Quantity is <= 2 and >= 1' },
    ]);
    expect(findings).toEqual([
      { severity: 'error', message: 'Variant Table B1-7D9C-RISER_W.2: when BLKB Quantity is 0', similar: 1 },
      { severity: 'error', message: 'If 1x All PCIe Cards is selected, a riser is required:' },
      { severity: 'error', configurationId: 'B', message: 'Variant Table B1-7D9C-RISER_W.2: when BLKF Quantity is <= 2 and >= 1' },
      { severity: 'warning', message: 'Efficiency mode' },
    ]);
  });

  const job = { session: 'ws', jobId: 'job' };
  const inspect = (path: string[]) => ({ tool: 'dcsc_workspace_get', arguments: {
    session: 'ws', view: 'validation', jobId: 'job', path, offset: 0, limit: 20 } });

  it('previews an oversized invalid verdict and points to every message in the saved job', () => {
    const messages = Array.from({ length: 21 }, (_, index) => ({ severity: 'error', code: `B923-${index}`,
      message: index === 0 ? `Derive Table B923: ${'😀缺少处理器 '.repeat(500)}` : `Rule ${index} failed: ${'evidence '.repeat(45)}` }));
    const localDiagnostics = Array.from({ length: 7 }, (_, index) => ({ severity: 'warning',
      message: `Local configuration diagnostic ${index}: ${'detail '.repeat(55)}` }));
    const full = { isValid: false, status: 'invalid', jobId: 'job', counts: { error: 21, localWarning: 7 },
      messages, localDiagnostics, breached: [{ configuration: 'sess', breached: ['Slots'] }] };

    const compact = projectValidationToolResult(full, job);
    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(8_000);
    expect(compact).toMatchObject({ isValid: false, status: 'invalid', counts: { error: 21, localWarning: 7 },
      breached: full.breached, compacted: true, pages: {
        messages: { inspect: inspect(['report', 'messages']) },
        localDiagnostics: { inspect: inspect(['projection', 'localDiagnostics']) },
      } });
    const previews = compact['messages'] as Array<{ code: string; message: string }>;
    expect(previews.slice(0, 3).map(entry => entry.code)).toEqual(['B923-0', 'B923-1', 'B923-2']);
    expect(previews.length).toBeGreaterThan(5);
    expect([...previews[0]!.message].length).toBeLessThanOrEqual(281);
  });

  it('previews an oversized warning and points to its saved text', () => {
    const warning = `DCSC validation is unavailable: ${'公開された詳細 '.repeat(900)}`;
    const compact = projectValidationToolResult({ isValid: false, status: 'unavailable', jobId: 'job', freshValidationRequired: true, warning }, job);
    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(8_000);
    expect(compact).toMatchObject({ status: 'unavailable', freshValidationRequired: true, compacted: true,
      pages: { warning: { total: [...warning].length, inspect: inspect(['error', 'message']) } } });
  });

  it('keeps the verdict when the context alone is oversized', () => {
    const compact = projectValidationToolResult({ revision: 9, isValid: false, status: 'invalid', jobId: 'job',
      counts: { error: 23 }, breached: 'x'.repeat(20_000) }, job);
    expect(compact).toMatchObject({ revision: 9, isValid: false, status: 'invalid', counts: { error: 23 }, contextOmitted: true });
    expect(compact).not.toHaveProperty('breached');
  });
});

describe('bounded report navigation', () => {
  it('enumerates more than forty messages without losing long report fields', () => {
    const source = { messages: Array.from({ length: 83 }, (_, index) => ({ code: `E${index}`, text: 'message '.repeat(50) })),
      explanation: '😀'.repeat(5000) };
    const options = { tool: 'inspect', arguments: { session: 'ws' }, path: ['messages'], offset: 0, limit: 50 };
    const codes: string[] = [];
    for (;;) {
      const page = projectJsonPage(source, options) as { items: Array<{ value: { code: string } }>; next?: { arguments: typeof options }; };
      expect(Buffer.byteLength(JSON.stringify(page, null, 2))).toBeLessThan(8000);
      codes.push(...page.items.map(item => item.value.code));
      if (!page.next) break;
      options.offset = page.next.arguments.offset;
    }
    expect(codes).toEqual(source.messages.map(message => message.code));
    let text = '';
    for (let offset = 0; offset < source.explanation.length; offset += 1000) {
      const page = projectJsonPage(source, { ...options, path: ['explanation'], offset });
      text += page.text;
      expect(Buffer.byteLength(JSON.stringify(page, null, 2))).toBeLessThan(8000);
    }
    expect(text).toBe(source.explanation);
    expect(() => projectJsonPage(source, { ...options, path: ['__proto__'] })).toThrow('Unknown report path');
  });

  it('uses useful chunks when a collection page links to a large string', () => {
    const source = { messages: ['😀'.repeat(5_000)] };
    const collection = projectJsonPage(source, {
      tool: 'inspect', arguments: { session: 'ws' }, path: ['messages'], offset: 0, limit: 20,
    }) as { items: Array<{ next: { arguments: { path: string[]; limit: number } } }> };
    expect(collection.items[0]!.next.arguments).toMatchObject({
      path: ['messages', '0'], limit: 20,
    });
    const first = projectJsonPage(source, {
      tool: 'inspect', arguments: { session: 'ws' }, ...collection.items[0]!.next.arguments, offset: 0,
    });
    expect((first['text'] as string).length).toBe(1000);
    expect(Buffer.byteLength(JSON.stringify(first, null, 2))).toBeLessThan(7_500);
  });
});
