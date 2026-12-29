import {
  isStudioExploreRecordRemixResult,
  parseStudioExploreListInput,
  parseStudioExploreRecordRemixInput,
  readStudioExploreList,
  type StudioExploreListInput,
  type StudioExploreListResult,
  type StudioExploreRecordRemixInput,
  type StudioExploreRecordRemixResult,
} from "@openbot/contracts/studio-explore";
import { sourceText } from "@openbot/i18n/source";

export interface StudioExploreCatalog {
  list: (input?: StudioExploreListInput) => Promise<StudioExploreListResult>;
  recordRemix: (input: StudioExploreRecordRemixInput) => Promise<StudioExploreRecordRemixResult>;
}

const CATALOG_PATH = "/v1/studio/explore/apps";
const BROWSER_CATALOG_PATH = `/api/browser${CATALOG_PATH}`;

function exploreQueryParams(input: StudioExploreListInput): URLSearchParams {
  const params = new URLSearchParams();
  if (input.query) params.set("query", input.query);
  if (input.category) params.set("category", input.category);
  if (input.sort) params.set("sort", input.sort);
  if (input.cursor) params.set("cursor", input.cursor);
  if (input.limit !== undefined) params.set("limit", String(input.limit));
  return params;
}

export function createStudioExploreCatalog(request: typeof fetch): StudioExploreCatalog {
  const failure = sourceText("error.marketplace.catalogLoadFailed");
  return {
    async list(input) {
      const parsed = parseStudioExploreListInput(input);
      const params = exploreQueryParams(parsed);
      const query = params.toString();
      const path = query ? `${CATALOG_PATH}?${query}` : CATALOG_PATH;
      const response = await request(path, { method: "GET", headers: { accept: "application/json" } });
      if (!response.ok) throw new Error(failure);
      const list = readStudioExploreList(await response.json());
      if (!list) throw new Error(failure);
      return list;
    },
    async recordRemix(input) {
      const parsed = parseStudioExploreRecordRemixInput(input);
      const response = await request(`${BROWSER_CATALOG_PATH}/${encodeURIComponent(parsed.appId)}/remix`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "X-OpenBot-Browser": "1" },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({ receiptId: parsed.receiptId }),
      });
      if (!response.ok) return { ok: false };
      const value = await response.json().catch(() => null);
      return isStudioExploreRecordRemixResult(value) ? value : { ok: false };
    },
  };
}
