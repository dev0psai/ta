// pi's `tool_search`: finds tools that are not declared to the model (MCP or extension tools with
// `codemode` or `deferred` exposure) with pi-codemode's BM25 ranker, and loads the matches so the
// next model call declares them. Off unless named (--tools, defaultTools) or a server with
// deferred tools connects. Loaded tools are recorded on the branch (custom entry), so they stay
// declared after resume, /tree and fork, as in pi.
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { declarableSchema, type ExposedTool } from "./mcp.ts";

export const TOOL_SEARCH = "tool_search";
export const TOOL_SEARCH_ENTRY = "tool-search-loaded";
const DEFAULT_LIMIT = 8;

/** pi's text, so a model that knows pi's tool reads the same thing. */
export const TOOL_SEARCH_DESCRIPTION = `# Tool discovery\n\nSearches over deferred tool metadata with BM25 and exposes matching tools for the next model call.\n\nSome of the tools, such as tools of MCP servers, may not have been provided to you upfront, and you should use this tool (\`${TOOL_SEARCH}\`) to search for the required tools. For MCP tool discovery, always use \`${TOOL_SEARCH}\`.`;

export interface ToolSearchHost {
	/** Every tool there is, with exposure. */
	all(): ExposedTool[];
	/** Names declared to the model now. */
	active(): string[];
	/** Declare these too, from the next call; recorded on the branch. */
	load(names: string[]): void;
}

export function makeToolSearchTool(host: ToolSearchHost): AgentTool<any> {
	return {
		name: TOOL_SEARCH,
		label: TOOL_SEARCH,
		description: TOOL_SEARCH_DESCRIPTION,
		parameters: obj({
			query: str({ description: "Search query for deferred tools." }),
			limit: opt(int({ description: `Maximum number of tools to return. Defaults to ${DEFAULT_LIMIT}.` })),
		}),
		execute: async (_id, params) => {
			const query = String(params.query ?? "").trim();
			if (!query) throw new Error("query must not be empty");
			const limit = params.limit ?? DEFAULT_LIMIT;
			if (!Number.isInteger(limit) || limit <= 0) throw new Error("limit must be a positive integer");
			const active = new Set(host.active());
			const candidates = host.all().filter((t) => (t.exposure === "codemode" || t.exposure === "deferred") && !active.has(t.name) && declarableSchema(t.parameters));
			const { searchCatalog } = await import("@earendil-works/pi-codemode/discovery");
			const catalog = {
				tools: candidates.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters as object, namespace: t.namespace?.name })),
				namespaces: [...new Map(candidates.flatMap((t) => (t.namespace ? [[t.namespace.name, t.namespace]] : []))).values()],
			};
			const matches = searchCatalog(catalog as never, query, limit).map((t) => t.name);
			if (matches.length) host.load(matches);
			const text = matches.length
				? `Loaded ${matches.length} tool${matches.length === 1 ? "" : "s"}. They are available from your next call:\n${matches.map((n) => `- ${n}: ${(candidates.find((t) => t.name === n)?.description ?? "").trim().split(/\r?\n/)[0]}`).join("\n")}`
				: "No matching tools found.";
			return { content: [{ type: "text", text }], details: { loaded: matches } };
		},
	};
}
