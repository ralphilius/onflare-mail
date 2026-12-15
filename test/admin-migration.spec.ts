import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DEFAULT_ORGANIZATION_ID } from "../src/control-plane";

describe("control-plane storage migrations", () => {
  it("replays version 2 over real v1 storage and retries a partially applied migration", async () => {
    const stub = env.CONTROL_PLANE.get(env.CONTROL_PLANE.idFromName("default"));
    const organizationId = DEFAULT_ORGANIZATION_ID;

    await runInDurableObject(stub, (_instance, state) => {
      const now = new Date().toISOString();
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO organizations (id, name, created_at) VALUES (?, ?, ?)",
        organizationId,
        "Default Organization",
        now,
      );
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO api_keys (api_key_id, organization_id, key_hash, name, created_at) VALUES (?, ?, ?, ?, ?)",
        "legacy-key",
        organizationId,
        "legacy-key-hash",
        "legacy key",
        now,
      );

      state.storage.sql.exec("DROP INDEX IF EXISTS idx_webhook_deliveries_webhook_created");
      state.storage.sql.exec("DROP TABLE IF EXISTS admin_sessions");
      state.storage.sql.exec("DROP TABLE IF EXISTS admin_credentials");
      state.storage.sql.exec("DROP TABLE IF EXISTS deployment_settings");
      state.storage.sql.exec("ALTER TABLE api_keys DROP COLUMN key_preview");
      state.storage.sql.exec("DELETE FROM _sql_schema_migrations WHERE id >= 2");
    });

    await evictDurableObject(stub);

    const migrated = await runInDurableObject(stub, (_instance, state) => {
      const keyColumns = state.storage.sql.exec("PRAGMA table_info(api_keys)").toArray().map((row) => String(row.name));
      const legacyRows = state.storage.sql.exec("SELECT api_key_id, organization_id, key_hash, name, key_preview FROM api_keys WHERE api_key_id = 'legacy-key'").toArray();
      const tables = state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((row) => String(row.name));
      const indexes = state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'index'").toArray().map((row) => String(row.name));
      const migrationVersions = state.storage.sql.exec("SELECT id FROM _sql_schema_migrations").toArray().map((row) => Number(row.id));
      return {
        keyColumns,
        legacyKey: legacyRows[0] ?? null,
        tables,
        indexes,
        migrationVersions,
      };
    });

    expect(migrated.legacyKey).toMatchObject({
      api_key_id: "legacy-key",
      organization_id: organizationId,
      key_hash: "legacy-key-hash",
      name: "legacy key",
      key_preview: null,
    });
    expect(migrated.keyColumns).toContain("key_preview");
    expect(migrated.tables).toContain("admin_credentials");
    expect(migrated.tables).toContain("admin_sessions");
    expect(migrated.indexes).toContain("idx_webhook_deliveries_webhook_created");
    expect(migrated.tables).toContain("deployment_settings");
    expect(migrated.migrationVersions).toContain(1);
    expect(migrated.migrationVersions).toContain(2);
    expect(migrated.migrationVersions).toContain(3);

    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM _sql_schema_migrations WHERE id >= 2");
    });

    await evictDurableObject(stub);

    const retried = await runInDurableObject(stub, (_instance, state) => {
      const keyColumns = state.storage.sql.exec("PRAGMA table_info(api_keys)").toArray().map((row) => String(row.name));
      const versionTwo = state.storage.sql.exec("SELECT COUNT(*) AS count FROM _sql_schema_migrations WHERE id = 2").one();
      const legacyRows = state.storage.sql.exec("SELECT COUNT(*) AS count FROM api_keys WHERE api_key_id = 'legacy-key'").one();
      return {
        hasKeyPreview: keyColumns.includes("key_preview"),
        versionTwoCount: Number(versionTwo.count),
        legacyKeyCount: Number(legacyRows.count),
      };
    });

    expect(retried.hasKeyPreview).toBe(true);
    expect(retried.versionTwoCount).toBe(1);
    expect(retried.legacyKeyCount).toBe(1);
  });
});
