import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SHARED_GAME_DESCRIPTION } from "@openbot/contracts/artifact-links";
import { WEB_GAME_FILE } from "@openbot/contracts/game-studio";
import { hostedSiteDeploymentPrefix, hostedSiteRouteKey } from "@openbot/contracts/hosted-sites";
import { STUDIO_REMIX_FILE } from "../src/main/studio-remix";
import { APPS_D1_DATABASE, APPS_D1_TRUTH_SQL, readAppsD1Truth } from "./apps-d1-truth";
import { sqlStatements, withLocalWorkerStorage } from "./local-worker-storage";
import { loadStudioTemplates, STUDIO_TEMPLATES_COMMIT, type StudioTemplate } from "./studio-templates";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const authApiRoot = join(projectRoot, "apps", "auth-api");
const executableSuffix = process.platform === "win32" ? ".exe" : "";
const wrangler = join(projectRoot, "node_modules", ".bin", `wrangler${executableSuffix}`);

const productionDatabase = "openbot-auth";
const productionSkillsBucket = "openbot-skills";
const productionSitesBucket = "openbot-sites";
const localSkillsBucket = "openbot-skills-test";
const localSitesBucket = "openbot-sites-test";

const STUDIO_EXPLORE_SEED_OWNER = {
  id: "openbot-production-catalog",
  identityKey: "openbot-production-catalog",
  email: "catalog@openbot.run",
  name: "OpenBot",
  avatarUrl: null,
};

interface SeedEntry extends Omit<StudioTemplate, "html" | "cover" | "slug"> {
  id: string;
  siteId: string;
  deploymentId: string;
  hostname: string;
}

interface BuiltSeedAsset {
  entry: SeedEntry;
  htmlBytes: Buffer;
  remixBytes: Buffer;
  coverBytes: Buffer;
  coverKey: string;
  routeManifestJson: string;
  siteManifestJson: string;
  totalBytes: number;
  requestHash: string;
}

function hostedSiteAssetKey(siteId: string, deploymentId: string, path: string): string {
  return `${hostedSiteDeploymentPrefix(siteId, deploymentId)}${path}`;
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function sql(value: string | number | null): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${value.replaceAll("'", "''")}'`;
}

const SEED_SITE_TTL_MS = 10 * 365 * 86_400_000;

function buildSeedAssets(templates: readonly StudioTemplate[], expiresAt: number): BuiltSeedAsset[] {
  const accountKey = sha256Hex(STUDIO_EXPLORE_SEED_OWNER.id).slice(0, 16);
  const assets: BuiltSeedAsset[] = [];

  for (const { slug, html: htmlBytes, cover: coverBytes, ...template } of templates) {
    const remixJson = JSON.stringify({
      version: 1,
      name: template.title,
      files: [{ path: WEB_GAME_FILE, data: htmlBytes.toString("base64") }],
    });
    const remixBytes = Buffer.from(remixJson, "utf8");
    const entry: SeedEntry = {
      ...template,
      id: `openbot-explore-${slug}`,
      siteId: `openbot-explore-site-${slug}`,
      deploymentId: `openbot-explore-dep-${slug}-${sha256Hex(remixBytes).slice(0, 12)}`,
      hostname: `${slug}.openbot.site`,
    };
    const htmlKey = hostedSiteAssetKey(entry.siteId, entry.deploymentId, WEB_GAME_FILE);
    const remixKey = hostedSiteAssetKey(entry.siteId, entry.deploymentId, STUDIO_REMIX_FILE);
    const coverKey = `studio-explore/${entry.id}/seed-${sha256Hex(coverBytes).slice(0, 12)}.cover`;

    const siteManifest = [
      { path: WEB_GAME_FILE, size: htmlBytes.byteLength, mimeType: "text/html; charset=utf-8" },
      { path: STUDIO_REMIX_FILE, size: remixBytes.byteLength, mimeType: "application/json; charset=utf-8" },
    ];
    const routeManifest = {
      version: 1,
      accountKey,
      status: "active",
      siteId: entry.siteId,
      deploymentId: entry.deploymentId,
      expiresAt,
      spaFallback: false,
      files: {
        [WEB_GAME_FILE]: { key: htmlKey, size: htmlBytes.byteLength, mimeType: "text/html; charset=utf-8" },
        [STUDIO_REMIX_FILE]: {
          key: remixKey,
          size: remixBytes.byteLength,
          mimeType: "application/json; charset=utf-8",
        },
      },
    };
    const siteManifestJson = JSON.stringify(siteManifest);
    assets.push({
      entry,
      htmlBytes,
      remixBytes,
      coverBytes,
      coverKey,
      routeManifestJson: JSON.stringify(routeManifest),
      siteManifestJson,
      totalBytes: htmlBytes.byteLength + remixBytes.byteLength,
      requestHash: sha256Hex(`${entry.siteId}:${entry.deploymentId}:${siteManifestJson}`),
    });
  }

  return assets;
}

