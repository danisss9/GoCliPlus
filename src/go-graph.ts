/**
 * Pure functions for parsing `go mod graph` and `go list -m all` output.
 * No VS Code dependencies — unit-testable.
 */

export interface GoDependencyNode {
  /** Module path (e.g. 'github.com/user/project') */
  id: string;
  /** Module path (same as id for Go modules) */
  name: string;
  /** Version (e.g. 'v1.2.3'), undefined for the main module */
  version?: string;
  /** True for the main module (the workspace root) */
  isMain: boolean;
  /** True when this module is a direct dependency in go.mod */
  isDirect: boolean;
  /** True when this module has an update available */
  hasUpdate?: boolean;
  /** Latest version when an update is available */
  latestVersion?: string;
}

export interface GoDependencyEdge {
  id: string;
  /** Source module path */
  source: string;
  /** Target module path */
  target: string;
}

export interface GoDependencyGraph {
  /** Path of the main module */
  root: string;
  nodes: GoDependencyNode[];
  edges: GoDependencyEdge[];
  diagnostics: string[];
}

/**
 * Parses `go mod graph` output into nodes and edges.
 * Output format: "source@version target@version" per line.
 * The main module appears without a version: "mainmodule dep@v1.2.3"
 */
export function parseGoModGraph(
  output: string,
  mainModule: string,
  directDeps: Set<string>,
): GoDependencyGraph {
  const nodes = new Map<string, GoDependencyNode>();
  const edges: GoDependencyEdge[] = [];
  const diagnostics: string[] = [];
  const seenEdges = new Set<string>();

  // Ensure the main module node exists
  nodes.set(mainModule, {
    id: mainModule,
    name: mainModule,
    isMain: true,
    isDirect: false,
  });

  const lines = output.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) {
      continue;
    }

    const [sourceRaw, targetRaw] = parts;
    const { path: sourcePath, version: sourceVersion } = parseModuleVersion(sourceRaw);
    const { path: targetPath, version: targetVersion } = parseModuleVersion(targetRaw);

    // Add source node
    if (!nodes.has(sourcePath)) {
      nodes.set(sourcePath, {
        id: sourcePath,
        name: sourcePath,
        version: sourceVersion,
        isMain: sourcePath === mainModule,
        isDirect: directDeps.has(sourcePath),
      });
    } else if (sourceVersion && !nodes.get(sourcePath)!.version) {
      nodes.get(sourcePath)!.version = sourceVersion;
    }

    // Add target node
    if (!nodes.has(targetPath)) {
      nodes.set(targetPath, {
        id: targetPath,
        name: targetPath,
        version: targetVersion,
        isMain: targetPath === mainModule,
        isDirect: directDeps.has(targetPath),
      });
    } else if (targetVersion && !nodes.get(targetPath)!.version) {
      nodes.get(targetPath)!.version = targetVersion;
    }

    // Add edge (deduplicated)
    const edgeId = `${sourcePath}->${targetPath}`;
    if (!seenEdges.has(edgeId)) {
      seenEdges.add(edgeId);
      edges.push({ id: edgeId, source: sourcePath, target: targetPath });
    }
  }

  return {
    root: mainModule,
    nodes: [...nodes.values()],
    edges,
    diagnostics,
  };
}

/** Parses "module@version" or "module" into path and version parts. */
function parseModuleVersion(raw: string): { path: string; version?: string } {
  const atIndex = raw.lastIndexOf('@');
  if (atIndex === -1) {
    return { path: raw };
  }
  return {
    path: raw.slice(0, atIndex),
    version: raw.slice(atIndex + 1),
  };
}

/**
 * Parses `go list -m all` output into a map of module path -> version.
 * Output format: "module version" per line (main module has no version).
 */
export function parseGoListModules(output: string): Map<string, string | undefined> {
  const modules = new Map<string, string | undefined>();
  const lines = output.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2) {
      modules.set(parts[0], parts[1]);
    } else {
      modules.set(parts[0], undefined);
    }
  }
  return modules;
}

/**
 * Parses `go list -u -m all` output to find modules with updates available.
 * Output format: "module currentVersion [latestVersion]" per line.
 * Modules with updates show: "module current [latest]"
 */
export function parseGoListUpdates(output: string): Map<string, { current: string; latest: string }> {
  const updates = new Map<string, { current: string; latest: string }>();
  const lines = output.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const parts = trimmed.split(/\s+/);
    // Format: module current [latest]
    // When update available: module current [latest]
    // When no update: module current
    if (parts.length >= 3) {
      const latest = parts[2].replace(/^\[|\]$/g, '');
      if (latest && latest !== parts[1]) {
        updates.set(parts[0], { current: parts[1], latest });
      }
    }
  }
  return updates;
}

/**
 * Merges update information into an existing graph.
 */
export function mergeUpdatesIntoGraph(
  graph: GoDependencyGraph,
  updates: Map<string, { current: string; latest: string }>,
): GoDependencyGraph {
  const nodes = graph.nodes.map((node) => {
    const update = updates.get(node.id);
    if (update) {
      return { ...node, hasUpdate: true, latestVersion: update.latest };
    }
    return node;
  });
  return { ...graph, nodes };
}
