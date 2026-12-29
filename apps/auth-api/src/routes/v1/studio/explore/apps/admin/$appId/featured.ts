import { integerInRange } from "@openbot/contracts/ipc-bounded-values";
import { isBoolean } from "@openbot/contracts/runtime-values";
import { createFileRoute } from "@tanstack/solid-router";
import { Effect } from "effect";
import { runApiResponse } from "../../../../../../../server/effect-runtime";
import { readJsonObject } from "../../../../../../../server/json-body";
import {
  apiError,
  enforceMarketplaceMutationRateLimit,
  json,
  requestStudioExplore,
  requireSkillsAdmin,
  studioExploreErrorResponse,
} from "../../../../../../../server/request-auth";

export const Route = createFileRoute("/v1/studio/explore/apps/admin/$appId/featured")({
  server: {
    handlers: {
      PATCH: ({ request, params }) =>
        runApiResponse(
          Effect.gen(function* () {
            if (!(yield* requireSkillsAdmin(request))) {
              return apiError(401, "unauthorized", "Admin access is required.");
            }
            yield* enforceMarketplaceMutationRateLimit("mutation", "marketplace-admin");
            const value = yield* readJsonObject(request);
            if (!isBoolean(value.featured)) {
              return apiError(400, "invalid_featured", "A featured state is required.");
            }
            let spotlightRank: number | null | undefined;
            if (value.spotlightRank !== undefined) {
              if (value.spotlightRank === null) {
                spotlightRank = null;
              } else if (integerInRange(value.spotlightRank, 0, 100)) {
                spotlightRank = value.spotlightRank;
              } else {
                return apiError(400, "invalid_spotlight_rank", "The spotlight rank must be an integer from 0 to 100.");
              }
            }
            yield* requestStudioExplore().setFeatured(params.appId, {
              featured: value.featured,
              ...(spotlightRank !== undefined ? { spotlightRank } : {}),
            });
            return json({ updated: true });
          }),
          studioExploreErrorResponse,
        ),
    },
  },
});
