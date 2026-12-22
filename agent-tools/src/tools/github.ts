import { Octokit } from "@octokit/rest";
import type { Tool } from "@zero/agent-types";
import { withRetry, isTransientError } from "../shared/retry.js";

let octokit: Octokit | null = null;
let cachedToken: string | undefined;

function getOctokit(token?: string): Octokit {
  const t = token ?? "";
  if (!octokit || cachedToken !== t) {
    octokit = new Octokit(t ? { auth: t } : {});
    cachedToken = t;
  }
  return octokit;
}

/** Settings 热加载：清空 Octokit 单例以便下次用新 token 构造 */
export function resetGitHubOctokit(): void {
  octokit = null;
  cachedToken = undefined;
}

export function createGitHubSearchTool(token?: string): Tool {
  return {
    definition: {
      name: "github_search",
      description: "Search GitHub repositories by keyword. Returns name, URL, description, stars, and topics.",
      input_schema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query for GitHub repositories" },
          sort: { type: "string", enum: ["stars", "updated"], description: "Sort order (default: stars)" },
          max: { type: "number", description: "Maximum number of results (default: 5, max: 10)" },
        },
        required: ["query"],
      },
    },
    execute: async (params) => {
      try {
        const oct = getOctokit(token);
        const max = Math.min((params.max as number) || 5, 10);
        const sort = (params.sort as "stars" | "updated") || "stars";
        const { data } = await oct.search.repos({
          q: params.query as string,
          sort,
          per_page: max,
        });
        const results = data.items.map((repo) => ({
          name: repo.name,
          full_name: repo.full_name,
          description: repo.description,
          html_url: repo.html_url,
          stargazers_count: repo.stargazers_count,
          topics: repo.topics,
          language: repo.language,
          updated_at: repo.updated_at,
        }));
        return { success: true, data: { total: data.total_count, results } };
      } catch (e) {
        return { success: false, data: null, error: String(e) };
      }
    },
  };
}
