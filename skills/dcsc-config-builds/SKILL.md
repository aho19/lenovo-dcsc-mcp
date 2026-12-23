---
name: "dcsc-config-builds"
description: "Use when building, changing, validating, exporting or checking a Lenovo config with the DCSC MCP (dcsc_* tools) or for the DCSC website. Not for x-config MCP builds."
---

# Building Lenovo configs with the DCSC MCP

This skill covers DCSC only. x-config behaves differently (auto P2P, extras, CSE/CFR files, SOVA), so do not carry x-config rules or feature codes over, and do not apply these rules to x-config.

The tool's own guide is the resource `dcsc://docs/capabilities`. Read it for racks, networking, cabling or storage. This skill adds what real builds taught (October to December 2026). Feature codes here are examples: look every code up live before using it.

## 1. Ground rules

1. **Prices are anonymous list prices for the configured country, never a quote.** Say so with every price.
2. **Never invent a part, code, quantity or supply status.** If the request leaves something open, pick the most defensible option, build it, and list it as an assumption.
3. **"Not found" is not "not offered".** Before telling anyone a part does not exist, do all of section 3.
4. **Report what DCSC changed by itself.** Read `autoChanges`, `replaced` and `notApplied` in every `dcsc_configure` reply.
5. **Every XML you hand over must open on the DCSC website.** Check it (section 8).
6. If the user says a part or combination should work, test again before disagreeing, and quote DCSC's message if it still fails.

## 2. Fast workflow

Most time goes to DCSC's recalculations and to the number of calls, so plan the full parts list first and batch.

1. `dcsc_settings_get` if country or solution mode matters. Set the country before launching; an open workspace keeps its own.
2. `dcsc_launch` with the model code and `find`: a list of up to 8 parts to look up in the same reply. Several models can be launched in one call. If the model is not given, use `dcsc_search` kind `products`, or kind `servers` to find which servers take a given GPU or adapter.
3. If the reply says the configuration is in AI Express mode and a part is missing, call `dcsc_configure` with `expressMode: false`.
4. Look up the remaining parts in one `dcsc_configuration_get` call, view `options`, with a list as `query`. Add `supply: true` if availability matters.
5. Send all changes in **one** `dcsc_configure` call (up to 20 changes), using the section ids from the lookup.
6. Fix what `ruleErrors` names, again in one call. Check view `selections` (with `priceBreakdown`), view `errors`, and `dcsc_power_get`.
7. When the build is final, `dcsc_validate`, then `dcsc_export`, then the website check.

Writes take `expectedRevision`: always the workspace revision from the last reply.

## 3. When a part seems to be missing

Work through these in order:

1. **AI Express mode hides parts.** Several models open in it, including the SR650 V4. ConnectX-8 and BlueField-3 B3220 do not show there and appear after `expressMode: false`.
2. **Solution mode.** `offeredIn` names another mode that has the part. If the configuration is in AI Express, try Full Mode first: `offeredIn` can point to "HPC and AI - Systems" for a part that General Purpose offers in Full Mode. Relaunch in the other mode only if Full Mode does not have it.
3. **Search words.** Try the feature code, part number, shorter words, and the right category. B3220 is under DPU, not network adapters.
4. **Another model.** `dcsc_search` kind `servers`, following its continuation.
5. **Option kit only.** `dcsc_search` kind `parts` can find something sold as an option but not factory installed. The 36-core Xeon 6736P was like this: say so and do not present it as a CTO choice.

If the part really is not offered, state what was checked and build the nearest alternatives. For a missing core count, offer the next size up and the next size down, each priced and validated.

## 4. Choosing parts

