import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { settleConfigurations } from '../app/launch.js';
import { RESPONSE_BYTE_BUDGET } from '../config/constants.js';
import { toToolError } from '../http/errors.js';
import { logger } from '../http/trace.js';
import { errorMessage } from '../util/coerce.js';
import type { DcscService } from './service.js';

export type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export function ok(value: unknown): ToolResult {
  const text = JSON.stringify(value);
  const bytes = Buffer.byteLength(text);
  if (bytes > RESPONSE_BYTE_BUDGET) {
    throw new Error(`Response is ${bytes} bytes, over the ${RESPONSE_BYTE_BUDGET} byte budget. Narrow the request or page with offset and limit.`);
  }
  return { content: [{ type: 'text', text }] };
}

export function fail(err: unknown, context = 'Tool failed'): ToolResult {
  logger().error({ err: errorMessage(err) }, context);
  return {
    content: [{ type: 'text', text: JSON.stringify(toToolError(err)) }],
    isError: true,
  };
}

/** Wraps a handler so no raw upstream detail can escape through a tool result. */
export async function guard(fn: () => unknown | Promise<unknown>, context = 'Tool failed'): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err, context);
  }
}

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(stringsIn) : [];
}

/**
 * Registers tools that first finish the recalculation dcsc_launch postponed, for every configuration or workspace their
 * arguments name: until it is done, DCSC may still change the price and the selected parts.
 */
export function settlingServer(server: McpServer, service: DcscService): McpServer {
  const registerTool = (name: string, definition: unknown, handler: (args: unknown, extra: unknown) => Promise<ToolResult>) =>
    (server.registerTool as (...values: unknown[]) => unknown)(name, definition, async (args: unknown, extra: unknown) => {
      try {
        for (const handle of new Set(stringsIn(args))) await settleConfigurations(service, handle);
      } catch (err) {
        return fail(err, `${name} failed`);
      }
      return handler(args, extra);
    });
  return { registerTool } as unknown as McpServer;
}

