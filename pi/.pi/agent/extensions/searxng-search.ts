/**
 * SearXNG Web Search Tool
 *
 * Adds a `web_search` tool the LLM can call to search the web through a
 * self-hosted SearXNG instance. The instance URL is read from the
 * `SEARXNG_URL` environment variable (with optional `SEARXNG_API_KEY`
 * if you protect your instance behind a token) and defaults to
 * https://searxng.lpwlinux.xyz/.
 *
 * SearXNG can return results as JSON (`format=json`) or as an HTML page.
 * This extension prefers JSON (cheaper to parse, richer fields) and falls
 * back to scraping the HTML results page when the JSON endpoint is
 * unavailable (e.g. the `json` output format is disabled in settings.yml,
 * which returns HTTP 403).
 *
 * Setup:
 *   1. This file is auto-discovered from ~/.pi/agent/extensions/.
 *   2. (Optional) To enable JSON output on your SearXNG instance, in
 *      settings.yml set:
 *          search:
 *            formats:
 *              - html
 *              - json
 *   3. (Optional) export SEARXNG_URL and SEARXNG_API_KEY if you changed
 *      the instance or protected it.
 *   4. Restart pi (or /reload). The `web_search` tool becomes available.
 */

import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_SEARXNG_URL = "https://searxng.lpwlinux.xyz/";

interface SearxngJsonResult {
	title?: string;
	url?: string;
	content?: string;
	engines?: string[];
	score?: number;
	category?: string;
}

interface SearxngJsonResponse {
	results?: SearxngJsonResult[];
	number_of_results?: number;
	unresponsive_engines?: unknown;
}

interface ParsedResult {
	title: string;
	url: string;
	snippet: string;
	engines: string[];
}

function baseurl(): string {
	const u = (process.env.SEARXNG_URL ?? DEFAULT_SEARXNG_URL).trim();
	return u.endsWith("/") ? u : u + "/";
}

function authHeaders(): Record<string, string> {
	const headers: Record<string, string> = {
		"User-Agent": "pi-coding-agent/searxng-search",
		"Accept-Language": "en-US,en;q=0.9",
	};
	const key = process.env.SEARXNG_API_KEY;
	if (key) headers["Authorization"] = `Bearer ${key}`;
	return headers;
}

/** Decode HTML entities and strip tags from a fragment. */
function decodeHtml(s: string): string {
	return s
		.replace(/<[^>]*>/g, "")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&nbsp;/g, " ")
		.replace(/&#x27;/g, "'")
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
		.replace(/\s+/g, " ")
		.trim();
}

function attr(html: string, tag: RegExp): string | undefined {
	const m = html.match(tag);
	return m ? decodeHtml(m[1]) : undefined;
}

