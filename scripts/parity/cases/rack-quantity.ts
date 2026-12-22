/** Summary rack Quantity on the website against dcsc_rack_edit action quantity: export form, XML lines, totals and both reimports. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { captureBrowserExport, readGrandTotal } from '../exportUi.js';
import { normalizers, type Harness, type Json, type ParityCase } from '../harness.js';
import { ONE_RACK_XML, rows, SUMMARY_ROUTE } from '../rackUi.js';
import { array, importInBrowser, object } from '../softwareSummaryUi.js';

const QUANTITY = 16;
const text = (value: unknown) => value === undefined || value === null ? '' : String(value);
const byJson = (left: unknown, right: unknown) => JSON.stringify(left).localeCompare(JSON.stringify(right));

/** Rack-clone facts of an export form, with ids replaced by product codes so two runs compare. */
function formFacts(fields: Record<string, string> | Json) {
  const data = object(JSON.parse(text(object(fields)['data']) || '{}'));
  const floor = object(data['floorInformation']);
  const cells = rows(floor['floorGrid']).filter(cell => cell['type'] === 'rack');
  const codes = new Map<string, string>();
  for (const cell of cells) {
    codes.set(text(cell['id']), text(cell['sliceCtoCode']));
    for (const item of rows(cell['items'])) codes.set(text(item['id']), text(item['code']));
  }
  const source = cells.filter(cell => cell['id'] === cell['sourceId']);
  const clones = cells.filter(cell => cell['id'] !== cell['sourceId']);
  const mapping = (value: unknown) => Object.entries(object(value)).map(([id, entry]) => {
    const row = object(entry);
    return { code: codes.get(id), type: row['type'], sourceIsOriginal: source.some(cell => cell['id'] === row['sourceId'] ||
      rows(cell['items']).some(item => item['id'] === row['sourceId'])), rootIsClone: clones.some(cell => cell['id'] === row['rootRackId']) };
  }).sort(byJson);
  const workspace = object(data['workspace']);
  return {
    rackCells: cells.length,
    cloneCells: clones.map(cell => ({ code: cell['sliceCtoCode'], sourceIsRack: source.some(rack => rack['id'] === cell['sourceId']),
      size: cell['size'], items: rows(cell['items']).map(item => ({ code: item['code'], position: item['position'], size: item['size'], type: item['type'] })) })).sort(byJson),
    cloneIdsUnique: new Set(clones.flatMap(cell => [cell['id'], ...rows(cell['items']).map(item => item['id'])])).size ===
      clones.reduce((sum, cell) => sum + 1 + rows(cell['items']).length, 0),
    floorMapping: mapping(floor['cloneRackMapping']),
    workspaceMapping: mapping(workspace['cloneRackMapping']),
    floorItemRacks: rows(workspace['floorItems']).filter(item => object(item['rackItem'])['type'] === 'rack').length,
    rackArea: rows(workspace['rackArea']).map(rack => ({ quantity: rack['quantity'], children: rows(rack['children']).length })),
    configurations: rows(data['configurations']).length,
  };
}

/** XML product lines by code and type: count, summed quantity and unit price. */
function xmlLines(xml: string) {
  const result: Record<string, { lines: number; quantity: number; unitPrice: number | null }> = {};
  for (const line of normalizers.cfxml(xml)) {
    const key = `${line.type}:${line.code}`;
    const current = result[key] ?? { lines: 0, quantity: 0, unitPrice: line.unitPrice };
    result[key] = { lines: current.lines + 1, quantity: current.quantity + line.quantity, unitPrice: current.unitPrice };
  }
  return result;
}

/** Rack clones the import response returned, by source. */
function importedClones(envelope: Json) {
  const cells = rows(object(envelope['floorInformation'])['floorGrid']).filter(cell => cell['type'] === 'rack');
  return { racks: rows(object(envelope['workspace'])['rackArea']).length, clones: cells.filter(cell => cell['id'] !== cell['sourceId']).length };
}

