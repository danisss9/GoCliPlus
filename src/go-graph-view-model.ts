/**
 * View model for the Go dependency graph webview.
 * Provides efficient lookups and visibility filtering.
 * No VS Code dependencies — unit-testable.
 */

import type { GoDependencyGraph, GoDependencyNode, GoDependencyEdge } from './go-graph';

export class GoDependencyGraphIndex {
  readonly graph: GoDependencyGraph;
  readonly nodes: Map<string, GoDependencyNode>;
  readonly outgoing: Map<string, GoDependencyEdge[]>;
  readonly incoming: Map<string, GoDependencyEdge[]>;

  constructor(graph: GoDependencyGraph) {
    this.graph = graph;
    this.nodes = new Map(graph.nodes.map((n) => [n.id, n]));
    this.outgoing = new Map();
    this.incoming = new Map();

    for (const edge of graph.edges) {
      let out = this.outgoing.get(edge.source);
      if (!out) {
        out = [];
        this.outgoing.set(edge.source, out);
      }
      out.push(edge);

      let inc = this.incoming.get(edge.target);
      if (!inc) {
        inc = [];
        this.incoming.set(edge.target, inc);
      }
      inc.push(edge);
    }
  }

  /**
   * Returns the set of visible node IDs and edges given the expanded set.
   * The root is always visible. A node is visible if it's the root, or if
   * any of its incoming edges' sources are visible and expanded.
   */
  visible(expanded: Set<string>): { nodes: Set<string>; edges: GoDependencyEdge[] } {
    const visibleNodes = new Set<string>([this.graph.root]);
    const visibleEdges: GoDependencyEdge[] = [];

    // BFS from root through expanded nodes
    const queue = [this.graph.root];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (!expanded.has(current) && current !== this.graph.root) {
        continue;
      }
      const outEdges = this.outgoing.get(current) ?? [];
      for (const edge of outEdges) {
        visibleEdges.push(edge);
        if (!visibleNodes.has(edge.target)) {
          visibleNodes.add(edge.target);
          queue.push(edge.target);
        }
      }
    }

    return { nodes: visibleNodes, edges: visibleEdges };
  }

  /** Returns direct dependencies of a node. */
  dependenciesOf(nodeId: string): GoDependencyNode[] {
    const edges = this.outgoing.get(nodeId) ?? [];
    return edges
      .map((e) => this.nodes.get(e.target))
      .filter((n): n is GoDependencyNode => n !== undefined);
  }

  /** Returns modules that depend on a node. */
  dependentsOf(nodeId: string): GoDependencyNode[] {
    const edges = this.incoming.get(nodeId) ?? [];
    return edges
      .map((e) => this.nodes.get(e.source))
      .filter((n): n is GoDependencyNode => n !== undefined);
  }

  /** Search nodes by name or version. */
  search(query: string): GoDependencyNode[] {
    const q = query.toLowerCase();
    if (!q) {
      return [];
    }
    return this.graph.nodes.filter(
      (n) =>
        n.name.toLowerCase().includes(q) ||
        (n.version ?? '').toLowerCase().includes(q),
    );
  }
}
