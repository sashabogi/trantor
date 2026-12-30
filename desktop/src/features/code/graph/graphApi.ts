// The bridge to `code_graph` (#7952): one command, file-level nodes and edges only, or `{error}`
// when graft is missing. The review chip and "imported by" read it.
import { invoke } from "@tauri-apps/api/core";

export type GraphNode = {
  id: string;
  name: string;
  cluster: string;
  chars: number;
  inDegree: number;
  outDegree: number;
  isTest: boolean;
  testedBy: number;
  orphan: boolean;
  doc: boolean;
  cycleId: number | null;
  /** Hotspots (#7978): Flare's branch-keyword count, marker count, commits in 90 days */
  complexity: number;
  todos: number;
  churn: number;
};

type GraphEdge = { source: string; target: string; relation: "imports" | "calls" };

type GraphMeta = { files: number; edges: number; externalTargets: number; cycles: number; buildMs: number };

export type CodeGraph = { root: string; nodes: GraphNode[]; edges: GraphEdge[]; meta: GraphMeta };

export type GraphError = { error: string };

export type CodeGraphResponse = CodeGraph | GraphError;

export function isGraphError(response: CodeGraphResponse): response is GraphError {
  return "error" in response;
}

async function codeGraph(project: string, seat?: string): Promise<CodeGraphResponse> {
  return JSON.parse(await invoke<string>("code_graph", { project, seat: seat ?? null }));
}

/** What reads the graph, as an object so a drill can hand it fixtures without module mocking. */
export type GraphApi = { graph: (project: string, seat?: string) => Promise<CodeGraphResponse> };

export const graphApi: GraphApi = { graph: codeGraph };
