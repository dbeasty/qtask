/**
 * No circular static imports in src/.
 *
 * config/index.ts awaits at the top level. Node copes with a cycle of modules above it, but
 * esbuild's single-file bundle (the Mac app's backend, scripts/build-macos.sh) does not: each
 * module waits for the other and the process exits with status 13 before it listens. Break a
 * cycle with `await import()` inside the function that needs it.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

/** Relative modules a file loads at import time; type-only imports are erased. */
function staticImports(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/^(?:import|export)\s+(?!type\b)([^;'"]*?)\s*from\s+'(\.[^']+)'/gm)) {
    const names = /^\{([\s\S]*)\}$/.exec(match[1].trim())?.[1].split(',').filter((name) => name.trim());
    if (names?.length && names.every((name) => /^\s*type\s/.test(name))) continue;
    found.push(match[2]);
  }
  for (const match of source.matchAll(/^import\s+'(\.[^']+)'/gm)) found.push(match[1]);
  return found;
}

function findCycle(graph: Map<string, string[]>): string[] | null {
  const done = new Set<string>();
  const trail: string[] = [];
  const visit = (file: string): string[] | null => {
    const at = trail.indexOf(file);
    if (at !== -1) return [...trail.slice(at), file];
    if (done.has(file)) return null;
    trail.push(file);
    for (const next of graph.get(file) ?? []) {
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    trail.pop();
    done.add(file);
    return null;
  };
  for (const file of graph.keys()) {
    const cycle = visit(file);
    if (cycle) return cycle;
  }
  return null;
}

describe('import cycles', () => {
  it('finds one, and ignores type-only imports', () => {
    assert.deepEqual(
      staticImports("import { a } from './a.js';\nimport type { B } from './b.js';\nimport { type C } from './c.js';\nimport './d.js';\n"),
      ['./a.js', './d.js']
    );
    assert.deepEqual(findCycle(new Map([['a', ['b']], ['b', ['c']], ['c', ['b']]])), ['b', 'c', 'b']);
  });

  it('src has none', () => {
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((file) => file.endsWith('.ts'));
    const known = new Set(files);
    const graph = new Map(
      files.map((file) => [
        file,
        staticImports(readFileSync(path.join(SRC, file), 'utf8'))
          .map((target) => path.join(path.dirname(file), target).replace(/\.js$/, '.ts'))
          .filter((target) => known.has(target)),
      ])
    );
    assert.ok(graph.get(path.join('services', 'taskService.ts'))!.length > 5, 'the scan reads imports');
    assert.equal(findCycle(graph)?.join(' -> ') ?? null, null);
  });
});
