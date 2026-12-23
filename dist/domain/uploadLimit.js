/**
 * DCSC refuses any upload request over 10 MiB with HTTP 413 "Maximum upload size exceeded".
 *
 * Measured on POST /multiple/cfxml_import (2026-12-23): a 10,485,000-byte file got past the size check,
 * a 10,485,760-byte file did not. The limit covers the whole multipart request, so the file itself must
 * be slightly smaller. DCSC's own export has no such limit and can write a file its import refuses.
 */
const MAX_UPLOAD_REQUEST_BYTES = 10 * 1024 * 1024;
/** Room for the multipart boundary, part headers and file name. */
const MULTIPART_RESERVE_BYTES = 4 * 1024;
export const MAX_IMPORT_FILE_BYTES = MAX_UPLOAD_REQUEST_BYTES - MULTIPART_RESERVE_BYTES;
const LARGEST_PRODUCTS = 3;
function megabytes(bytes) {
    return `${(bytes / 1_000_000).toFixed(1)} MB`;
}
/** The products that take the most room, e.g. "7DLZCTO2WW: 288 line items, 14.5 MB". */
function largestProducts(xml) {
    const products = new Map();
    for (const [item] of xml.matchAll(/<ProductLineItem>[\s\S]*?<\/ProductLineItem>/g)) {
        const code = /<ProprietaryProductIdentifier>([^<]+)</.exec(item)?.[1]?.replace(/[^A-Za-z0-9]/g, '');
        if (!code)
            continue;
        const entry = products.get(code) ?? { items: 0, bytes: 0 };
        entry.items += 1;
        entry.bytes += Buffer.byteLength(item);
        products.set(code, entry);
    }
    return [...products].sort(([, a], [, b]) => b.bytes - a.bytes).slice(0, LARGEST_PRODUCTS)
        .map(([code, { items, bytes }]) => `${code}: ${items} line item${items === 1 ? '' : 's'}, ${megabytes(bytes)}`).join('; ');
}
/** Rejects an exported CFXML that DCSC could never import again. */
export function assertExportImportable(xml) {
    const bytes = Buffer.byteLength(xml);
    if (bytes <= MAX_IMPORT_FILE_BYTES)
        return;
    const largest = largestProducts(xml);
    throw new Error(`Export refused: the XML is ${megabytes(bytes)} and DCSC cannot import files over ${megabytes(MAX_IMPORT_FILE_BYTES)} ` +
        '(HTTP 413 "Maximum upload size exceeded"). No files were kept. ' +
        (largest ? `Largest products: ${largest}. ` : '') +
        `Split the design over at least ${Math.ceil(bytes / MAX_IMPORT_FILE_BYTES)} workspaces and export each one. ` +
        'DCSC writes every placed server, and every copy made by rack quantity, as its own line item, so lower the rack quantity ' +
        'per file; identical servers outside a rack take one line item with dcsc_configure salesQuantity. ' +
        'Do not edit the XML: DCSC rejects a modified file. For the Excel reports alone, export with fileTypes without XML.');
}
/** Stops an upload DCSC would refuse, before it is sent. */
export function assertUploadable(content, fileName) {
    const bytes = typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;
    if (bytes <= MAX_IMPORT_FILE_BYTES)
        return;
    throw new Error(`${fileName} is ${megabytes(bytes)} and DCSC cannot import files over ${megabytes(MAX_IMPORT_FILE_BYTES)} ` +
        '(HTTP 413 "Maximum upload size exceeded"). Nothing was sent. Export the design again as several smaller workspaces. ' +
        'Do not edit the XML: DCSC rejects a modified file.');
}
//# sourceMappingURL=uploadLimit.js.map