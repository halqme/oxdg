import type { ModuleGraph, ModuleId } from "../types/graph.ts";

export interface Cycle {
  modules: readonly ModuleId[];
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Iterative Tarjan's strongly connected components algorithm. */
function stronglyConnectedComponents(adjacency: readonly (readonly number[])[]): number[][] {
  const count = adjacency.length;
  const indices = new Int32Array(count).fill(-1);
  const lowlink = new Int32Array(count);
  const onStack = new Uint8Array(count);
  const tarjanStack: number[] = [];
  const components: number[][] = [];
  let nextIndex = 0;

  // Explicit call stack: [node, nextNeighborOffset]
  const callNode: number[] = [];
  const callEdge: number[] = [];

  for (let start = 0; start < count; start += 1) {
    if (indices[start] !== -1) {
      continue;
    }

    callNode.push(start);
    callEdge.push(0);
    indices[start] = nextIndex;
    lowlink[start] = nextIndex;
    nextIndex += 1;
    tarjanStack.push(start);
    onStack[start] = 1;

    while (callNode.length > 0) {
      const top = callNode.length - 1;
      const v = callNode[top]!;
      const edgeIdx = callEdge[top]!;
      const neighbors = adjacency[v]!;

      if (edgeIdx < neighbors.length) {
        callEdge[top] = edgeIdx + 1;
        const w = neighbors[edgeIdx]!;
        if (indices[w] === -1) {
          indices[w] = nextIndex;
          lowlink[w] = nextIndex;
          nextIndex += 1;
          tarjanStack.push(w);
          onStack[w] = 1;
          callNode.push(w);
          callEdge.push(0);
        } else if (onStack[w] === 1 && indices[w]! < lowlink[v]!) {
          lowlink[v] = indices[w]!;
        }
      } else {
        callNode.pop();
        callEdge.pop();
        if (callNode.length > 0) {
          const parent = callNode[callNode.length - 1]!;
          if (lowlink[v]! < lowlink[parent]!) {
            lowlink[parent] = lowlink[v]!;
          }
        }
        if (lowlink[v] === indices[v]) {
          const component: number[] = [];
          while (true) {
            const w = tarjanStack.pop()!;
            onStack[w] = 0;
            component.push(w);
            if (w === v) {
              break;
            }
          }
          components.push(component);
        }
      }
    }
  }

  return components;
}

/**
 * Johnson's algorithm for enumerating all elementary cycles within a single SCC.
 * Node indices in `scc` are sorted ascending (matching lexicographical ModuleId order).
 */
function findComponentCycles(
  scc: readonly number[],
  adjacency: readonly (readonly number[])[],
  nodes: readonly ModuleId[],
  cycles: Cycle[],
): void {
  const size = scc.length;
  const localIndex = new Map<number, number>();
  for (let i = 0; i < size; i += 1) {
    localIndex.set(scc[i]!, i);
  }

  const subAdj: number[][] = Array.from({ length: size }, () => []);
  for (let i = 0; i < size; i += 1) {
    const u = scc[i]!;
    const out = subAdj[i]!;
    for (const v of adjacency[u]!) {
      const localV = localIndex.get(v);
      if (localV !== undefined) {
        out.push(localV);
      }
    }
  }

  const blocked = new Uint8Array(size);
  const blockedMap: Set<number>[] = Array.from({ length: size }, () => new Set<number>());
  const path: number[] = [];

  function unblock(u: number): void {
    const stack = [u];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (blocked[current] === 0) {
        continue;
      }
      blocked[current] = 0;
      const dependents = blockedMap[current]!;
      for (const dep of dependents) {
        if (blocked[dep] === 1) {
          stack.push(dep);
        }
      }
      dependents.clear();
    }
  }

  for (let start = 0; start < size; start += 1) {
    for (let i = start; i < size; i += 1) {
      blocked[i] = 0;
      blockedMap[i]!.clear();
    }

    const circuit = (v: number): boolean => {
      let found = false;
      path.push(v);
      blocked[v] = 1;

      const neighbors = subAdj[v]!;
      for (let i = 0; i < neighbors.length; i += 1) {
        const w = neighbors[i]!;
        if (w < start) {
          continue;
        }
        if (w === start) {
          cycles.push({ modules: path.map((local) => nodes[scc[local]!]!) });
          found = true;
        } else if (blocked[w] === 0) {
          if (circuit(w)) {
            found = true;
          }
        }
      }

      if (found) {
        unblock(v);
      } else {
        for (let i = 0; i < neighbors.length; i += 1) {
          const w = neighbors[i]!;
          if (w >= start) {
            blockedMap[w]!.add(v);
          }
        }
      }

      path.pop();
      return found;
    };

    circuit(start);
  }
}

export function findCycles(graph: ModuleGraph): readonly Cycle[] {
  const nodes = [...graph.nodes.keys()].sort(compareStrings);
  const count = nodes.length;
  if (count === 0) {
    return [];
  }

  const nodeIndex = new Map<ModuleId, number>();
  for (let i = 0; i < count; i += 1) {
    nodeIndex.set(nodes[i]!, i);
  }

  const adjSets: Set<number>[] = Array.from({ length: count }, () => new Set<number>());
  for (const edge of graph.edges) {
    if (edge.status !== "internal" || edge.to === undefined) {
      continue;
    }
    const from = nodeIndex.get(edge.from);
    const to = nodeIndex.get(edge.to);
    if (from !== undefined && to !== undefined) {
      adjSets[from]!.add(to);
    }
  }

  const adjacency: number[][] = adjSets.map((targets) => [...targets].sort((a, b) => a - b));
  const components = stronglyConnectedComponents(adjacency);
  const cycles: Cycle[] = [];

  for (const component of components) {
    if (component.length === 1) {
      const node = component[0]!;
      if (adjSets[node]!.has(node)) {
        cycles.push({ modules: [nodes[node]!] });
      }
      continue;
    }
    component.sort((a, b) => a - b);
    findComponentCycles(component, adjacency, nodes, cycles);
  }

  cycles.sort((left, right) => {
    const leftKey = left.modules.join("\u0000");
    const rightKey = right.modules.join("\u0000");
    return compareStrings(leftKey, rightKey);
  });

  return cycles;
}
