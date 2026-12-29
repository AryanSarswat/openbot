import { parseStudioExploreHostInput, STUDIO_EXPLORE_COVER_BASE64_LIMIT } from "@openbot/contracts/studio-explore";
import { STUDIO_EXPLORE_CAPABILITY, STUDIO_EXPLORE_ROUTE } from "@openbot/contracts/team-protocol/studio-explore-v1";
import { sourceText } from "@openbot/i18n/source";
import { runCauseEffect } from "../../backend/effect-boundary";
import type { TeamApiAgents } from "./dependencies";
import { HttpError } from "./http-error";
import type { RouteOutcome, TeamApiRequestContext } from "./request-context";
import { readJson, requireAdmin, requireAgentLevel, validInput } from "./request-helpers";

const STUDIO_EXPLORE_JSON_LIMIT = STUDIO_EXPLORE_COVER_BASE64_LIMIT + 65_536;

export async function routeStudioExplore(
  context: TeamApiRequestContext,
  agents: Pick<TeamApiAgents, "studioExplore" | "listAgents">,
  hiddenAgentIds: ReadonlySet<string>,
): Promise<RouteOutcome> {
  const { method, url, capabilities, request, json } = context;
  if (method !== "POST" || url.pathname !== STUDIO_EXPLORE_ROUTE) return "unmatched";
  if (!capabilities.has(STUDIO_EXPLORE_CAPABILITY) || !agents.studioExplore)
    throw new HttpError(400, sourceText("error.team.requestFailed"));
  const body = await readJson(request, STUDIO_EXPLORE_JSON_LIMIT);
  const input = validInput(parseStudioExploreHostInput, body, sourceText("error.team.requestFailed"));
  const { agentId } = input;
  if (hiddenAgentIds.has(agentId) || !agents.listAgents().some((agent) => agent.id === agentId))
    throw new HttpError(404, sourceText("error.team.agentNotFound"));
  requireAgentLevel(context, agentId, "chat");
  if (input.kind === "liveBudget" || input.kind === "buySiteSlot") requireAdmin(context.member);
  const result = await runCauseEffect(agents.studioExplore(input));
  if (result.kind === "statuses") {
    return json(200, {
      kind: "statuses",
      items: result.items.filter((item) => !hiddenAgentIds.has(item.agentId)),
    });
  }
  return json(200, result);
}
