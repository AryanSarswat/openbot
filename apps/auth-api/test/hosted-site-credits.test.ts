import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { decodeHostedSiteRouteManifest, hostedSiteRouteKey } from "@openbot/contracts/hosted-sites";
import { Effect, Result } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { APPS_D1_TABLES } from "../src/server/apps-d1-tables";
import { runApiEffect } from "../src/server/effect-runtime";
import { CLEAR_SITE_END_DATES_SQL, HostedSiteService } from "../src/server/hosted-site-service";
import { LiveAppCreditsService } from "../src/server/live-app-credits";
import { migratedAppsDatabase, migratedDatabase } from "./sqlite-d1";

const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function tracked(database: DatabaseSync): DatabaseSync {
  databases.push(database);
  return database;
}

function columns(database: DatabaseSync, table: string) {
  return database.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)`).all(table);
}

function d1Result<T>(results: T[], changes: number): D1Result<T> {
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

function d1Statement(database: DatabaseSync, query: string, values: SQLInputValue[] = []): D1PreparedStatement {
  return {
    bind(...input) {
      return d1Statement(
        database,
        query,
        input.map((value) => {
          if (value === undefined || value === null) return null;
          if (typeof value === "boolean") return value ? 1 : 0;
          if (typeof value === "string" || typeof value === "number") return value;
          throw new Error("Invalid binding");
        }),
      );
    },
    async first<T>(column?: string): Promise<T | null> {
      const row = database.prepare(query).get(...values);
      return row ? JSON.parse(JSON.stringify(column ? row[column] : row)) : null;
    },
    async all<T>(): Promise<D1Result<T>> {
      if (/^\s*(?:SELECT|WITH|PRAGMA)\b|\bRETURNING\b/iu.test(query)) {
        return d1Result(JSON.parse(JSON.stringify(database.prepare(query).all(...values))), 0);
      }
      return d1Result([], Number(database.prepare(query).run(...values).changes));
    },
    async run<T>(): Promise<D1Result<T>> {
      return d1Result([], Number(database.prepare(query).run(...values).changes));
    },
    raw() {
      throw new Error("Unused raw");
    },
  };
}

function d1Of(database: DatabaseSync): D1Database {
  return {
    prepare(query: string) {
      return d1Statement(database, query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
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
    async exec(query: string) {
      database.exec(query);
      return { count: 1, duration: 0 };
    },
    withSession() {
      throw new Error("Unused withSession");
    },
    dump() {
      throw new Error("Unused dump");
    },
  };
}

function memoryR2(): { bucket: R2Bucket; objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  let version = 0;

  const bucket: R2Bucket = {
    async head(key) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      return {
        key,
        version: "1",
        size: bytes.byteLength,
        etag: "etag",
        httpEtag: '"etag"',
        checksums: { toJSON: () => ({}) },
        uploaded: new Date(),
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: {},
        storageClass: "Standard",
        writeHttpMetadata() {},
      };
    },
    async get(key) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      return {
        key,
        version: "1",
        size: bytes.byteLength,
        etag: "etag",
        httpEtag: '"etag"',
        checksums: { toJSON: () => ({}) },
        uploaded: new Date(),
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: {},
        storageClass: "Standard",
        body,
        bodyUsed: false,
        arrayBuffer: async () => bytes.slice().buffer,
        text: async () => new TextDecoder().decode(bytes),
        json: async () => JSON.parse(new TextDecoder().decode(bytes)),
        blob: async () => new Blob([bytes.slice()]),
        bytes: async () => bytes.slice(),
        writeHttpMetadata() {},
      };
    },
    async put(key, value) {
      version += 1;
      let bytes: Uint8Array;
      if (typeof value === "string") {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof Uint8Array) {
        bytes = value.slice();
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value.slice(0));
      } else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
      } else if (value instanceof ReadableStream) {
        const chunks: Uint8Array[] = [];
        const reader = value.getReader();
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          chunks.push(next.value);
        }
        const total = chunks.reduce((sum, part) => sum + part.byteLength, 0);
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const part of chunks) {
          bytes.set(part, offset);
          offset += part.byteLength;
        }
      } else {
        bytes = new Uint8Array();
      }
      objects.set(key, bytes);
      return {
        key,
        version: String(version),
        size: bytes.byteLength,
        etag: `etag-${version}`,
        httpEtag: `"etag-${version}"`,
        checksums: { toJSON: () => ({}) },
        uploaded: new Date(),
        httpMetadata: {},
        customMetadata: {},
        storageClass: "Standard",
        writeHttpMetadata() {},
      };
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
    async list() {
      return { objects: [], truncated: false, delimitedPrefixes: [] };
    },
    createMultipartUpload() {
      throw new Error("Unused multipart");
    },
    resumeMultipartUpload() {
      throw new Error("Unused multipart");
    },
  };
  return { bucket, objects };
}

describe("hosted site credits and no-expiry hosting", () => {
  it("applies 0120 and 0005 migrations cleanly with matching schema and Apps D1 triggers", () => {
    const main = tracked(migratedDatabase());
    const apps = tracked(migratedAppsDatabase());

    for (const tableName of ["hosted_sites", "account_site_limits"]) {
      const splitEntry = APPS_D1_TABLES.find((entry) => entry.name === tableName);
      expect(splitEntry).toBeDefined();
      const mainCols = columns(main, tableName);
      expect(columns(apps, tableName), tableName).toEqual(mainCols);
      expect(
        mainCols.map((col) => col.name),
        tableName,
      ).toEqual(splitEntry?.columns);
    }

    main.exec("UPDATE apps_d1_capture SET enabled = 1 WHERE id = 1");
    main.exec(`
      INSERT INTO account_site_limits(user_id, extra_slots, custom_limit, updated_at)
      VALUES ('owner-1', 2, NULL, 100);
    `);
    const captured = main
      .prepare("SELECT table_name, row_key FROM apps_d1_changes ORDER BY change_id")
      .all()
      .map((row) => `${String(row.table_name)} ${String(row.row_key)}`);
    expect(captured).toContain('account_site_limits ["owner-1"]');
  });

  it("publishes sites with no expiry, updates liveCreditCap, charges welcome/paid credits, and increases site slots", async () => {
    const db = tracked(migratedDatabase());
    const now = Date.UTC(2026, 11, 29, 12, 0, 0);
    db.exec(`
      INSERT INTO users(id, identity_key, email, name, avatar_url, created_at, updated_at)
      VALUES ('owner-1', 'email:owner1', 'owner1@example.test', 'Alice', NULL, 100, 100);
      INSERT INTO credit_ledger(entry_id, user_id, server_id, amount_tenths, kind, actor_user_id, reference, created_at)
      VALUES ('grant:welcome:owner-1', 'owner-1', NULL, 100, 'grant', NULL, 'welcome:owner-1', 100);
      INSERT INTO credit_grants(grant_id, user_id, server_id, credits_tenths, remaining_tenths, source, scope, starts_at, expires_at, status, created_at)
      VALUES ('welcome:owner-1', 'owner-1', NULL, 100, 100, 'welcome', 'welcome', 100, 253402300799999, 'active', 100);
    `);

    const d1 = d1Of(db);
    const { bucket, objects } = memoryR2();
    const sites = new HostedSiteService(d1, bucket, () => now, "secret", undefined, false, d1, d1);
    const liveCredits = new LiveAppCreditsService({
      database: d1,
      hosts: d1,
      billing: d1,
      apps: d1,
      sites,
      now: () => now,
    });

    const html = "<!doctype html><html><body><h1>Live App</h1></body></html>";
    const bytes = new TextEncoder().encode(html);
    const scope = { kind: "unlinked" as const, userId: "owner-1" };

    const session = await runApiEffect(
      sites.createUpload(
        scope,
        {
          title: "My App",
          description: "Live test",
          framework: "vanilla",
          spaFallback: false,
          siteId: null,
          files: [{ path: "index.html", size: bytes.byteLength, mimeType: "text/html" }],
        },
        "upload-key-00000001",
      ),
    );
    await runApiEffect(
      sites.uploadFile(
        "owner-1",
        session.uploadId,
        "index.html",
        new Request("https://upload.test/index.html", {
          method: "PUT",
          headers: { "Content-Type": "text/html", "Content-Length": String(bytes.byteLength) },
          body: html,
        }),
      ),
    );
    const activated = await runApiEffect(sites.activate("owner-1", session.uploadId, "activate-key-00001"));

    expect(activated.expiresAt).toBeNull();
    expect(activated.liveCreditCap).toBe(0);

    const listed = await runApiEffect(sites.list(scope));
    expect(listed.sites).toHaveLength(1);
    expect(listed.limit).toBe(3);

    const routeBefore = decodeHostedSiteRouteManifest(
      JSON.parse(new TextDecoder().decode(objects.get(hostedSiteRouteKey(activated.hostname)))),
    );
    expect(routeBefore?.expiresAt).toBeNull();
    expect(routeBefore?.liveCreditCap).toBe(0);

    const refusedOff = await Effect.runPromise(
      Effect.result(
        liveCredits.charge({
          siteId: activated.id,
          month: "2026-12",
          requestId: "11111111-1111-4111-8111-111111111111",
          credits: 1,
        }),
      ),
    );
    expect(Result.isFailure(refusedOff)).toBe(true);

    const updated = await runApiEffect(sites.setLiveCreditCap(scope, activated.id, 6));
    expect(updated.liveCreditCap).toBe(6);

    const routeAfter = decodeHostedSiteRouteManifest(
      JSON.parse(new TextDecoder().decode(objects.get(hostedSiteRouteKey(activated.hostname)))),
    );
    expect(routeAfter?.liveCreditCap).toBe(6);

    const firstCharge = await runApiEffect(
      liveCredits.charge({
        siteId: activated.id,
        month: "2026-12",
        requestId: "22222222-2222-4222-8222-222222222222",
        credits: 1,
      }),
    );
    expect(firstCharge).toEqual({
      siteId: activated.id,
      month: "2026-12",
      grantedCredits: 1,
      paidCredits: 1,
      liveCreditCap: 6,
    });

    const chargeOf = (requestId: string, credits: number) =>
      liveCredits.charge({ siteId: activated.id, month: "2026-12", requestId, credits });
    const paidTenths = (prefix: string) =>
      db
        .prepare("SELECT SUM(charged_tenths) AS tenths FROM credit_holds WHERE job_id LIKE ? AND status = 'charged'")
        .get(`${prefix}:%`)?.tenths;

    const askedAgain = await runApiEffect(chargeOf("22222222-2222-4222-8222-222222222222", 1));
    expect(askedAgain).toEqual(firstCharge);
    expect(paidTenths("live-apps")).toBe(10);

    const parallel = await Promise.all(
      ["33333333-3333-4333-8333-333333333333", "66666666-6666-4666-8666-666666666666"].map((requestId) =>
        Effect.runPromise(Effect.result(chargeOf(requestId, 5))),
      ),
    );
    expect(parallel.filter(Result.isSuccess).length).toBeLessThanOrEqual(1);
    if (!parallel.some(Result.isSuccess)) {
      await runApiEffect(chargeOf("77777777-7777-4777-8777-777777777777", 5));
    }
    expect(paidTenths("live-apps")).toBe(60);
    expect(db.prepare("SELECT COUNT(*) AS count FROM credit_holds WHERE status = 'held'").get()?.count).toBe(0);

    const refusedCap = await Effect.runPromise(
      Effect.result(
        liveCredits.charge({
          siteId: activated.id,
          month: "2026-12",
          requestId: "44444444-4444-4444-8444-444444444444",
          credits: 1,
        }),
      ),
    );
    expect(Result.isFailure(refusedCap)).toBe(true);

    db.exec(`
      INSERT INTO credit_ledger(entry_id, user_id, server_id, amount_tenths, kind, actor_user_id, reference, created_at)
      VALUES ('purchase:pack-1', 'owner-1', NULL, 100, 'purchase', 'owner-1', 'pack-1', 101);
    `);

    const boughtSlots = await runApiEffect(
      liveCredits.buySiteSlots("owner-1", {
        slots: 2,
        requestId: "55555555-5555-4555-8555-555555555555",
      }),
    );
    expect(boughtSlots).toEqual({ addedSlots: 2, extraSlots: 2, creditsCharged: 10 });

    const slotsAskedAgain = await runApiEffect(
      liveCredits.buySiteSlots("owner-1", { slots: 2, requestId: "55555555-5555-4555-8555-555555555555" }),
    );
    expect(slotsAskedAgain).toEqual(boughtSlots);
    expect(paidTenths("site-slots")).toBe(100);

    const listedAfterSlots = await runApiEffect(sites.list(scope));
    expect(listedAfterSlots.limit).toBe(5);

    await runApiEffect(sites.setAccountSiteLimit("owner-1", 20));
    const listedAfterAdmin = await runApiEffect(sites.list(scope));
    expect(listedAfterAdmin.limit).toBe(22);

    const day = 86_400_000;
    const oldRoute = { ...routeAfter, expiresAt: now + 5 * day };
    objects.set(hostedSiteRouteKey(activated.hostname), new TextEncoder().encode(JSON.stringify(oldRoute)));
    db.prepare("UPDATE hosted_sites SET expires_at = ? WHERE id = ?").run(now + 5 * day, activated.id);
    db.prepare(
      `INSERT INTO hosted_sites(id, user_id, hostname, title, description, framework, status, created_at, updated_at, route_synced_at, expires_at)
       VALUES ('ended', 'owner-1', 'ended.openbot.site', 'Ended', '', 'vanilla', 'active', 100, 100, 100, ?)`,
    ).run(now - day);
    await runApiEffect(sites.cleanup());
    expect(
      db.prepare("SELECT status, expires_at FROM hosted_sites ORDER BY hostname = 'ended.openbot.site'").all(),
    ).toEqual([
      { status: "active", expires_at: null },
      { status: "expired", expires_at: now - day },
    ]);
    const routeWithoutEnd = decodeHostedSiteRouteManifest(
      JSON.parse(new TextDecoder().decode(objects.get(hostedSiteRouteKey(activated.hostname)))),
    );
    expect(routeWithoutEnd).toMatchObject({ status: "active", expiresAt: null, liveCreditCap: 6 });
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${CLEAR_SITE_END_DATES_SQL}`)
      .all(now)
      .map((row) => String(row.detail))
      .join("\n");
    expect(plan).toContain("hosted_sites_expiry");
  });
});