function ownerSql(now: number): string {
  return `INSERT INTO users(id, identity_key, email, name, avatar_url, created_at, updated_at) VALUES (${sql(STUDIO_EXPLORE_SEED_OWNER.id)}, ${sql(STUDIO_EXPLORE_SEED_OWNER.identityKey)}, ${sql(STUDIO_EXPLORE_SEED_OWNER.email)}, ${sql(STUDIO_EXPLORE_SEED_OWNER.name)}, ${sql(STUDIO_EXPLORE_SEED_OWNER.avatarUrl)}, ${now}, ${now}) ON CONFLICT(id) DO UPDATE SET identity_key = excluded.identity_key, email = excluded.email, name = excluded.name, avatar_url = excluded.avatar_url, updated_at = excluded.updated_at;`;
}

function ownerProfileSql(): string {
  return `INSERT INTO apps_user_profiles(user_id, name, avatar_url) VALUES (${sql(STUDIO_EXPLORE_SEED_OWNER.id)}, ${sql(STUDIO_EXPLORE_SEED_OWNER.name)}, ${sql(STUDIO_EXPLORE_SEED_OWNER.avatarUrl)}) ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, avatar_url = excluded.avatar_url;`;
}

function exploreStatements(assets: readonly BuiltSeedAsset[], now: number, expiresAt: number): string[] {
  const statements: string[] = [];
  const activeIds = assets.map((asset) => sql(asset.entry.id)).join(", ");
  if (activeIds) {
    statements.push(
      `UPDATE studio_explore_apps SET unpublished_at = ${now}, updated_at = ${now} WHERE owner_user_id = ${sql(STUDIO_EXPLORE_SEED_OWNER.id)} AND id LIKE 'openbot-explore-%' AND id NOT IN (${activeIds}) AND unpublished_at IS NULL;`,
    );
  }

  for (const asset of assets) {
    const { entry } = asset;
    const createdAt = now - entry.daysAgo * 86_400_000;
    const updatedAt = createdAt + 3_600_000;

    statements.push(
      `INSERT INTO hosted_sites(id, user_id, server_id, hostname, title, description, framework, spa_fallback, status, current_deployment_id, created_at, updated_at, expires_at, deleted_at, blocked_at, route_synced_at) VALUES (${sql(entry.siteId)}, ${sql(STUDIO_EXPLORE_SEED_OWNER.id)}, NULL, ${sql(entry.hostname)}, ${sql(entry.title)}, ${sql(SHARED_GAME_DESCRIPTION)}, 'vanilla', 0, 'active', ${sql(entry.deploymentId)}, ${createdAt}, ${updatedAt}, ${expiresAt}, NULL, NULL, ${now}) ON CONFLICT(id) DO UPDATE SET hostname = excluded.hostname, title = excluded.title, description = excluded.description, status = 'active', current_deployment_id = excluded.current_deployment_id, expires_at = excluded.expires_at, deleted_at = NULL, blocked_at = NULL, route_synced_at = excluded.route_synced_at, updated_at = excluded.updated_at;`,
      `INSERT INTO site_deployments(id, site_id, user_id, status, base_deployment_id, file_count, total_bytes, manifest_json, site_title, site_description, site_framework, site_spa_fallback, idempotency_key, request_hash, created_at, upload_expires_at, activated_at) VALUES (${sql(entry.deploymentId)}, ${sql(entry.siteId)}, ${sql(STUDIO_EXPLORE_SEED_OWNER.id)}, 'active', NULL, 2, ${asset.totalBytes}, ${sql(asset.siteManifestJson)}, ${sql(entry.title)}, ${sql(SHARED_GAME_DESCRIPTION)}, 'vanilla', 0, ${sql(`seed:${entry.deploymentId}`)}, ${sql(asset.requestHash)}, ${createdAt}, ${createdAt + 3_600_000}, ${updatedAt}) ON CONFLICT(id) DO UPDATE SET status = 'active', file_count = excluded.file_count, total_bytes = excluded.total_bytes, manifest_json = excluded.manifest_json, site_title = excluded.site_title, activated_at = excluded.activated_at;`,
      `INSERT INTO studio_explore_apps(id, owner_user_id, site_id, title, description, category, cover_key, cover_aspect_ratio, allows_remix, remixes, featured, spotlight_rank, show_creator_avatar, unpublished_at, created_at, updated_at) VALUES (${sql(entry.id)}, ${sql(STUDIO_EXPLORE_SEED_OWNER.id)}, ${sql(entry.siteId)}, ${sql(entry.title)}, ${sql(entry.description)}, ${sql(entry.category)}, ${sql(asset.coverKey)}, ${entry.coverAspectRatio}, 1, 0, ${entry.featured ? 1 : 0}, ${entry.spotlightRank}, 1, NULL, ${createdAt}, ${updatedAt}) ON CONFLICT(id) DO UPDATE SET title = excluded.title, description = excluded.description, category = excluded.category, cover_key = excluded.cover_key, cover_aspect_ratio = excluded.cover_aspect_ratio, allows_remix = 1, featured = excluded.featured, spotlight_rank = excluded.spotlight_rank, show_creator_avatar = 1, unpublished_at = NULL, updated_at = excluded.updated_at;`,
    );
  }

  return statements;
}

