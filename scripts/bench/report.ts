import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const bench = process.env.BENCH_DIR ?? join(import.meta.dirname, '../../artifacts/bench');
const runs = process.argv.length > 2 ? process.argv.slice(2)
  : readdirSync(bench).filter((name) => existsSync(join(bench, name, 'done')));

interface Entry {
  type?: string; subtype?: string; duration_ms?: number; total_cost_usd?: number; usage?: Record<string, number>;
  message?: { content?: Array<{ type: string; is_error?: boolean }> | string };
  time?: number; durationMs?: number;
}

const jsonLines = (path: string): Entry[] => (existsSync(path) ? readFileSync(path, 'utf8').split('\n') : [])
  .flatMap((line) => { try { return [JSON.parse(line) as Entry]; } catch { return []; } });

/** Time with at least one DCSC request open; parallel requests count once. */
function busySeconds(requests: Array<{ start: number; end: number }>): number {
  let busy = 0;
  let covered = 0;
  for (const { start, end } of [...requests].sort((a, b) => a.start - b.start)) {
    busy += Math.max(0, end - Math.max(start, covered));
    covered = Math.max(covered, end);
  }
  return Math.round(busy / 1000);
}

console.table(runs.map((run) => {
  const events = jsonLines(join(bench, run, 'stream.jsonl'));
  const requests = jsonLines(join(bench, run, 'mcp.log'))
    .flatMap(({ time, durationMs }) => (time !== undefined && durationMs !== undefined ? [{ start: time - durationMs, end: time }] : []));
  const replies = events.filter((event) => event.type === 'user')
    .flatMap((event) => (Array.isArray(event.message?.content) ? event.message.content : []))
    .filter((part) => part.type === 'tool_result');
  const result = events.find((event) => event.type === 'result') ?? {};
  const { input_tokens: fresh = 0, cache_read_input_tokens: cached = 0, cache_creation_input_tokens: stored = 0 } = result.usage ?? {};
  return {
    run, seconds: Math.round((result.duration_ms ?? 0) / 1000), dcscSeconds: busySeconds(requests), requests: requests.length,
    calls: replies.length, errors: replies.filter((part) => part.is_error).length,
    kTokensIn: Math.round((fresh + cached + stored) / 1000),
    usd: Number((result.total_cost_usd ?? 0).toFixed(3)), end: result.subtype ?? 'no result',
  };
}));