export const VERIFIED_CAPABILITIES_DOC = [
  '# Lenovo DCSC MCP workflow guide',
  '',
  'Prices are list prices for the configured country and currency, retrieved anonymously. They are not a quote.',
  '',
  '## Handles',
  '- `session` is a configuration or workspace handle. Writes need `expectedRevision`, always the workspace revision. Every write returns the new `revision`; reads return the current one.',
  '- Responses are small. Follow returned `next`, `detail` and `inspect` continuations unchanged to page. An `inspect` with an empty `path` reads any collection counted in `totals`: put its name in `path`.',
  '',
  '## Workflow',
  '1. Discover: `dcsc_settings_get` (country, solution modes and which have network design; `dcsc_settings_set` changes the default locale and the withdrawn-since date that also lists withdrawn products), `dcsc_search` (products, parts, which servers offer a GPU or adapter, SIDs, service products that take service packs, and the software offered for a product ID), `dcsc_category`, `dcsc_reference_solutions`.',
  '2. Launch: `dcsc_launch` opens a CTO, LFO, reference solution, software or services basket, or unconfigured options. Pass `session` to add to an existing workspace, and a list as `productCode` to open different products at once. Pass the parts you need as `find` to get their codes and sections in the same reply. Make identical ones with `dcsc_rack_edit` action `clone`, which costs no DCSC request. Use `dcsc_import` to start from a CFXML or Excel file.',
  '3. Configure: `dcsc_configuration_get` shows tabs, options, selections, rules and recommendations. View `selections` is the bill of materials; its `priceBreakdown` splits the total into hardware, software licences and services such as support. Look up all the parts you need in one call by passing a list as `query` or `section`. `dcsc_configure` applies option changes, quantity, Guided/Expert mode, Auto-Correct and the AI Express / Full Mode switch (`expressMode`) in one call; `dcsc_configuration_get` views `errors` and `resources` show rule errors and slot/bay occupancy. `dcsc_wizard_get`/`dcsc_wizard_set` drive the PCI and storage wizards.',
  '4. Rack and floor: `dcsc_rack_get` lists cabinets, compatible chassis and PDU options. `dcsc_rack_add` adds a rack, with its `contents` in the same request; `count` there fills it with identical servers. `dcsc_rack_edit` places, moves, removes, locks, clones and copies; action `quantity` orders a whole rack several times, contents included (`dcsc_configure` salesQuantity does not apply to a placed rack). Every rack added and every place, move, `same-rack` clone or added hardware costs a whole-workspace DCSC layout round trip (seconds to tens of seconds on large builds). So launch, configure and clone everything first, then place it all in one call: `contents` for a new rack, `placements` for existing ones. `dcsc_floor_set` positions racks, colours rack items, edits the Floor Preference and flips the Auto Arrange and COG Validation controls, which later layout and Auto-Connect requests honour. `dcsc_pdu_set` sets PDUs and cords. `dcsc_rack_position_rule` computes valid U positions.',
  '5. Network, cabling, storage: Auto-Connect and network preferences exist only in solution modes with `networkDesign`, so launch racks that need switches or cables in one of those. With `dcsc_network_set`, pick the topology and connectors of a server before cloning it, then save workspace preferences with the switch as `mainDeviceId` (from `dcsc_network_get` networkDevices). Place everything, then run `dcsc_auto_connect` once: it adds the switches, PDUs and cables. `dcsc_cabling_get`/`dcsc_cabling_set` list and edit connections; `dcsc_cabling_get` also returns the cable distance between two endpoints. `dcsc_storage_get`/`dcsc_storage_set` manage storage networks, controllers and switches. `dcsc_vlh_get`/`dcsc_vlh_set` read VLH data and create and export VLH items (`dcsc_vlh_set`); `dcsc_virtual_container_get` reads virtual container data.',
  '6. Power: `dcsc_power_get` reads the power report and the controls of a configuration; `dcsc_power_set` saves them.',
  '7. Validate: `dcsc_validate` runs manufacturing validation; `dcsc_workspace_get` (view `validation`) lists saved jobs.',
  '8. Export: `dcsc_export` writes reports, the power report, the configuration tree, reference XML or the Services catalog (`servicesCatalog`) and returns file paths. Default report types follow the solution mode (HPC: Quote Reference, P2P by Rack and VLH instead of Quote). An XML over 10 MB is refused, because DCSC cannot import it again. Every placed server and every rack-quantity copy is a separate line item (about 50 KB for a GPU tray), so split large designs over several workspaces from the start.',
  '',
  'Also: `dcsc_workspace_get` (layout, baskets, history), `dcsc_basket_browse`/`dcsc_basket_set` (standalone software, hardware, services), `dcsc_compare` (scenarios, scale-out, part diff), `dcsc_undo`, `dcsc_session_list`, `dcsc_session_close`, `dcsc_reconcile_workspace` and `dcsc_recovery_export` for damaged or legacy workspaces.',
  '',
  '## Constraints',
  '- Parts differ by solution mode. A lookup that finds nothing reports in `offeredIn` which mode has the part: relaunch with that `solutionMode`.',
  '- Part availability: pass `supply` to `dcsc_configuration_get` views `options`, `selections` and `features`. The first word is the overall status; differing weeks follow in brackets.',
  '- Manual cable creation is verified for management, 10 GbE copper storage and 100 GbE copper networks, including 4-way `breakout-4` DAC branches. Use rows and cable choices from `dcsc_cabling_get`.',
  '- Native DCSC CFXML import resets `breakout-4` to point-to-point and can reset custom power load factors. `dcsc_import` restores the breakout shape and cable quantities; reapply load factors with `dcsc_power_set` after an import.',
  '- `dcsc_rack_edit` action `detach` matches the website Delete Node action, but native DCSC import drops detached nodes. Use `unplace` to keep them through a round trip.',
].join('\n');

export function registerCapabilitiesResource(server: McpServer): void {
  const candidate = server as unknown as {
    registerResource?: (
      name: string,
      uri: string,
      metadata: { title?: string; description?: string; mimeType?: string },
      readCallback: () => Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }>,
    ) => unknown;
  };
  if (typeof candidate.registerResource !== 'function') return;
  try {
    candidate.registerResource(
      'dcsc_capabilities',
      'dcsc://docs/capabilities',
      {
        title: 'Lenovo DCSC MCP workflow guide',
        description: 'Tool workflow from discovery to export, handle conventions and known constraints.',
        mimeType: 'text/markdown',
      },
      async () => ({
        contents: [
          {
            uri: 'dcsc://docs/capabilities',
            mimeType: 'text/markdown',
            text: VERIFIED_CAPABILITIES_DOC,
          },
        ],
      }),
    );
  } catch {
    // Ignore duplicate registration in tests that call registerTools multiple times on one server.
  }
}
