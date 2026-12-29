import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { isStudioExploreApp, STUDIO_EXPLORE_COVER_MAX_BYTES } from "@openbot/contracts/studio-explore";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { APPS_D1_TABLES } from "../src/server/apps-d1-tables";
import { runApiEffect } from "../src/server/effect-runtime";
import { HostedSiteService } from "../src/server/hosted-site-service";
import { StudioExploreService } from "../src/server/studio-explore";
import { migratedAppsDatabase, migratedDatabase } from "./sqlite-d1";

const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function tracked(database: DatabaseSync): DatabaseSync {
  databases.push(database);
  return database;
}

const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const VALID_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const VALID_WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);

function columns(database: DatabaseSync, table: string) {
  return database.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)`).all(table);
}

function indexes(database: DatabaseSync, table: string) {
  return database
    .prepare(
      `SELECT list.name, list."unique", list.partial,
              (SELECT group_concat(info.name, ',') FROM pragma_index_info(list.name) AS info) AS columns,
              (SELECT CASE WHEN instr(upper(sql), ' WHERE ') > 0 THEN substr(sql, instr(upper(sql), ' WHERE ') + 7) END
                 FROM sqlite_master WHERE type = 'index' AND name = list.name) AS condition
         FROM pragma_index_list(?) AS list
        WHERE list.origin <> 'pk' OR list.name NOT LIKE 'sqlite_autoindex_%'
        ORDER BY list.name`,
    )
    .all(table)
    .map((row) => ({
      ...row,
      condition: typeof row.condition === "string" ? row.condition.replace(/\s+/g, " ").trim() : null,
    }));
}

function seedUsersAndSites(database: DatabaseSync, now = 1_000_000): void {
  database.exec(`
    INSERT INTO users(id, identity_key, email, name, avatar_url, created_at, updated_at)
    VALUES ('owner-1', 'email:owner1', 'owner1@example.test', 'Alice', '/v1/avatars/owner-1?v=1', 100, 100),
           ('owner-2', 'email:owner2', 'owner2@example.test', 'Bob', NULL, 100, 100),
           ('member-1', 'email:member1', 'member1@example.test', 'Cara', '/v1/avatars/member-1?v=1', 100, 100);
  `);
  insertSite(database, {
    id: "site-1",
    userId: "owner-1",
    serverId: "server-1",
    hostname: "fox-runner-abc123.openbot.site",
    status: "active",
    expiresAt: now + 86_400_000,
    now,
  });
  insertSite(database, {
    id: "site-2",
    userId: "owner-2",
    serverId: null,
    hostname: "quiz-master-xyz789.openbot.site",
    status: "active",
    expiresAt: now + 86_400_000,
    now,
  });
  insertSite(database, {
    id: "site-3",
    userId: "owner-1",
    serverId: null,
    hostname: "pixel-pad-def456.openbot.site",
    status: "active",
    expiresAt: now + 86_400_000,
    now,
  });
  insertSite(database, {
    id: "site-expired",
    userId: "owner-1",
    serverId: null,
    hostname: "old-app-ghi111.openbot.site",
    status: "active",
    expiresAt: now - 1,
    now,
  });
  insertSite(database, {
    id: "site-blocked",
    userId: "owner-1",
    serverId: null,
    hostname: "blocked-app-jkl222.openbot.site",
    status: "blocked",
    expiresAt: now + 86_400_000,
    now,
  });
}

function insertSite(
  database: DatabaseSync,
  input: {
    id: string;
    userId: string;
    serverId: string | null;
    hostname: string;
    status: string;
    expiresAt: number | null;
    now: number;
  },
): void {
  database
    .prepare(
      `INSERT INTO hosted_sites(
         id, user_id, server_id, hostname, title, description, framework, spa_fallback, status,
         current_deployment_id, created_at, updated_at, expires_at
       ) VALUES (?, ?, ?, ?, 'Site', 'Desc', 'vanilla', 0, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.userId,
      input.serverId,
      input.hostname,
      input.status,
      `dep-${input.id}`,
      input.now,
      input.now,
      input.expiresAt,
    );
}

