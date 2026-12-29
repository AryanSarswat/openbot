import {
  clampExploreAspectRatio,
  STUDIO_EXPLORE_DEFAULT_LIMIT,
  type StudioExploreApp,
  type StudioExploreHostInput,
  type StudioExploreHostResult,
  type StudioExploreListInput,
  type StudioExploreListResult,
  type StudioExploreRecordRemixInput,
  type StudioExploreRecordRemixResult,
} from "@openbot/contracts/studio-explore";
import ambientFocusDeskHtml from "../../../../catalog/studio-explore/apps/ambient-focus-desk.html?raw";
import brandPaletteStudioHtml from "../../../../catalog/studio-explore/apps/brand-palette-studio.html?raw";
import customerNpsCheckinHtml from "../../../../catalog/studio-explore/apps/customer-nps-checkin.html?raw";
import decisionMatrixHtml from "../../../../catalog/studio-explore/apps/decision-matrix.html?raw";
import lilyLeapHtml from "../../../../catalog/studio-explore/apps/lily-leap.html?raw";
import onboardingChecklistHtml from "../../../../catalog/studio-explore/apps/onboarding-checklist.html?raw";
import planetPipHtml from "../../../../catalog/studio-explore/apps/planet-pip.html?raw";
import powderPenguinHtml from "../../../../catalog/studio-explore/apps/powder-penguin.html?raw";
import pricingTierBuilderHtml from "../../../../catalog/studio-explore/apps/pricing-tier-builder.html?raw";
import puffinPassHtml from "../../../../catalog/studio-explore/apps/puffin-pass.html?raw";
import pulseSurveyHtml from "../../../../catalog/studio-explore/apps/pulse-survey.html?raw";
import roiCalculatorHtml from "../../../../catalog/studio-explore/apps/roi-calculator.html?raw";
import securityReadinessQuizHtml from "../../../../catalog/studio-explore/apps/security-readiness-quiz.html?raw";
import sprintRetroHtml from "../../../../catalog/studio-explore/apps/sprint-retro.html?raw";
import sugarStackHtml from "../../../../catalog/studio-explore/apps/sugar-stack.html?raw";
import ambientFocusDeskCover from "../../../../catalog/studio-explore/covers/ambient-focus-desk.webp";
import brandPaletteStudioCover from "../../../../catalog/studio-explore/covers/brand-palette-studio.webp";
import customerNpsCheckinCover from "../../../../catalog/studio-explore/covers/customer-nps-checkin.webp";
import decisionMatrixCover from "../../../../catalog/studio-explore/covers/decision-matrix.webp";
import lilyLeapCover from "../../../../catalog/studio-explore/covers/lily-leap.webp";
import onboardingChecklistCover from "../../../../catalog/studio-explore/covers/onboarding-checklist.webp";
import planetPipCover from "../../../../catalog/studio-explore/covers/planet-pip.webp";
import powderPenguinCover from "../../../../catalog/studio-explore/covers/powder-penguin.webp";
import pricingTierBuilderCover from "../../../../catalog/studio-explore/covers/pricing-tier-builder.webp";
import puffinPassCover from "../../../../catalog/studio-explore/covers/puffin-pass.webp";
import pulseSurveyCover from "../../../../catalog/studio-explore/covers/pulse-survey.webp";
import roiCalculatorCover from "../../../../catalog/studio-explore/covers/roi-calculator.webp";
import securityReadinessQuizCover from "../../../../catalog/studio-explore/covers/security-readiness-quiz.webp";
import sprintRetroCover from "../../../../catalog/studio-explore/covers/sprint-retro.webp";
import sugarStackCover from "../../../../catalog/studio-explore/covers/sugar-stack.webp";
import { STUDIO_EXPLORE_SEED_APPS, STUDIO_EXPLORE_SEED_OWNER } from "../../../../catalog/studio-explore/manifest";

const SEED_HTML_BY_SLUG: Readonly<Record<string, string>> = {
  "pulse-survey": pulseSurveyHtml,
  "roi-calculator": roiCalculatorHtml,
  "puffin-pass": puffinPassHtml,
  "sugar-stack": sugarStackHtml,
  "lily-leap": lilyLeapHtml,
  "planet-pip": planetPipHtml,
  "powder-penguin": powderPenguinHtml,
  "sprint-retro": sprintRetroHtml,
  "pricing-tier-builder": pricingTierBuilderHtml,
  "decision-matrix": decisionMatrixHtml,
  "onboarding-checklist": onboardingChecklistHtml,
  "security-readiness-quiz": securityReadinessQuizHtml,
  "customer-nps-checkin": customerNpsCheckinHtml,
  "brand-palette-studio": brandPaletteStudioHtml,
  "ambient-focus-desk": ambientFocusDeskHtml,
};

