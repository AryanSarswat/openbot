import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { APPS_D1_TABLES } from "../src/server/apps-d1-tables";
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
});