/** Parse the SearXNG HTML results page as a fallback when JSON is disabled. */
function parseHtml(html: string): ParsedResult[] {
	const results: ParsedResult[] = [];
	const articles = html.match(/<article class="result[^"]*">[\s\S]*?<\/article>/g) ?? [];
	for (const art of articles) {
		// First <a href="..."> inside <h3> is the result link+title.
		const h3 = art.match(/<h3>[\s\S]*?<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
		if (!h3) continue;
		const url = decodeHtml(h3[1]);
		const title = decodeHtml(h3[2]);
		if (!url || !title) continue;

		const snippet =
			attr(art, /<p class="content">([\s\S]*?)<\/p>/) ??
			attr(art, /<p>([\s\S]*?)<\/p>/) ??
			"";

		const engines: string[] = [];
		const enginesMatch = art.match(/<div class="engines">([\s\S]*?)<\/div>/);
		if (enginesMatch) {
			const spans = enginesMatch[1].match(/<span>([\s\S]*?)<\/span>/g) ?? [];
			for (const sp of spans) {
				const e = decodeHtml(sp);
				if (e) engines.push(e);
			}
		}

		results.push({ title, url, snippet, engines });
	}
	return results;
}

async function searchSearxng(
	query: string,
	opts: {
		categories?: string;
		timeRange?: string;
		language?: string;
		safeSearch?: number;
		limit: number;
		signal?: AbortSignal;
	},
): Promise<{ results: ParsedResult[]; via: "json" | "html" }> {
	const base = baseurl();
	const params = new URLSearchParams({
		q: query,
		safesearch: String(opts.safeSearch ?? 0),
	});
	if (opts.categories) params.set("categories", opts.categories);
	if (opts.timeRange) params.set("time_range", opts.timeRange);
	if (opts.language) params.set("language", opts.language);

	// Try JSON first.
	params.set("format", "json");
	const jsonRes = await fetch(`${base}search?${params.toString()}`, {
		headers: { ...authHeaders(), Accept: "application/json" },
		signal: opts.signal,
		redirect: "follow",
	});

	if (jsonRes.ok) {
		const data = (await jsonRes.json()) as SearxngJsonResponse;
		const results = (data.results ?? [])
			.filter((r) => r.url && r.title)
			.slice(0, opts.limit)
			.map<ParsedResult>((r) => ({
				title: decodeHtml(r.title ?? ""),
				url: r.url!,
				snippet: decodeHtml(r.content ?? ""),
				engines: r.engines ?? [],
			}));
		return { results, via: "json" };
	}

	// Fall back to HTML scraping.
	params.delete("format");
	const htmlRes = await fetch(`${base}search?${params.toString()}`, {
		headers: { ...authHeaders(), Accept: "text/html" },
		signal: opts.signal,
		redirect: "follow",
	});
	if (!htmlRes.ok) {
		throw new Error(
			`SearXNG request failed: JSON ${jsonRes.status} ${jsonRes.statusText}, HTML ${htmlRes.status} ${htmlRes.statusText}. ` +
				`Enable the "json" format in SearXNG settings.yml (search.formats: [html, json]) for best results.`,
		);
	}
	const html = await htmlRes.text();
	const results = parseHtml(html).slice(0, opts.limit);
	return { results, via: "html" };
}

function formatResults(results: ParsedResult[], via: string): string {
	if (results.length === 0) return "No results found.";
	const lines = results.map((r, i) => {
		const engines = r.engines.length ? ` [${r.engines.join(", ")}]` : "";
		const snippet = r.snippet ? `\n    ${r.snippet}` : "";
		return `${i + 1}. ${r.title}${engines}\n    ${r.url}${snippet}`;
	});
	return lines.join("\n\n") + `\n\n(_source: searxng, via ${via}_)`;
}

const webSearchTool = defineTool({
	name: "web_search",
	label: "Web Search",
	description:
		"Search the web using a self-hosted SearXNG instance. Returns a list of " +
		"result titles, URLs, and short snippets. Use this to look up current " +
		"information, documentation, package details, or anything not already in " +
		"context. Results are summaries only — read cited URLs (e.g. via the bash " +
		"tool with curl) when you need full content.",
	parameters: Type.Object({
		query: Type.String({ description: "The search query." }),
		categories: Type.Optional(
			Type.String({
				description:
					"Optional SearXNG category to restrict results, e.g. 'general', " +
					"'it', 'science', 'news', 'images', 'videos', 'files', 'packages', " +
					"'repos'. Defaults to general.",
			}),
		),
		time_range: Type.Optional(
			Type.String({
				description:
					"Optional time filter: 'day', 'week', 'month', or 'year'. Omit for no limit.",
			}),
		),
		language: Type.Optional(
			Type.String({
				description: "Optional language code, e.g. 'en', 'en-US', 'de'.",
			}),
		),
		limit: Type.Optional(
			Type.Number({
				description: "Max number of results to return (default 8, max 20).",
			}),
		),
	}),

	async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
		const limit = Math.min(Math.max(params.limit ?? 8, 1), 20);
		try {
			const { results, via } = await searchSearxng(params.query, {
				categories: params.categories,
				timeRange: params.time_range,
				language: params.language,
				limit,
				signal,
			});
			return {
				content: [{ type: "text", text: formatResults(results, via) }],
				details: {
					engine: "searxng",
					via,
					count: results.length,
					query: params.query,
				},
			};
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return {
				content: [{ type: "text", text: `Web search failed: ${message}` }],
				isError: true,
				details: { engine: "searxng", query: params.query },
			};
		}
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(webSearchTool);
}