const SEED_COVER_BY_SLUG: Readonly<Record<string, string>> = {
  "pulse-survey": pulseSurveyCover,
  "roi-calculator": roiCalculatorCover,
  "puffin-pass": puffinPassCover,
  "sugar-stack": sugarStackCover,
  "lily-leap": lilyLeapCover,
  "planet-pip": planetPipCover,
  "powder-penguin": powderPenguinCover,
  "sprint-retro": sprintRetroCover,
  "pricing-tier-builder": pricingTierBuilderCover,
  "decision-matrix": decisionMatrixCover,
  "onboarding-checklist": onboardingChecklistCover,
  "security-readiness-quiz": securityReadinessQuizCover,
  "customer-nps-checkin": customerNpsCheckinCover,
  "brand-palette-studio": brandPaletteStudioCover,
  "ambient-focus-desk": ambientFocusDeskCover,
};

function initialExploreApps(): StudioExploreApp[] {
  const now = Date.now();
  return STUDIO_EXPLORE_SEED_APPS.map((entry) => {
    const publishedAt = new Date(now - entry.daysAgo * 86_400_000).toISOString();
    const updatedAt = new Date(now - entry.daysAgo * 86_400_000 + 3_600_000).toISOString();
    return {
      id: entry.id,
      siteId: entry.siteId,
      url: `https://${entry.hostname}/`,
      title: entry.title,
      description: entry.description,
      category: entry.category,
      coverUrl: SEED_COVER_BY_SLUG[entry.slug] ?? null,
      coverAspectRatio: entry.coverAspectRatio,
      allowsRemix: true,
      remixes: 0,
      featured: entry.featured,
      spotlightRank: entry.spotlightRank,
      creatorName: STUDIO_EXPLORE_SEED_OWNER.name,
      creatorAvatarUrl: null,
      publishedAt,
      updatedAt,
      previewHtml: SEED_HTML_BY_SLUG[entry.slug],
    };
  });
}

export interface MockSharedSite {
  url: string;
  current: boolean;
  live: boolean;
  liveCreditCap: number;
  liveCreditsUsed: number;
}

