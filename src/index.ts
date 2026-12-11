import { plugin } from "@fluxify/sdk";
import agent from "./blocks/agent/agent";
import compactor from "./blocks/compaction/compactor";
import customCompaction from "./blocks/compaction/custom";
import llmCall from "./blocks/llm/call";
import memory from "./blocks/memory/memory";
import memoryMigration from "./blocks/memory/migration";
import toolApproval from "./blocks/tools/approval";
import lazyTools from "./blocks/tools/lazy";
import mcpTools from "./blocks/tools/mcp";
import tool from "./blocks/tools/tool";

export default plugin({
	// permanent: a different name is a different plugin
	name: "fluxify/ai",
	url: "https://github.com/Fluxify-rest/ai",
	description: "Official AI agent blocks for Fluxify",
	// the plugin's folder in the block picker, and the folder of every fluxify plugin
	icon: "./icons/plugin.svg",
	scopeIcon: "./icons/scope.svg",
	// what the plugin ships: the build includes these and nothing else
	blocks: [
		llmCall,
		agent,
		tool,
		mcpTools,
		lazyTools,
		toolApproval,
		compactor,
		customCompaction,
		memory,
		memoryMigration,
	],
	triggers: [],
	integrations: [],
});