describe("studio explore D1 migrations", () => {
  it("applies cleanly on main and apps D1 with matching schema, indexes, and capture/reverse/fence triggers", () => {
    const main = tracked(migratedDatabase());
    const apps = tracked(migratedAppsDatabase());

    for (const tableName of ["studio_explore_apps", "studio_explore_remix_receipts"]) {
      const splitEntry = APPS_D1_TABLES.find((entry) => entry.name === tableName);
      expect(splitEntry).toBeDefined();
      const mainCols = columns(main, tableName);
      expect(columns(apps, tableName), tableName).toEqual(mainCols);
      expect(
        mainCols.map((col) => col.name),
        tableName,
      ).toEqual(splitEntry?.columns);
      expect(indexes(apps, tableName), tableName).toEqual(indexes(main, tableName));
    }

    expect(main.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(main.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(apps.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });

    main.exec("UPDATE apps_d1_capture SET enabled = 1 WHERE id = 1");
    main.exec(`
      INSERT INTO studio_explore_apps(id, owner_user_id, site_id, title, description, created_at, updated_at)
      VALUES ('app-1', 'owner-1', 'site-1', 'Fox', 'Jump', 10, 10);
      INSERT INTO studio_explore_remix_receipts(receipt_id, app_id, user_id, created_at)
      VALUES ('rec-1', 'app-1', 'owner-2', 11);
    `);
    const captured = main
      .prepare("SELECT table_name, row_key FROM apps_d1_changes ORDER BY change_id")
      .all()
      .map((row) => `${String(row.table_name)} ${String(row.row_key)}`);
    expect(captured).toEqual([
      'studio_explore_apps ["app-1"]',
      'apps_user_profiles ["owner-1"]',
      'studio_explore_remix_receipts ["rec-1"]',
    ]);

    main.exec("UPDATE apps_d1_capture SET closed = 1, bypass = 0 WHERE id = 1");
    expect(() => main.exec("UPDATE studio_explore_apps SET title = 'Blocked' WHERE id = 'app-1'")).toThrow(
      /apps_d1_moved/,
    );

    apps.exec("UPDATE apps_d1_state SET reverse = 1, bypass = 0 WHERE id = 1");
    apps.exec(`
      INSERT INTO studio_explore_apps(id, owner_user_id, site_id, title, description, created_at, updated_at)
      VALUES ('app-1', 'owner-1', 'site-1', 'Fox', 'Jump', 10, 10);
      INSERT INTO studio_explore_remix_receipts(receipt_id, app_id, user_id, created_at)
      VALUES ('rec-1', 'app-1', 'owner-2', 11);
    `);
    const reversed = apps
      .prepare("SELECT table_name, row_key FROM apps_d1_reverse_changes ORDER BY change_id")
      .all()
      .map((row) => `${String(row.table_name)} ${String(row.row_key)}`);
    expect(reversed).toEqual(['studio_explore_apps ["app-1"]', 'studio_explore_remix_receipts ["rec-1"]']);

    apps.exec("UPDATE apps_d1_state SET closed = 1, bypass = 0 WHERE id = 1");
    expect(() => apps.exec("UPDATE studio_explore_apps SET title = 'Blocked' WHERE id = 'app-1'")).toThrow(
      /apps_d1_moved/,
    );
  });
});

describe("StudioExploreService", () => {
  it("publishes, upserts, enforces ownership, and handles cover upload/fetch/replace/clear", async () => {
    const database = tracked(migratedDatabase());
    let now = 1_000_000;
    seedUsersAndSites(database, now);
    const bucket = memoryBucket();
    const copiedProfiles: string[] = [];
    const service = new StudioExploreService(
      { DB: d1(database), SKILLS: bucket.r2, SITE_LOCAL_ORIGIN: undefined },
      null,
      () => now,
      (userId) =>
        Effect.sync(() => {
          copiedProfiles.push(userId);
        }),
    );

    const published = await runApiEffect(
      service.publish(
        "owner-1",
        {
          siteId: "site-1",
          title: "Fox Runner",
          description: "Jump over logs in the forest.",
          category: "games",
          allowsRemix: true,
          coverAspectRatio: 1.5,
          showCreatorAvatar: true,
        },
        { bytes: VALID_PNG, mimeType: "image/png" },
      ),
    );
    expect(isStudioExploreApp(published)).toBe(true);
    expect(published).toMatchObject({
      siteId: "site-1",
      url: "https://fox-runner-abc123.openbot.site/",
      title: "Fox Runner",
      description: "Jump over logs in the forest.",
      category: "games",
      coverAspectRatio: 1.5,
      allowsRemix: true,
      remixes: 0,
      featured: false,
      spotlightRank: null,
      creatorName: "Alice",
      creatorAvatarUrl: "/v1/avatars/owner-1?v=1",
      owned: true,
      expiresAt: now + 86_400_000,
    });
    expect(published.coverUrl).toBe(`/v1/studio/explore/apps/${published.id}/cover?v=${now}`);
    expect(copiedProfiles).toEqual(["owner-1"]);

    const firstCover = await runApiEffect(service.getCover(published.id));
    expect(firstCover).not.toBeNull();
    expect(firstCover?.contentType).toBe("image/png");
    expect(bucket.keys().length).toBe(1);
    const firstKey = bucket.keys()[0];

    now += 500;
    const kept = await runApiEffect(
      service.publish("owner-1", {
        siteId: "site-1",
        title: "Fox Runner 2",
        description: "More forest levels.",
        category: "games",
        allowsRemix: true,
        keepCover: true,
      }),
    );
    expect(kept.id).toBe(published.id);
    expect(kept.title).toBe("Fox Runner 2");
    expect(bucket.keys()).toEqual([firstKey]);

    now += 500;
    const replaced = await runApiEffect(
      service.publish(
        "member-1",
        {
          siteId: "site-1",
          title: "Fox Runner 3",
          description: "Team member update via server.",
          category: "games",
          allowsRemix: true,
          serverId: "server-1",
        },
        { bytes: VALID_JPEG, mimeType: "image/jpeg" },
      ),
    );
    expect(replaced.id).toBe(published.id);
    expect(bucket.keys().length).toBe(1);
    expect(bucket.keys()[0]).not.toBe(firstKey);
    const secondCover = await runApiEffect(service.getCover(published.id));
    expect(secondCover?.contentType).toBe("image/jpeg");

    now += 500;
    const cleared = await runApiEffect(
      service.publish("owner-1", {
        siteId: "site-1",
        title: "Fox Runner 4",
        description: "No cover now.",
        category: "games",
        allowsRemix: false,
        keepCover: false,
        showCreatorAvatar: false,
      }),
    );
    expect(cleared.coverUrl).toBeNull();
    expect(cleared.creatorAvatarUrl).toBeNull();
    expect(bucket.keys()).toEqual([]);
    expect(await runApiEffect(service.getCover(published.id))).toBeNull();

    await expect(
      runApiEffect(
        service.publish("owner-2", {
          siteId: "site-1",
          title: "Hijack",
          description: "Not mine",
          category: "games",
          allowsRemix: true,
        }),
      ),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    await expect(
      runApiEffect(
        service.publish("owner-1", {
          siteId: "site-expired",
          title: "Expired",
          description: "Too late",
          category: "games",
          allowsRemix: true,
        }),
      ),
    ).rejects.toMatchObject({ status: 409, code: "site_expired" });

    await expect(
      runApiEffect(
        service.publish("owner-1", {
          siteId: "site-blocked",
          title: "Blocked",
          description: "Not active",
          category: "games",
          allowsRemix: true,
        }),
      ),
    ).rejects.toMatchObject({ status: 409, code: "site_not_active" });

    await expect(
      runApiEffect(
        service.publish(
          "owner-1",
          {
            siteId: "site-1",
            title: "Bad Cover",
            description: "Fake PNG bytes",
            category: "games",
            allowsRemix: true,
          },
          { bytes: new Uint8Array([1, 2, 3, 4]), mimeType: "image/png" },
        ),
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_cover" });

    const oversized = new Uint8Array(STUDIO_EXPLORE_COVER_MAX_BYTES + 1);
    oversized.set(VALID_WEBP, 0);
    await expect(
      runApiEffect(
        service.publish(
          "owner-1",
          {
            siteId: "site-1",
            title: "Huge Cover",
            description: "Over 1 MB",
            category: "games",
            allowsRemix: true,
          },
          { bytes: oversized, mimeType: "image/webp" },
        ),
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_cover" });
  });

  it("formats local dev URLs when SITE_LOCAL_ORIGIN is set", async () => {
    const database = tracked(migratedDatabase());
    const now = 1_000_000;
    seedUsersAndSites(database, now);
    const bucket = memoryBucket();
    const service = new StudioExploreService(
      { DB: d1(database), SKILLS: bucket.r2, SITE_LOCAL_ORIGIN: "http://openbot.localhost:3100" },
      null,
      () => now,
    );

    const published = await runApiEffect(
      service.publish("owner-1", {
        siteId: "site-1",
        title: "Local Fox",
        description: "Runs locally.",
        category: "games",
        allowsRemix: true,
      }),
    );
    expect(published.url).toBe("http://fox-runner-abc123.openbot.localhost:3100/");
    expect(isStudioExploreApp(published)).toBe(true);
  });

  it("supports search, category filtering, sorting, cursor pagination, and idempotent remixes", async () => {
    const database = tracked(migratedDatabase());
    let now = 1_000_000;
    seedUsersAndSites(database, now);
    const bucket = memoryBucket();
    const service = new StudioExploreService({ DB: d1(database), SKILLS: bucket.r2 }, null, () => now);

    const app1 = await runApiEffect(
      service.publish("owner-1", {
        siteId: "site-1",
        title: "Fox Runner 100%",
        description: "Arcade jumper.",
        category: "games",
        allowsRemix: true,
      }),
    );
    now += 100;
    const app2 = await runApiEffect(
      service.publish("owner-2", {
        siteId: "site-2",
        title: "Quiz Master",
        description: "Trivia challenge.",
        category: "quizzes",
        allowsRemix: true,
      }),
    );
    now += 100;
    const app3 = await runApiEffect(
      service.publish("owner-1", {
        siteId: "site-3",
        title: "Pixel Pad",
        description: "Draw pixel sprites.",
        category: "creative",
        allowsRemix: false,
      }),
    );

    const remix1 = await runApiEffect(service.recordRemix("owner-2", app1.id, "receipt-1"));
    expect(remix1).toEqual({ ok: true, remixes: 1 });
    const remix1Duplicate = await runApiEffect(service.recordRemix("owner-2", app1.id, "receipt-1"));
    expect(remix1Duplicate).toEqual({ ok: true, remixes: 1 });
    const remix1Again = await runApiEffect(service.recordRemix("owner-2", app1.id, "receipt-1-again"));
    expect(remix1Again).toEqual({ ok: true, remixes: 1 });
    const remix2 = await runApiEffect(service.recordRemix("member-1", app1.id, "receipt-2"));
    expect(remix2).toEqual({ ok: true, remixes: 2 });
    await runApiEffect(service.recordRemix("owner-1", app2.id, "receipt-3"));
    await expect(runApiEffect(service.recordRemix("owner-2", app3.id, "receipt-4"))).rejects.toMatchObject({
      status: 403,
      code: "remix_disabled",
    });

    await runApiEffect(service.setFeatured(app3.id, { featured: true, spotlightRank: 1 }));
    await runApiEffect(service.setFeatured(app2.id, { featured: true, spotlightRank: 2 }));

    const trendingPage1 = await runApiEffect(service.list({ sort: "trending", limit: 2 }, "owner-1"));
    expect(trendingPage1.total).toBe(3);
    expect(trendingPage1.items.map((item) => item.id)).toEqual([app3.id, app2.id]);
    expect(trendingPage1.items.map((item) => item.owned)).toEqual([true, false]);
    expect(trendingPage1.nextCursor).not.toBeNull();

    const trendingPage2 = await runApiEffect(
      service.list({ sort: "trending", limit: 2, cursor: trendingPage1.nextCursor ?? undefined }, "owner-1"),
    );
    expect(trendingPage2.total).toBe(3);
    expect(trendingPage2.items.map((item) => item.id)).toEqual([app1.id]);
    expect(trendingPage2.nextCursor).toBeNull();

    const byRemixes = await runApiEffect(service.list({ sort: "remixes", limit: 1 }));
    expect(byRemixes.items.map((item) => item.id)).toEqual([app1.id]);
    const byRemixesPage2 = await runApiEffect(
      service.list({ sort: "remixes", limit: 1, cursor: byRemixes.nextCursor ?? undefined }),
    );
    expect(byRemixesPage2.items.map((item) => item.id)).toEqual([app2.id]);

    const byNewest = await runApiEffect(service.list({ sort: "newest", limit: 2 }));
    expect(byNewest.items.map((item) => item.id)).toEqual([app3.id, app2.id]);
    const byNewestPage2 = await runApiEffect(
      service.list({ sort: "newest", limit: 2, cursor: byNewest.nextCursor ?? undefined }),
    );
    expect(byNewestPage2.items.map((item) => item.id)).toEqual([app1.id]);

    const gamesOnly = await runApiEffect(service.list({ category: "games" }));
    expect(gamesOnly.items.map((item) => item.id)).toEqual([app1.id]);
    expect(gamesOnly.total).toBe(1);

    const searchLiteralPercent = await runApiEffect(service.list({ query: "100%" }));
    expect(searchLiteralPercent.items.map((item) => item.id)).toEqual([app1.id]);

    const searchByCreator = await runApiEffect(service.list({ query: "Bob" }));
    expect(searchByCreator.items.map((item) => item.id)).toEqual([app2.id]);

    const detail = await runApiEffect(service.get(app1.id, "owner-1"));
    expect(detail?.owned).toBe(true);
    expect((await runApiEffect(service.get(app1.id)))?.owned).toBe(false);
  });

  it("unpublishes apps, excludes expired sites, and cascades unpublish on site delete and block", async () => {
    const database = tracked(migratedDatabase());
    let now = 1_000_000;
    seedUsersAndSites(database, now);
    const skillsBucket = memoryBucket();
    const sitesBucket = memoryBucket();
    const explore = new StudioExploreService({ DB: d1(database), SKILLS: skillsBucket.r2 }, null, () => now);
    const hostedSites = new HostedSiteService(d1(database), sitesBucket.r2, () => now);

    const app1 = await runApiEffect(
      explore.publish(
        "owner-1",
        {
          siteId: "site-1",
          title: "App One",
          description: "Will be unpublished directly.",
          category: "games",
          allowsRemix: true,
        },
        { bytes: VALID_PNG, mimeType: "image/png" },
      ),
    );
    const app2 = await runApiEffect(
      explore.publish("owner-2", {
        siteId: "site-2",
        title: "App Two",
        description: "Will cascade on delete.",
        category: "tools",
        allowsRemix: true,
      }),
    );
    const app3 = await runApiEffect(
      explore.publish("owner-1", {
        siteId: "site-3",
        title: "App Three",
        description: "Will cascade on block.",
        category: "creative",
        allowsRemix: true,
      }),
    );

    await expect(runApiEffect(explore.unpublish("owner-2", app1.id))).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
    });
    await runApiEffect(explore.unpublish("owner-1", app1.id));
    expect(await runApiEffect(explore.get(app1.id))).toBeNull();
    expect(skillsBucket.keys()).toEqual([]);

    await runApiEffect(hostedSites.delete({ kind: "account", userId: "owner-2" }, "site-2", "delete-site-2"));
    expect(await runApiEffect(explore.get(app2.id))).toBeNull();
    const unpublishedAfterDelete = database
      .prepare("SELECT unpublished_at FROM studio_explore_apps WHERE id = ?")
      .get(app2.id);
    expect(unpublishedAfterDelete?.unpublished_at).toBe(now);

    await runApiEffect(hostedSites.setBlocked("site-3", true));
    expect(await runApiEffect(explore.get(app3.id))).toBeNull();
    const unpublishedAfterBlock = database
      .prepare("SELECT unpublished_at FROM studio_explore_apps WHERE id = ?")
      .get(app3.id);
    expect(unpublishedAfterBlock?.unpublished_at).toBe(now);

    const rePublished = await runApiEffect(
      explore.publish("owner-1", {
        siteId: "site-1",
        title: "App One Again",
        description: "Will expire later.",
        category: "games",
        allowsRemix: true,
      }),
    );
    expect((await runApiEffect(explore.list())).items.map((item) => item.id)).toEqual([rePublished.id]);

    now += 86_400_000 + 1;
    expect((await runApiEffect(explore.list())).items).toEqual([]);
    expect(await runApiEffect(explore.get(rePublished.id))).toBeNull();
    await expect(runApiEffect(explore.recordRemix("owner-2", rePublished.id, "rec-exp"))).rejects.toMatchObject({
      status: 404,
      code: "app_not_found",
    });
  });
});

function d1(database: DatabaseSync): D1Database {
  return {
    prepare(query) {
      return statement(database, query);
    },
    async batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      database.exec("BEGIN");
      try {
        const results: D1Result<T>[] = [];
        for (const item of statements) results.push(await item.all<T>());
        database.exec("COMMIT");
        return results;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    exec() {
      throw new Error("Unused exec");
    },
    withSession() {
      throw new Error("Unused session");
    },
    dump() {
      throw new Error("Unused dump");
    },
  };
}

function statement(database: DatabaseSync, query: string, values: SQLInputValue[] = []): D1PreparedStatement {
  return {
    bind(...input) {
      return statement(
        database,
        query,
        input.map((value) => {
          if (value === null || typeof value === "string" || typeof value === "number") return value;
          throw new Error("Invalid binding");
        }),
      );
    },
    async first<T>(column?: string): Promise<T | null> {
      const row = database.prepare(query).get(...values);
      return row ? JSON.parse(JSON.stringify(column ? row[column] : row)) : null;
    },
    async all<T>(): Promise<D1Result<T>> {
      return result(JSON.parse(JSON.stringify(database.prepare(query).all(...values))), 0);
    },
    async run<T>(): Promise<D1Result<T>> {
      return result([], Number(database.prepare(query).run(...values).changes));
    },
    raw() {
      throw new Error("Unused raw");
    },
  };
}

function result<T>(results: T[], changes: number): D1Result<T> {
  return {
    success: true,
    results,
    meta: {
      changes,
      duration: 0,
      last_row_id: 0,
      changed_db: changes > 0,
      size_after: 0,
      rows_read: 0,
      rows_written: changes,
    },
  };
}

function memoryBucket() {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string; etag: string }>();
  let version = 0;

  const r2: R2Bucket = {
    async head(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        key,
        version: "1",
        size: entry.bytes.byteLength,
        etag: entry.etag,
        httpEtag: `"${entry.etag}"`,
        checksums: { toJSON: () => ({}) },
        uploaded: new Date(),
        httpMetadata: { contentType: entry.contentType },
        customMetadata: {},
        storageClass: "Standard",
        writeHttpMetadata(headers: Headers) {
          headers.set("Content-Type", entry.contentType);
        },
      };
    },
    async get(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(entry.bytes);
          controller.close();
        },
      });
      return {
        key,
        version: "1",
        size: entry.bytes.byteLength,
        etag: entry.etag,
        httpEtag: `"${entry.etag}"`,
        checksums: { toJSON: () => ({}) },
        uploaded: new Date(),
        httpMetadata: { contentType: entry.contentType },
        customMetadata: {},
        storageClass: "Standard",
        body,
        bodyUsed: false,
        arrayBuffer: async () => entry.bytes.slice().buffer,
        text: async () => new TextDecoder().decode(entry.bytes),
        json: async () => {
          throw new Error("Unused json");
        },
        blob: async () => new Blob([entry.bytes.slice()]),
        bytes: async () => entry.bytes.slice(),
        writeHttpMetadata(headers: Headers) {
          headers.set("Content-Type", entry.contentType);
        },
      };
    },
    async put(key, value, options) {
      version += 1;
      const bytes =
        value instanceof Uint8Array
          ? value.slice()
          : typeof value === "string"
            ? new TextEncoder().encode(value)
            : value instanceof ArrayBuffer
              ? new Uint8Array(value.slice(0))
              : new Uint8Array();
      const contentType =
        options &&
        "httpMetadata" in options &&
        options.httpMetadata &&
        !(options.httpMetadata instanceof Headers) &&
        options.httpMetadata.contentType
          ? options.httpMetadata.contentType
          : "application/octet-stream";
      const etag = `etag-${version}`;
      objects.set(key, { bytes, contentType, etag });
      return {
        key,
        version: "1",
        size: bytes.byteLength,
        etag,
        httpEtag: `"${etag}"`,
        checksums: { toJSON: () => ({}) },
        uploaded: new Date(),
        httpMetadata: { contentType },
        customMetadata: {},
        storageClass: "Standard",
        writeHttpMetadata(headers: Headers) {
          headers.set("Content-Type", contentType);
        },
      };
    },
    async delete(keys) {
      if (Array.isArray(keys)) {
        for (const key of keys) objects.delete(key);
      } else {
        objects.delete(keys);
      }
    },
    async list(options) {
      const prefix = options?.prefix ?? "";
      const matched = [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, entry]) => ({
          key,
          version: "1",
          size: entry.bytes.byteLength,
          etag: entry.etag,
          httpEtag: `"${entry.etag}"`,
          checksums: { toJSON: () => ({}) },
          uploaded: new Date(),
          httpMetadata: { contentType: entry.contentType },
          customMetadata: {},
          storageClass: "Standard",
          writeHttpMetadata(headers: Headers) {
            headers.set("Content-Type", entry.contentType);
          },
        }));
      return { objects: matched, truncated: false, delimitedPrefixes: [] };
    },
    createMultipartUpload() {
      throw new Error("Unused multipart");
    },
    resumeMultipartUpload() {
      throw new Error("Unused multipart");
    },
  };

  return { r2, keys: () => [...objects.keys()] };
}