- **Model:** when the user names none, prefer the current generation (V4 over V3 for Xeon) if it takes every requested part. Say why you chose it.
- **Memory: keep it balanced.** One identical DIMM per channel. SR630 V4 and SR650 V4 have 8 channels per CPU, so 16 DIMMs for two CPUs. For "more than 512GB", 16x 64GB is right; 24x 32GB is unbalanced and 16x 96GB is overkill. Check the channel count of other models, for example 12 per CPU on current AMD EPYC servers.
- **CPU:** take the cheapest SKU that meets cores and clock, and mention the faster one with the same core count.
- **M.2 boot drives:** put them in the plain M.2 section (`storage.m-2-ssd`), not an `m2-vroc-array` section. The search may list only the array section with `alsoIn`; view `features` shows the others. In the array section DCSC demands a RAID array choice.
- **M.2 RAID kits:** the B550i-2i and front B550d-2HS kits took NVMe M.2 drives and rejected SATA ones. "Front hot-swap" means the front kit. Selecting the kit does not preset RAID 1: tell the user to set it at install.
- **NVMe data drives** need a matching backplane (for example 8x2.5" NVMe). On SR650 V4 without RAID, do not select "Non RAID NVMe" (BC4V): onboard NVMe validates without it. The SR635 V3 did require it.
- **Power supplies:** N+N means two supplies where one can carry the worst-case load. Check that with `dcsc_power_get`; do not rely on the label. DCSC starts many servers at 115V, where 1300W supplies can fail the power check. Set the voltage with `dcsc_power_set` if the site is 230V, or use the 2000W Titanium, which is 230V only. State the voltage need.
- **High-power adapters:** B3220 needed the performance heatsink and performance fans.
- **Risers** are added by DCSC. Change them only with `dcsc_wizard_get` and `dcsc_wizard_set` (`pci`), all rows in one call. Riser edits through `dcsc_configure` are refused. Check the slot map after removing cards, because a riser can be left over.

### Known SR650 V4 limits

- ConnectX-8 goes only in slots 5 and 7, two at most. DCSC always adds its aux cables and they cannot be removed.
- Two ConnectX-8 plus the RAID 960W-32i NVMe adapter cannot be built. DCSC accepts the part, but the slot wizard and the factory check reject it. The same RAID card with two ConnectX-7 works.
- With ConnectX-7, slots 4, 5, 7 and 8 are all usable at x16.

A part being accepted by `dcsc_configure` does not prove the combination: the slot wizard and `dcsc_validate` decide.

## 5. Services and default extras

- DCSC preselects 3-year Premier 24x7 4hr, Keep Your Drive, CO2 Offset, XClarity One and XCC Premier on many servers.
- With a full spec or BOM, remove the optional extras it does not list: CO2 Offset (`QABL`) and XClarity One (`SCJD`). Keep XCC Premier, cords and rail kits. With a loose request, keep the defaults. Either way, list them with their cost.
- **Changing the term or level:** set every code of the target column in one call. For 5-year Premier next business day, section `services.a-la-carte-column2-5-years`: `QA05`, `QA07`, `QA0F`, `QAKT`, each quantity 1. Keep Your Drive follows the new term by itself if it was selected. Confirm it in view `selections`.
- DCSC may quote a service under another part number than the user's BOM (7Q01CTS2WW and 7Q01CTSAWW instead of 5WS7 or 5PS7 numbers). Match on term and level, and report the difference.
- Do not assume the operating system, transceivers or cables: list them as not included if they were not requested.

## 6. Supply status

The MCP can read supply status without a login. Pass `supply: true` to the `options`, `selections` or `features` view, or use `dcsc_search` kind `parts` with `includeSupplyStatus`.

- The first word is the overall status: available, limited, at-risk, constrained, end-of-life or unknown. Different weeks follow in brackets.
- For "only immediately available parts", choose among parts marked available, then read `selections` with `supply: true`, because parts DCSC adds (backplanes, latches, rail kits) can be at risk too.
- If a required part is not available, name it and its status and give the available alternative. Services and software read unknown.
- Give the date you checked. It is a public indication, not a delivery promise.

## 7. More than one product

### BOM or Excel input

- Read every sheet and classify each line: system, option inside a system, standalone part, not in Lenovo's catalog (VLH), or no part number.
- Skip VLH lines if told to, and list what was skipped. For cables with no part number, ask or pick a length and call it an assumption, with the right quantity.
- A feature code from x-config may not exist in DCSC. Search by part number, then by description. Known case: the 48U Pearl air rack listed as 1410P48 in x-config is 7D6ECTO2WW in DCSC. Check that the substitute takes every option the BOM lists for it, and report every substitution.
- LeSI and EveryScale integration lines are not offered in public DCSC. List them as gaps.
- After export, compare codes and quantities with the BOM by script and explain every difference.

### Quantities

- Identical servers outside a rack: `salesQuantity` on one configuration.
- Identical servers in a rack: clone them, or use `count` in the rack `contents`. `salesQuantity` prices N units but places one.
- Identical whole racks: `dcsc_rack_edit` action `quantity`.

### File size: 10 MB per XML

- DCSC cannot import an XML over 10 MB (HTTP 413, "Maximum upload size exceeded"), on the website or through the MCP. Never deliver one. `dcsc_export` refuses it; with an older version, check the file size yourself.
- Every placed server is its own line item, and rack quantity repeats the whole rack in the file. Rack quantity 16 of a GB300 NVL72 rack gave 17 MB, about 1 MB per rack.
- Estimate before building: export one rack, multiply its XML size by the quantity, and keep each file under about 8 MB. For NVL72 that is 8 racks per file.
- If it is too big, split into several workspaces, one file each, for example 2 files with rack quantity 8. Name them "part 1 of 2" and show that quantities and totals add up to the BOM.
- Identical servers that need no rack placement take one line item with `salesQuantity`.
- Do not trim the XML by hand: DCSC rejects a modified file. Do not offer the Excel as a replacement: importing it lost rack quantity, rack contents and parts.

### Racks and switches

- Racks that need switches or cables must start in a mode with network design ("HPC and AI - Systems"). General Purpose has no Auto-Connect.
- Each rack layout request recalculates the whole workspace (15 to 40 s on large builds). Configure and clone everything first, then place it all in one call: `contents` of `dcsc_rack_add` or `placements` of `dcsc_rack_edit`. Run `dcsc_auto_connect` once, last. It rebuilds every cable and drops manual ones.
- The Q3400 InfiniBand switch cannot be a standalone item. Put it in a rack and give it its Ethernet management cable. If one file per BOM section is wanted, its rack and PDUs move into that file; say so, and show that the totals across files still equal the BOM.
- Racks with oPSE switches need the 180mm front extension kit, or the website blocks export. The Standard kit (BHCP) allowed 5 SN5610 per rack, the Advanced kit (C4YZ) allowed 8.
- If the user gives rack elevations, or a rack stability warning appears, set the U positions. Otherwise DCSC chooses them.
- NVL72 racks: DCSC adds the power whips by itself when the power shelves are selected.

### Transceivers and cables

- For a quote, add them as standalone parts at BOM quantities with `dcsc_basket_set`, basket `hardware`. This is the default method.
- Inside a switch, DCSC allows only as many optical cables as there are catalog transceiver ports, and it does not offer every part. Do not park cables on an unrelated switch to make the count fit.
- Standalone prices can be higher than the same part inside a switch. Mention it if the total is compared.
- 1GbE cables: each device carries its own management cable. For endpoints that are not items in the build (power shelves, in-rack switches, third-party storage), put the cables under the out-of-band switches and say this is bookkeeping, not a cabling plan. Replace the default short cable with the length the design needs.
- A part without a standalone price is missing from the total. Say so.
- If a part is refused both standalone and under its host, leave it out, quote both messages and flag it.

## 8. Validate, export, check

1. **Validate once, when the build is final.** It is the slowest step (about 10 to 50 s), and any later change makes the result out of date.
2. **Validate each server configuration separately, in parallel.** A combined workspace check once passed while one server alone had an error.
3. A Configuration ID error (`MTM5374-CM1 ... A2HP..A2JW`) comes from Lenovo's factory check on some storage controller setups. Check whether the ID is in the export, report it as a question for the Lenovo rep, and do not call the configuration broken or clean.
4. A software-only workspace cannot be validated. Export it as a plain quote.
5. Large rack builds can hit the 5-minute validation limit. Report "not confirmed", never "valid".
6. **Export the workspace handle**, kind `reports`, which gives the XML and the Excel. The XML must be under 10 MB (section 7). Zero rule errors come first: a configuration with errors cannot be imported into Lenovo's quoting tools.
7. **Open the XML on the website.** A re-import through the MCP is not proof: files that opened empty on the site have passed other checks. With Playwright available:

```js
// node open.js file.xml
const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch(), p = await b.newPage();
  p.on('response', r => r.status() >= 500 && console.log('HTTP', r.status(), r.url().split('?')[0]));
  await p.goto('https://dcsc.lenovo.com/', { waitUntil: 'domcontentloaded' });
  const i = p.locator('input[type="file"]').first();
  await i.waitFor({ state: 'attached', timeout: 60000 });
  await i.setInputFiles(process.argv[2]);
  await p.waitForFunction(() => /Grand Total\s*\D{0,4}[\d.,]*[1-9]/.test(document.body.innerText), null, { timeout: 90000 })
    .catch(() => console.log('NO TOTAL: opened empty'));
  const t = await p.locator('body').innerText();
  console.log(t.slice(Math.max(0, t.indexOf('Grand Total'))).slice(0, 1500));
  await b.close();
})();
```

   The products, quantities and Grand Total must match the MCP. If no browser is available, say the file was not opened on the website.

## 9. If a call fails

- **Pauses or HTTP 499:** Lenovo is limiting traffic. Wait as told. Do not retry in a loop or run calls in bulk.
- **HTTP 5xx or a timeout on a write:** the change may have gone through. Read the workspace before repeating it.
- **Revision conflict:** re-read, then resend with the new revision.
- **A wrong step:** use `dcsc_undo` instead of rebuilding.

## 10. Deliver

Save the XML, the Excel and a short README together, following the folder layout of earlier builds if there is one. Never overwrite a file the user already has without saying so.

The README and the reply cover, in this order:

1. Result: model, quantity, list total with currency and "list price, not a quote".
2. Checks: rule errors, factory check result, and whether the XML was opened on the website.
3. Differences from the request: substitutions, parts not offered, limits, with DCSC's reason.
4. Choices made where the request was open, and defaults kept or removed with their cost.
5. Not included: operating system, optics, cables, boot drives, if not requested.

Lenovo Press is for specifications. Where Press and DCSC disagree on whether something can be ordered, DCSC decides, but use a Press listing as a reason to search DCSC again.