export function createMockStudioExplore(options: {
  getAgentName: (agentId: string) => string;
  sites: Map<string, MockSharedSite>;
  siteLimit: number;
}) {
  let siteLimit = options.siteLimit;
  const isFull = (agentId: string) => !options.sites.has(agentId) && options.sites.size >= siteLimit;
  const usage = (agentId: string) => {
    const site = options.sites.get(agentId);
    return {
      live: site?.live ?? false,
      liveCreditCap: site?.liveCreditCap ?? 0,
      liveCreditsUsed: site?.liveCreditsUsed ?? 0,
    };
  };
  const catalog = initialExploreApps();
  const byAgent = new Map<string, string>();
  const remixReceipts = new Set<string>();

  return {
    list(input?: StudioExploreListInput): StudioExploreListResult {
      const query = input?.query?.trim().toLowerCase() ?? "";
      const category = input?.category;
      const sort = input?.sort ?? "trending";
      const limit = input?.limit ?? STUDIO_EXPLORE_DEFAULT_LIMIT;
      let items = catalog.filter((app) => {
        if (category && app.category !== category) return false;
        if (
          query &&
          !app.title.toLowerCase().includes(query) &&
          !app.description.toLowerCase().includes(query) &&
          !app.creatorName.toLowerCase().includes(query)
        )
          return false;
        return true;
      });
      if (sort === "remixes") {
        items = [...items].sort((a, b) => b.remixes - a.remixes || b.updatedAt.localeCompare(a.updatedAt));
      } else if (sort === "newest") {
        items = [...items].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
      } else {
        items = [...items].sort(
          (a, b) =>
            Number(b.featured) - Number(a.featured) ||
            (a.spotlightRank ?? 999) - (b.spotlightRank ?? 999) ||
            b.remixes - a.remixes,
        );
      }
      const offset = input?.cursor ? Number.parseInt(input.cursor, 10) || 0 : 0;
      const page = items.slice(offset, offset + limit);
      const nextCursor = offset + limit < items.length ? String(offset + limit) : null;
      return { items: page.map((item) => ({ ...item })), nextCursor, total: items.length };
    },
    recordRemix(input: StudioExploreRecordRemixInput): StudioExploreRecordRemixResult {
      const app = catalog.find((item) => item.id === input.appId);
      if (!app) return { ok: false };
      if (!remixReceipts.has(input.receiptId)) {
        remixReceipts.add(input.receiptId);
        app.remixes += 1;
      }
      return { ok: true, remixes: app.remixes };
    },
    host(input: StudioExploreHostInput): StudioExploreHostResult {
      const existingId = byAgent.get(input.agentId);
      const existing = existingId ? catalog.find((item) => item.id === existingId) : undefined;
      if (input.kind === "statuses") {
        return {
          kind: "statuses",
          items: [...options.sites].map(([agentId, site]) => ({
            agentId,
            url: site.url,
            current: site.current,
            public: byAgent.has(agentId),
            live: site.live,
            liveCreditCap: site.liveCreditCap,
            liveCreditsUsed: site.liveCreditsUsed,
          })),
        };
      }
      if (input.kind === "liveBudget") {
        const site = options.sites.get(input.agentId);
        if (!site) return { kind: "unavailable" };
        site.liveCreditCap = input.liveCreditCap;
        return {
          kind: "liveBudget",
          liveCreditCap: site.liveCreditCap,
          liveCreditsUsed: site.liveCreditsUsed,
        };
      }
      if (input.kind === "buySiteSlot") {
        const added = input.slots ?? 1;
        siteLimit += added;
        return { kind: "slotAdded", addedSlots: added, extraSlots: added, creditsCharged: added * 5 };
      }
      if (input.kind === "status") {
        if (!existing) return { kind: "unlisted", ...usage(input.agentId) };
        return {
          kind: "published",
          appId: existing.id,
          url: existing.url,
          title: existing.title,
          description: existing.description,
          category: existing.category,
          coverUrl: existing.coverUrl,
          coverAspectRatio: existing.coverAspectRatio,
          allowsRemix: existing.allowsRemix,
          remixes: existing.remixes,
          featured: existing.featured,
          expiresAt: 0,
          current: options.sites.get(input.agentId)?.current ?? true,
          updatedAt: existing.updatedAt,
          ...usage(input.agentId),
        };
      }
      if (input.kind === "unpublish") {
        if (existingId) {
          byAgent.delete(input.agentId);
          const index = catalog.findIndex((item) => item.id === existingId);
          if (index >= 0) catalog.splice(index, 1);
        }
        return { kind: "unlisted", ...usage(input.agentId) };
      }
      const description = input.description.trim();
      if (!description) return { kind: "refused", problem: "description" };
      const now = new Date().toISOString();
      const expiresAt = 0;
      const title = input.title?.trim() || options.getAgentName(input.agentId);
      const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, "-")
        .replace(/^-|-$/gu, "")
        .slice(0, 24);
      if (isFull(input.agentId)) return { kind: "refused", problem: "limit" };
      const shared = options.sites.get(input.agentId);
      const url = shared?.url ?? existing?.url ?? `https://${slug || "studio-app"}-4f2a.openbot.site/`;
      const coverUrl =
        input.coverBase64 && input.coverMimeType
          ? `data:${input.coverMimeType};base64,${input.coverBase64}`
          : input.keepCover === false
            ? null
            : (existing?.coverUrl ?? null);
      const aspectRatio =
        input.coverAspectRatio !== undefined
          ? clampExploreAspectRatio(input.coverAspectRatio)
          : (existing?.coverAspectRatio ?? 1.333);
      options.sites.set(input.agentId, {
        url,
        current: true,
        live: shared?.live ?? true,
        liveCreditCap: shared?.liveCreditCap ?? 0,
        liveCreditsUsed: shared?.liveCreditsUsed ?? 0,
      });
      if (existing) {
        existing.title = title;
        existing.description = description;
        existing.category = input.category;
        existing.allowsRemix = input.allowsRemix;
        existing.coverUrl = coverUrl;
        existing.coverAspectRatio = aspectRatio;
        existing.updatedAt = now;
        return {
          kind: "published",
          appId: existing.id,
          url: existing.url,
          title: existing.title,
          description: existing.description,
          category: existing.category,
          coverUrl: existing.coverUrl,
          coverAspectRatio: existing.coverAspectRatio,
          allowsRemix: existing.allowsRemix,
          remixes: existing.remixes,
          featured: existing.featured,
          expiresAt,
          current: true,
          updatedAt: existing.updatedAt,
          ...usage(input.agentId),
        };
      }
      const created: StudioExploreApp = {
        id: `explore-${input.agentId}`,
        siteId: `site-${input.agentId}`,
        url,
        title,
        description,
        category: input.category,
        coverUrl,
        coverAspectRatio: aspectRatio,
        allowsRemix: input.allowsRemix,
        remixes: 0,
        featured: false,
        spotlightRank: null,
        creatorName: "You",
        creatorAvatarUrl: null,
        publishedAt: now,
        updatedAt: now,
        owned: true,
        previewHtml: pulseSurveyHtml,
      };
      catalog.unshift(created);
      byAgent.set(input.agentId, created.id);
      return {
        kind: "published",
        appId: created.id,
        url: created.url,
        title: created.title,
        description: created.description,
        category: created.category,
        coverUrl: created.coverUrl,
        coverAspectRatio: created.coverAspectRatio,
        allowsRemix: created.allowsRemix,
        remixes: created.remixes,
        featured: created.featured,
        expiresAt,
        current: true,
        updatedAt: created.updatedAt,
        ...usage(input.agentId),
      };
    },
    isFull,
    stopAgent(agentId: string) {
      const existingId = byAgent.get(agentId);
      if (!existingId) return;
      byAgent.delete(agentId);
      const index = catalog.findIndex((item) => item.id === existingId);
      if (index >= 0) catalog.splice(index, 1);
    },
  };
}