function createSingleDbSql(assets: readonly BuiltSeedAsset[], now: number, expiresAt: number): string {
  return `${["PRAGMA foreign_keys = ON;", ownerSql(now), ...exploreStatements(assets, now, expiresAt)].join("\n")}\n`;
}

function createSplitDbSql(
  assets: readonly BuiltSeedAsset[],
  now: number,
  expiresAt: number,
): { main: string; apps: string } {
  return {
    main: `${["PRAGMA foreign_keys = ON;", ownerSql(now)].join("\n")}\n`,
    apps: `${[ownerProfileSql(), ...exploreStatements(assets, now, expiresAt)].join("\n")}\n`,
  };
}

async function publishLocal(assets: readonly BuiltSeedAsset[], now: number, expiresAt: number): Promise<void> {
  const location = {
    config: join(authApiRoot, "wrangler.jsonc"),
    persistTo: join(authApiRoot, ".wrangler", "state"),
    buckets: [localSkillsBucket, localSitesBucket],
  };

  await withLocalWorkerStorage(location, async (storage) => {
    const skillsBucket = await storage.bucket(localSkillsBucket);
    const sitesBucket = await storage.bucket(localSitesBucket);

    for (const asset of assets) {
      const { entry } = asset;
      await sitesBucket.put(hostedSiteAssetKey(entry.siteId, entry.deploymentId, WEB_GAME_FILE), asset.htmlBytes, {
        httpMetadata: { contentType: "text/html; charset=utf-8" },
      });
      await sitesBucket.put(hostedSiteAssetKey(entry.siteId, entry.deploymentId, STUDIO_REMIX_FILE), asset.remixBytes, {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });
      await sitesBucket.put(hostedSiteRouteKey(entry.hostname), asset.routeManifestJson, {
        httpMetadata: { contentType: "application/json" },
      });
      await skillsBucket.put(asset.coverKey, asset.coverBytes, {
        httpMetadata: { contentType: "image/webp" },
      });
    }

    const main = await storage.database(productionDatabase);
    const apps = await storage.database(APPS_D1_DATABASE);
    const truth = await apps.prepare(APPS_D1_TRUTH_SQL).first<string>("truth");
    if (truth === "apps") {
      const split = createSplitDbSql(assets, now, expiresAt);
      await main.batch(sqlStatements(main, split.main));
      await apps.batch(sqlStatements(apps, split.apps));
    } else {
      await main.batch(sqlStatements(main, createSingleDbSql(assets, now, expiresAt)));
    }
  });
}