const findNumber = (value: unknown, key: string): number | undefined => {
  if (Array.isArray(value)) for (const entry of value) { const found = findNumber(entry, key); if (found !== undefined) return found; }
  if (value && typeof value === 'object') {
    const row = value as Json;
    if (typeof row[key] === 'number') return row[key] as number;
    for (const entry of Object.values(row)) { const found = findNumber(entry, key); if (found !== undefined) return found; }
  }
  return undefined;
};

export default {
  id: 'rack-quantity',
  tags: ['rack', 'export', 'import', 'quantity'],
  mode: 'in-process',
  async run(h: Harness) {
    const { mcp, step, compare } = h;

    const web = await step('website-rack-quantity', async () => {
      const page = await h.web.newPage();
      const { total: before } = await importInBrowser(page, ONE_RACK_XML, SUMMARY_ROUTE);
      const input = page.locator('input[id^=outOfRackCloneModal]').first();
      await input.click();
      await input.fill(String(QUANTITY));
      await input.press('Tab');
      await page.waitForTimeout(8_000);
      const total = await readGrandTotal(page);
      compare('website-total-is-rack-multiple', Math.round(before * QUANTITY * 100) / 100, total);
      const exported = await captureBrowserExport(page, h.out, 'website-rack-quantity');
      return { before, total, form: exported.form, xml: exported.xml, xmlPath: exported.xmlPath };
    });

    const mcpRun = await step('mcp-rack-quantity', async () => {
      const imported = await mcp.call('dcsc_import', { content: readFileSync(ONE_RACK_XML, 'utf8'), solutionMode: 'General Purpose' });
      const workspace = String(imported['session']);
      const saved = mcp.persistedWorkspaces().find(entry => entry['id'] === workspace)!;
      const rackId = text(rows(saved['rackArea'])[0]?.['id']);
      assert(rackId, 'MCP import placed no rack.');
      const set = await mcp.call('dcsc_rack_edit', { session: workspace, action: 'quantity', rackId, quantity: QUANTITY });
      compare('mcp-rack-group-price', web.total, set['rackGroupListPrice']);
      const view = await mcp.call('dcsc_workspace_get', { session: workspace });
      compare('mcp-summary-total', web.total, findNumber(view, 'totalPrice'));
      const exported = await mcp.call('dcsc_export', { kind: 'reports', session: workspace, scope: 'workspace', fileName: 'mcp-rack-quantity', fileTypes: ['XML', 'QUOTE'] });
      const form = mcp.requests.filter(request => request.path.endsWith('/export_zip')).at(-1);
      assert(form?.body?.kind === 'form', 'MCP export did not post an /export_zip form.');
      return { workspace, rackId, form: form.body.fields, xmlPath: String(exported['xml']) };
    });

    compare('export-form-rack-clones', formFacts(web.form.fields), formFacts(mcpRun.form));
    compare('export-xml-lines', xmlLines(web.xml), xmlLines(readFileSync(mcpRun.xmlPath, 'utf8')));

    await step('website-reimports-mcp-xml', async () => {
      const page = await h.web.newPage();
      const { response, total } = await importInBrowser(page, mcpRun.xmlPath, SUMMARY_ROUTE);
      compare('website-reimport-total', web.total, total);
      compare('website-reimport-clones', { racks: 1, clones: QUANTITY - 1 }, importedClones(object(array(response)[0])));
    });

    await step('mcp-reimports-website-xml', async () => {
      const imported = await mcp.call('dcsc_import', { filePath: web.xmlPath, solutionMode: 'General Purpose' });
      const view = await mcp.call('dcsc_workspace_get', { session: String(imported['session']) });
      compare('mcp-reimport-total', web.total, findNumber(view, 'totalPrice'));
      const saved = mcp.persistedWorkspaces().find(entry => entry['id'] === imported['session'])!;
      compare('mcp-reimport-clones', QUANTITY - 1, array(object(saved['serverState'])['rackQuantityClones']).length);
    });

    await step('mcp-quantity-back-to-one', async () => {
      await mcp.call('dcsc_rack_edit', { session: mcpRun.workspace, action: 'quantity', rackId: mcpRun.rackId, quantity: 1 });
      const view = await mcp.call('dcsc_workspace_get', { session: mcpRun.workspace });
      compare('mcp-total-after-reset', web.before, findNumber(view, 'totalPrice'));
    });
  },
} satisfies ParityCase;
