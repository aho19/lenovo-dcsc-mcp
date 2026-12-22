/**
 * End-to-end MCP smoke test.
 *
 * Spawns the built server over stdio and drives it exactly as an LLM client
 * would: find -> launch -> browse tab -> list section -> feature detail -> BOM.
 * Asserts each result is small enough to be usable in a model's context.
 *
 * Run with: npx tsx scripts/mcp-smoke.ts
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';
import { isolatedChildEnv } from './lib/isolated-runtime.js';

interface TextContent {
  type: string;
  text?: string;
}

function extract(result: unknown): { json: unknown; bytes: number; isError: boolean } {
  const r = result as { content?: TextContent[]; isError?: boolean };
  const text = r.content?.find((c) => c.type === 'text')?.text ?? '';
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    /* leave as text */
  }
  return { json, bytes: Buffer.byteLength(text, 'utf8'), isError: r.isError === true };
}

async function main(): Promise<void> {
  const transport = new StdioClientTransport({
    command: 'node',
    args: ['dist/mcp/server.js'],
    env: isolatedChildEnv({ DCSC_LOG_LEVEL: 'error' }),
  });

  const client = new Client({ name: 'smoke', version: '1.0.0' });
  await client.connect(transport);
  try {

  const tools = await client.listTools();
  console.log(`Tools registered (${tools.tools.length}):`);
  for (const t of tools.tools) console.log(`  - ${t.name}`);

  const call = async (name: string, args: Record<string, unknown>) => {
    const started = Date.now();
    const res = extract(await client.callTool({ name, arguments: args }));
    const ms = Date.now() - started;
    console.log(`\n== ${name}(${JSON.stringify(args)}) -> ${res.bytes}B in ${ms}ms`);
    assert(res.bytes <= 7_500, `${name} returned ${res.bytes} bytes, above the 7,500-byte response budget.`);
    if (res.isError) {
      console.log('   ERROR:', JSON.stringify(res.json));
      throw new Error(`${name} failed`);
    }
    return res;
  };

  // 1. find
  const find = await call('dcsc_search', { kind: 'products', query: 'SR630 V3', type: 'CTO', limit: 3 });
  const products = (find.json as { products: Array<{ code: string; description: string }> })
    .products;
  console.log(products.map((p) => `   ${p.code}  ${p.description}`).join('\n'));

  const code = products[0]?.code;
  if (!code) throw new Error('no product found');

  // 2. launch
  const launched = await call('dcsc_launch', { productCode: code });
  const summary = launched.json as {
    session: string;
    totalPrice: number;
    currency: string;
    tabs: string[];
    constraints: Record<string, string>;
  };
  const session = summary.session;
  console.log(`   session=${session} total=${summary.totalPrice} ${summary.currency}`);
  console.log(`   tabs: ${summary.tabs.join(', ')}`);
  console.log(`   constraints: ${Object.keys(summary.constraints).length}`);

  // 3. tab view (L1)
  const tab = await call('dcsc_configuration_get', { session, view: 'options', tab: 'Processors' });
  const tabView = { sections: Object.entries((tab.json as {
    sections: Record<string, { title: string; options: number; selected?: unknown[] }> }).sections).map(([id, section]) => ({ id, ...section })) };
  for (const s of tabView.sections.slice(0, 5)) {
    console.log(`   ${s.id}  "${s.title}"  ${s.options} options, ${s.selected?.length ?? 0} selected`);
  }

  // 4. section view (L2)
  const target = tabView.sections.find((s) => s.options > 3) ?? tabView.sections[0];
  assert(target, 'The selected product exposes no option section.');
  const opts = await call('dcsc_configuration_get', { session, view: 'options', section: target.id, limit: 5 });
  const optionsOf = (reply: { json: unknown }) => Object.values((reply.json as {
    options: Record<string, Array<{ code: string; desc: string; price: number; delta?: number; sel?: number }>> }).options).flat();
  const view = { options: optionsOf(opts) };
  console.log(`   total ${(opts.json as { total: number }).total}`);
  for (const o of view.options) {
    console.log(
      `   ${o.code.padEnd(6)} ${o.sel ? `x${o.sel} ` : '   '} ${String(o.delta ?? o.price).padStart(10)}  ${o.desc.slice(0, 60)}`,
    );
  }

  // 5. feature detail (L3)
  const first = view.options[0];
  assert(first, `Section ${target.id} returned no options.`);
  const detail = await call('dcsc_configuration_get', { session, view: 'features', codes: [first.code] });
  const d = detail.json as { features: Array<{ code: string; attributes?: unknown }> };
  assert.equal(d.features[0]?.code, first.code, `Feature detail for ${first.code} is missing.`);
  console.log(`   attributes: ${JSON.stringify(d.features[0]?.attributes ?? {})}`);

  // 6. cross-tab search
  const search = await call('dcsc_configuration_get', { session, view: 'options', query: '64GB', limit: 5 });
  const found = { options: optionsOf(search) };
  console.log(`   ${(search.json as { total: number }).total} matches for "64GB"`);
  for (const o of found.options.slice(0, 3)) console.log(`   ${o.code}  ${o.desc.slice(0, 60)}`);

  // 7. BOM
  const bom = await call('dcsc_configuration_get', { session, view: 'selections' });
  const b = bom.json as {
    totalPrice: number;
    selections: Array<{ tab: string; items: unknown[] }>;
  };
  console.log(`   total=${b.totalPrice}`);
  for (const sel of b.selections) console.log(`   ${sel.tab}: ${sel.items.length} parts`);

  // 8. health
  const health = await call('dcsc_session_list', { view: 'health' });
  const h = health.json as { breaker: string; wafStrikes: number; openSessions: number };
  console.log(`   breaker=${h.breaker} wafStrikes=${h.wafStrikes} sessions=${h.openSessions}`);

  // 9. mutate
  const beforePrice = (bom.json as { totalPrice: number }).totalPrice;
  const cpuSection = tabView.sections.find((s) => s.title.toLowerCase().includes('processor'));
  assert(cpuSection, 'The selected product exposes no processor section.');
  const cpuOpts = await call('dcsc_configuration_get', {
    session,
    view: 'options',
    section: cpuSection.id,
    limit: 3,
  });
  const pick = optionsOf(cpuOpts).find((o) => !o.sel);
  assert(pick, 'The processor section has no unselected option for the mutation smoke step.');
  const changed = await call('dcsc_configure', {
    session,
    changes: [{ section: 'PROCESSOR', code: pick.code, quantity: 1 }],
  });
  const changedResult = changed.json as {
    applied: boolean;
    totalPrice: number;
    priceChange: number;
    replaced?: Array<{ from: string; to: string; section: string }>;
    autoChanges?: Record<string, unknown[]>;
    constraints: Record<string, string>;
  };
  console.log(`   price ${beforePrice} -> ${changedResult.totalPrice} (change ${changedResult.priceChange})`);
  console.log(`   replaced: ${changedResult.replaced?.map((r) => `${r.from}->${r.to} in ${r.section}`).join(', ') ?? '(none)'}`);
  console.log(`   autoChanges: ${JSON.stringify(changedResult.autoChanges ?? {})}`);
  console.log(`   constraints: ${JSON.stringify(changedResult.constraints)}`);
  assert(changedResult.applied, `The mutation response did not accept processor ${pick.code}.`);
  if (changedResult.priceChange === 0) console.log('   WARNING: price did not move');

  // 10. export
  const exported = await call('dcsc_export', { session, fileName: 'mcp-e2e' });
  const e = exported.json as {
    zipPath: string;
    bytes: number;
    members: Array<{ name: string; bytes: number }>;
    xml?: string;
    warnings: string[];
  };
  assert(e.bytes > 0 && e.members.length > 0, 'MCP export returned an empty ZIP.');
  assert(e.xml, 'MCP export returned no XML member.');
  console.log(`   zip: ${e.zipPath} (${e.bytes} B)`);
  for (const m of e.members) console.log(`     - ${m.name} (${m.bytes} B)`);
  console.log(`   xml: ${e.xml ?? '(none)'}`);
  if (e.warnings.length) console.log(`   warnings: ${e.warnings.join('; ')}`);

  console.log('\nMCP SMOKE OK');
  } finally {
    await client.close().catch(() => undefined);
  }
}

main().catch((err: unknown) => {
  console.error('\nMCP SMOKE FAILED');
  console.error(err);
  process.exitCode = 1;
});
