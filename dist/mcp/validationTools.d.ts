import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DcscService } from './service.js';
import { type Obj } from '../util/coerce.js';
import type { LocalMessage } from '../domain/validate.js';
/** Errors first, without DCSC's progress lines; one entry per rule table, which DCSC repeats for every combination it tried. */
export declare function listFindings(messages: readonly LocalMessage[]): Obj[];
/** Keeps ordinary validation results intact; an oversized one previews its messages and pages the rest from the saved job. */
export declare function projectValidationToolResult(full: Obj, options: {
    session: string;
    jobId: string;
}): Obj;
export declare function registerValidationTools(server: McpServer, service: DcscService): void;
