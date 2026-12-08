/**
 * B5 diagnostic: the SQL the KDB store sends for the heaviest user's task list, timed and EXPLAINed
 * straight through @limidus/kdb-client, against a namespace loaded by run-migration-rehearsal.sh.
 *
 *   KDB_ADDR=tcp://127.0.0.1:8250 KDB_NAMESPACE_PREFIX=qtask/docs \
 *     npx tsx scripts/rehearsal/probe-heavy.ts --tasks=100000 [--explain] [--only=<label substring>]
 *
 * Each variant is one way of asking "this user's own, unstaged tasks": the shape the store sends
 * the store writes on every task; docs/KDB_MIGRATION.md B5). Read-only. Synthetic data.
 */

import { createDataset, scaleFor } from './dataset.js';

function arg(name: string, fallback: string): string {
  const flag = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return flag ? flag.slice(name.length + 3) : fallback;
}
const has = (name: string) => process.argv.slice(2).includes(`--${name}`);

type Client = {
  queryRaw(ns: string, sql: string, args?: unknown[]): Promise<{ rows: string[][]; columns?: string[] }>;
  exec?(ns: string, sql: string, args?: unknown[]): Promise<unknown>;
  close(): Promise<void>;
};
const { connect } = (await import(process.env.KDB_CLIENT_MODULE ?? '@limidus/kdb-client')) as {
  connect: (addr: string, o: object) => Promise<Client>;
};

const ns = process.env.KDB_NAMESPACE_PREFIX ?? 'qtask/docs';
const client = await connect(process.env.KDB_ADDR ?? 'tcp://127.0.0.1:8250', { requestTimeoutMs: 600_000 });
const tasks = Number(arg('tasks', '100000'));
const dataset = createDataset(scaleFor(tasks), { seed: Number(arg('seed', '20261015')) });
const ranked = dataset.userTaskCounts();
const heavy = ranked[0]!;
const typical = ranked[Math.floor(ranked.length / 2)]!;
const only = arg('only', '');
const iterations = Number(arg('iterations', '5'));


async function probe(label: string, sql: string, args: unknown[]): Promise<void> {
  if (only && !label.includes(only)) return;
  const xs: number[] = [];
  let rows = 0;
  try {
    for (let i = 0; i < iterations; i++) {
      const s = performance.now();
      rows = (await client.queryRaw(ns, sql, args)).rows.length;
      xs.push(performance.now() - s);
    }
  } catch (error) {
    console.log(`${label.padEnd(64)} FAILED: ${(error as Error).message.slice(0, 160)}`);
    return;
  }
  xs.sort((a, b) => a - b);
  console.log(`${label.padEnd(64)} rows ${String(rows).padStart(6)}  median ${xs[Math.floor(xs.length / 2)]!.toFixed(1).padStart(8)} ms`);
  if (has('explain')) {
    const plan = await client.queryRaw(ns, `EXPLAIN ${sql}`, args);
    for (const row of plan.rows) console.log(`    ${row.join(' | ')}`);
  }
}

const ORDER = 'ORDER BY sortOrder, createdAt DESC, _id LIMIT 50';
const LEAN = 'SELECT kdb_id, _id, sortOrder, createdAt';
for (const [who, user] of [['heavy', heavy], ['typical', typical]] as const) {
  console.log(`\n## ${who} user ${user.userId}: ${user.tasks} own tasks`);
  const u = user.userId;
  await probe(`${who}: count own tasks`, `SELECT COUNT(*) FROM docs WHERE _c = ? AND userId = ?`, ['tasks', u]);
  await probe(`${who}: count own, staging IS MISSING`, `SELECT COUNT(*) FROM docs WHERE _c = ? AND userId = ? AND staging IS MISSING`, ['tasks', u]);
  await probe(`${who}: first page own, staging IS MISSING`, `${LEAN} FROM docs WHERE _c = ? AND userId = ? AND staging IS MISSING ${ORDER}`, ['tasks', u]);
  await probe(`${who}: first page own, no staging condition`, `${LEAN} FROM docs WHERE _c = ? AND userId = ? ${ORDER}`, ['tasks', u]);
}
await client.close();
