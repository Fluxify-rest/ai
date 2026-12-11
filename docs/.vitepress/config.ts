import { fileURLToPath } from "node:url";
import { type DefaultTheme, defineConfig } from "vitepress";
import llmstxt from "vitepress-plugin-llms";
import { frontmatterDefaults } from "./frontmatterDefaults";

// GitHub Pages serves the site under /ai/; DOCS_BASE overrides it for another host.
const BASE = process.env.DOCS_BASE ?? "/ai/";
const SITE_URL = "https://fluxify-rest.github.io";
const FLUXIFY_DOCS = "https://docs.fluxify.rest";
const DOCS_DIR = fileURLToPath(new URL("..", import.meta.url));

/** The sidebar, in the order llms.txt lists its sections. */
const sidebar: DefaultTheme.SidebarItem[] = [
	{
		text: "Introduction",
		items: [
			{ text: "Overview", link: "/" },
			{ text: "Getting Started", link: "/getting-started" },
		],
	},
	{
		text: "Blocks",
		items: [
			{ text: "LLM Call", link: "/blocks/llm-call" },
			{ text: "Agent", link: "/blocks/agent" },
			{ text: "Tool", link: "/blocks/tool" },
			{ text: "MCP Tools", link: "/blocks/mcp-tools" },
			{ text: "Lazy Tools", link: "/blocks/lazy-tools" },
			{ text: "Tool Approval", link: "/blocks/tool-approval" },
			{ text: "Compactor", link: "/blocks/compactor" },
			{ text: "Custom Compaction", link: "/blocks/custom-compaction" },
			{ text: "Memory", link: "/blocks/memory" },
			{ text: "Memory Migration", link: "/blocks/memory-migration" },
		],
	},
	{
		text: "Concepts",
		items: [
			{ text: "Memory Schema", link: "/concepts/memory-schema" },
			{ text: "Tool Approval", link: "/concepts/tool-approval" },
			{ text: "Tracing", link: "/concepts/tracing" },
			{ text: "Events and Transparency", link: "/concepts/events" },
			{ text: "Compaction", link: "/concepts/compaction" },
		],
	},
];

// https://vitepress.dev/reference/site-config
export default defineConfig({
	title: "Fluxify AI",
	description: "Official AI agent blocks for Fluxify: model calls, agents, tools and memory.",
	lang: "en-US",
	base: BASE,
	ignoreDeadLinks: false,
	sitemap: { hostname: `${SITE_URL}${BASE}` },
	head: [
		// head tags don't get the base added
		["link", { rel: "icon", type: "image/x-icon", href: `${BASE}assets/favicon.ico` }],
		["link", { rel: "icon", type: "image/png", href: `${BASE}assets/logo.png` }],
		["meta", { name: "theme-color", content: "#000000" }],
	],
	themeConfig: {
		logo: "/assets/logo.png",
		siteTitle: "Fluxify AI",
		nav: [
			{ text: "Getting Started", link: "/getting-started" },
			{ text: "Blocks", items: sidebar[1].items ?? [] },
			{ text: "Concepts", items: sidebar[2].items ?? [] },
			{ text: "Fluxify Docs", link: FLUXIFY_DOCS },
		],
		sidebar,
		editLink: {
			pattern: "https://github.com/Fluxify-rest/ai/edit/main/docs/:path",
			text: "Edit this page on GitHub",
		},
		socialLinks: [{ icon: "github", link: "https://github.com/Fluxify-rest/ai" }],
		footer: {
			message: "An official Fluxify plugin.",
			copyright: "Copyright © 2026 Fluxify",
		},
		search: { provider: "local" },
		outline: { level: [2, 3], label: "On This Page" },
		docFooter: { prev: "Previous", next: "Next" },
		lastUpdated: { text: "Last updated" },
	},
	vite: {
		plugins: [
			// runs before llmstxt reads the page
			frontmatterDefaults(DOCS_DIR),
			// llms.txt index, llms-full.txt and a .md copy of every page, for AI agents
			// the plugin adds the base to every link itself
			llmstxt({ domain: SITE_URL, sidebar, excludeIndexPage: false }),
		],
	},
});
