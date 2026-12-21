import * as fs from 'fs/promises';
import * as path from 'path';
import {
  parseGoModGraph,
  parseGoListModules,
  parseGoListUpdates,
  mergeUpdatesIntoGraph,
  type GoDependencyGraph,
} from './go-graph';
import { parseGoMod } from './pure-utils';

export interface GoGraphRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut?: boolean;
}

export type GoGraphRunner = (args: string[], cwd: string) => Promise<GoGraphRunResult>;

/**
 * Loads the Go module dependency graph for a workspace root.
 * Runs `go mod graph` and `go list -m all` to build the full picture.
 * Also checks for available updates via `go list -u -m all`.
 */
export async function loadGoDependencyGraph(
  moduleDir: string,
  run: GoGraphRunner,
): Promise<GoDependencyGraph> {
  // Read go.mod to get the main module path and direct dependencies
  const goModPath = path.join(moduleDir, 'go.mod');
  let mainModule = '';
  let directDeps = new Set<string>();

  try {
    const content = await fs.readFile(goModPath, 'utf-8');
    const parsed = parseGoMod(content);
    mainModule = parsed.module;
    directDeps = new Set(Object.keys(parsed.requires));
  } catch (error) {
    throw new Error(
      `Cannot read go.mod: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!mainModule) {
    throw new Error('go.mod does not declare a module path');
  }

  const diagnostics: string[] = [];

  // Run `go mod graph` to get the full dependency graph
  let graphOutput = '';
  try {
    const graphResult = await run(['mod', 'graph'], moduleDir);
    if (graphResult.timedOut) {
      diagnostics.push('go mod graph timed out after 30 seconds.');
    } else if (graphResult.exitCode !== 0) {
      diagnostics.push(
        `go mod graph exited with code ${graphResult.exitCode}: ${graphResult.stderr.trim().slice(0, 500)}`,
      );
    } else {
      graphOutput = graphResult.stdout;
    }
  } catch (error) {
    diagnostics.push(`go mod graph failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // If go mod graph failed, fall back to go list -m all
  if (!graphOutput) {
    try {
      const listResult = await run(['list', '-m', 'all'], moduleDir);
      if (listResult.exitCode === 0) {
        const modules = parseGoListModules(listResult.stdout);
        // Build a simple flat graph from the module list
        const lines: string[] = [];
        for (const [modPath, version] of modules) {
          if (modPath === mainModule) {
            continue;
          }
          const ver = version ?? '';
          lines.push(`${mainModule} ${modPath}${ver ? '@' + ver : ''}`);
        }
        graphOutput = lines.join('\n');
        diagnostics.push('Used go list -m all (flat list) — go mod graph was unavailable.');
      }
    } catch {
      // Ignore — we'll return an empty graph with diagnostics
    }
  }

  const graph = parseGoModGraph(graphOutput, mainModule, directDeps);
  graph.diagnostics.push(...diagnostics);

  // Check for updates (best-effort, non-fatal)
  try {
    const updateResult = await run(['list', '-u', '-m', 'all'], moduleDir);
    if (updateResult.exitCode === 0) {
      const updates = parseGoListUpdates(updateResult.stdout);
      if (updates.size > 0) {
        return mergeUpdatesIntoGraph(graph, updates);
      }
    }
  } catch {
    // Updates check is best-effort
  }

  return graph;
}
