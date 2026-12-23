import { PAGE_BYTE_BUDGET } from '../config/constants.js';
import { jsonBytes } from './jsonBytes.js';

/** Keeps the longest prefix of rows whose projection fits one page. */
export function fitRows<T>(rows: T[], project: (rows: T[]) => Record<string, unknown>): Record<string, unknown> {
  const kept = [...rows];
  while (kept.length > 1 && jsonBytes(project(kept)) > PAGE_BYTE_BUDGET) kept.pop();
  if (jsonBytes(project(kept)) > PAGE_BYTE_BUDGET) throw new Error('A single result row exceeds the response budget.');
  return project(kept);
}