async function publishProduction(assets: readonly BuiltSeedAsset[], now: number, expiresAt: number): Promise<void> {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "openbot-studio-explore-publish-"));
  try {
    for (const asset of assets) {
      const { entry } = asset;
      const htmlPath = join(temporaryRoot, `${entry.id}.html`);
      const coverPath = join(temporaryRoot, `${entry.id}.webp`);
      const remixPath = join(temporaryRoot, `${entry.id}-remix.json`);
      const routePath = join(temporaryRoot, `${entry.id}-route.json`);
      await writeFile(htmlPath, asset.htmlBytes);
      await writeFile(coverPath, asset.coverBytes);
      await writeFile(remixPath, asset.remixBytes);
      await writeFile(routePath, asset.routeManifestJson);

      await run(wrangler, [
        "r2",
        "object",
        "put",
        `${productionSitesBucket}/${hostedSiteAssetKey(entry.siteId, entry.deploymentId, WEB_GAME_FILE)}`,
        "--remote",
        "--file",
        htmlPath,
        "--content-type",
        "text/html; charset=utf-8",
        "--force",
      ]);
      await run(wrangler, [
        "r2",
        "object",
        "put",
        `${productionSitesBucket}/${hostedSiteAssetKey(entry.siteId, entry.deploymentId, STUDIO_REMIX_FILE)}`,
        "--remote",
        "--file",
        remixPath,
        "--content-type",
        "application/json; charset=utf-8",
        "--force",
      ]);
      await run(wrangler, [
        "r2",
        "object",
        "put",
        `${productionSitesBucket}/${hostedSiteRouteKey(entry.hostname)}`,
        "--remote",
        "--file",
        routePath,
        "--content-type",
        "application/json",
        "--force",
      ]);
      await run(wrangler, [
        "r2",
        "object",
        "put",
        `${productionSkillsBucket}/${asset.coverKey}`,
        "--remote",
        "--file",
        coverPath,
        "--content-type",
        "image/webp",
        "--force",
      ]);
    }

    const sqlPath = join(temporaryRoot, "publish-explore.sql");
    if (readAppsD1Truth({ wrangler, cwd: authApiRoot, location: "--remote" }) === "apps") {
      const split = createSplitDbSql(assets, now, expiresAt);
      const appsSqlPath = join(temporaryRoot, "publish-explore-apps.sql");
      await writeFile(sqlPath, split.main);
      await writeFile(appsSqlPath, split.apps);
      await run(wrangler, ["d1", "execute", productionDatabase, "--remote", "--file", sqlPath, "--yes"]);
      await run(wrangler, ["d1", "execute", APPS_D1_DATABASE, "--remote", "--file", appsSqlPath, "--yes"]);
    } else {
      await writeFile(sqlPath, createSingleDbSql(assets, now, expiresAt));
      await run(wrangler, ["d1", "execute", productionDatabase, "--remote", "--file", sqlPath, "--yes"]);
    }
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd: authApiRoot, stdio: "inherit" });
    child.on("error", rejectRun);
    child.on("exit", (code) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`${command} ${args.join(" ")} exited with code ${code ?? "unknown"}.`));
    });
  });
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const local = args.has("--local");
  const apply = args.has("--apply");
  const confirmProduction = args.has("--confirm-production");
  if (!local && apply && !confirmProduction) {
    throw new Error("Production publication requires --apply --confirm-production.");
  }

  const templatesFlag = "--templates=";
  const directory = process.argv.find((argument) => argument.startsWith(templatesFlag))?.slice(templatesFlag.length);
  if (directory !== undefined && !local) throw new Error("Use --templates only with --local.");

  const now = Date.now();
  const expiresAt = now + SEED_SITE_TTL_MS;
  const assets = buildSeedAssets(await loadStudioTemplates(directory), expiresAt);
  const source = directory ?? `studio-templates ${STUDIO_TEMPLATES_COMMIT.slice(0, 12)}`;
  if (!apply) {
    process.stdout.write(
      `Dry run: ${assets.length} App Studio Explore apps of ${source} are ready for ${local ? "local" : "production"} under owner ${STUDIO_EXPLORE_SEED_OWNER.name}.\n`,
    );
    return;
  }

  if (local) await publishLocal(assets, now, expiresAt);
  else await publishProduction(assets, now, expiresAt);

  process.stdout.write(
    `Published ${assets.length} App Studio Explore apps of ${source} to ${local ? "local" : "production"} under owner ${STUDIO_EXPLORE_SEED_OWNER.name}.\n`,
  );
}

await main();
