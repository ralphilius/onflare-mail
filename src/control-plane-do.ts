import { DurableObject } from "cloudflare:workers";
import { encodeUtf8, randomToken, sha256Hex, timingSafeStringEqual } from "./utils";

export type ControlPlaneValue = string | number | null;
type SqlValue = ControlPlaneValue;

function sqlValue(value: unknown): SqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string" || typeof value === "number") return value;
  return String(value);
}

const migrationStatements = [
  `CREATE TABLE IF NOT EXISTS organizations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS api_keys (
    api_key_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id),
    key_hash TEXT NOT NULL UNIQUE,
    name TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS inboxes (
    inbox_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id),
    email TEXT NOT NULL UNIQUE,
    display_name TEXT,
    client_id TEXT,
    status TEXT,
    deactivate_at TEXT,
    signature_json TEXT,
    metadata_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_inboxes_org_client_id
    ON inboxes(organization_id, client_id)
    WHERE client_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_inboxes_org_created
    ON inboxes(organization_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS webhooks (
    webhook_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id),
    url TEXT NOT NULL,
    event_types_json TEXT NOT NULL,
    inbox_ids_json TEXT,
    pod_ids_json TEXT,
    custom_headers_json TEXT,
    metadata_json TEXT,
    secret TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    client_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_webhooks_org_client_id
    ON webhooks(organization_id, client_id)
    WHERE client_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_webhooks_org_created
    ON webhooks(organization_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS events (
    event_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    inbox_id TEXT,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_events_org_created
    ON events(organization_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_inbox_created
    ON events(inbox_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS webhook_deliveries (
    delivery_id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL REFERENCES webhooks(webhook_id),
    event_id TEXT NOT NULL REFERENCES events(event_id),
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    response_status INTEGER,
    response_body TEXT,
    last_error TEXT,
    last_attempt_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(webhook_id, event_id)
  )`,
  `CREATE TABLE IF NOT EXISTS outbound_index (
    provider_message_id TEXT PRIMARY KEY,
    inbox_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_outbound_index_inbox
    ON outbound_index(inbox_id)`,
];

const adminMigrationStatements = [
  `ALTER TABLE api_keys ADD COLUMN key_preview TEXT`,
  `CREATE TABLE IF NOT EXISTS admin_credentials (
    organization_id TEXT PRIMARY KEY REFERENCES organizations(id),
    password_hash TEXT NOT NULL,
    bootstrap_fingerprint TEXT NOT NULL,
    bootstrap_version_timestamp TEXT NOT NULL,
    password_change_required INTEGER NOT NULL DEFAULT 1,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS admin_sessions (
    session_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id),
    token_hash TEXT NOT NULL UNIQUE,
    scope TEXT NOT NULL CHECK (scope IN ('admin', 'password_change')),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_admin_sessions_org_created
    ON admin_sessions(organization_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook_created
    ON webhook_deliveries(webhook_id, created_at DESC, delivery_id DESC)`,
];

const migrations = [
  { version: 1, statements: migrationStatements },
  { version: 2, statements: adminMigrationStatements },
  { version: 3, statements: [
    `CREATE TABLE IF NOT EXISTS deployment_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  ] },
];

export type AdminLoginResult =
  | { status: "not_configured" }
  | { status: "locked" }
  | { status: "invalid" }
  | { status: "credential_changed" }
  | {
    status: "success";
    sessionToken: string;
    sessionId: string;
    expiresAt: string;
    scope: "admin" | "password_change";
    passwordChangeRequired: boolean;
  };

export type AdminLoginInput = {
  organizationId: string;
  password: string;
  bootstrapPassword: string | null;
  bootstrapFingerprint: string | null;
  bootstrapVersionTimestamp: string | null;
  now: string;
};

export type AdminPasswordChangeResult =
  | { status: "not_configured" }
  | { status: "locked" }
  | { status: "invalid_current" }
  | { status: "credential_changed" }
  | {
    status: "success";
    sessionToken: string;
    sessionId: string;
    expiresAt: string;
  };

export type AdminPasswordChangeInput = {
  organizationId: string;
  currentPassword: string;
  nextPassword: string;
  now: string;
};

type AdminCredentialRow = {
  organization_id: string;
  password_hash: string;
  bootstrap_fingerprint: string;
  bootstrap_version_timestamp: string;
  password_change_required: number;
  failed_attempts: number;
  locked_until: string | null;
  created_at: string;
  updated_at: string;
};

type PasswordAdmission =
  | { status: "not_configured" }
  | { status: "locked" }
  | { status: "admitted"; passwordHash: string; passwordChangeRequired: boolean };

const adminSessionTokenPrefix = "oms_";
const adminSessionIdPrefix = "as_";
const adminSessionLifetimeMs = 12 * 60 * 60 * 1000;
const passwordChangeSessionLifetimeMs = 15 * 60 * 1000;
const loginLockLifetimeMs = 15 * 60 * 1000;
const loginLockThreshold = 5;
const pbkdf2Iterations = 100000;

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^(?:[0-9a-f]{2})+$/.test(value)) return null;
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

async function hashAdminPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", encodeUtf8(password), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: pbkdf2Iterations },
    key,
    256,
  );
  return `pbkdf2-sha256$${pbkdf2Iterations}$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(derived))}`;
}

async function verifyAdminPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 4) return false;
  const [algorithm, iterationText, saltHex, expectedHex] = parts;
  if (algorithm !== "pbkdf2-sha256" || !iterationText || !saltHex || !expectedHex) return false;
  if (!/^\d+$/.test(iterationText)) return false;
  const iterations = Number(iterationText);
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > pbkdf2Iterations) return false;
  if (!/^[0-9a-f]{32}$/.test(saltHex) || !/^[0-9a-f]{64}$/.test(expectedHex)) return false;
  const salt = hexToBytes(saltHex);
  if (!salt) return false;
  const key = await crypto.subtle.importKey("raw", encodeUtf8(password), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256,
  );
  return timingSafeStringEqual(bytesToHex(new Uint8Array(derived)), expectedHex);
}

function parseTimestampMs(value: string): number | null {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function addMilliseconds(iso: string, milliseconds: number): string {
  return new Date(Date.parse(iso) + milliseconds).toISOString();
}

export class ControlPlane extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
  }

  migrate(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS _sql_schema_migrations (
      id INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )`);
    const version = this.sql.exec<{ version: number }>("SELECT COALESCE(MAX(id), 0) AS version FROM _sql_schema_migrations").one().version;
    for (const migration of migrations.filter((candidate) => candidate.version > version).sort((left, right) => left.version - right.version)) {
      this.ctx.storage.transactionSync(() => {
        const hasKeyPreview = migration.version === 2
          ? this.sql.exec<{ name: string }>("PRAGMA table_info(api_keys)").toArray().some((column) => column.name === "key_preview")
          : true;
        for (const statement of migration.statements) {
          if (migration.version === 2 && statement.startsWith("ALTER TABLE api_keys ADD COLUMN key_preview") && hasKeyPreview) continue;
          this.sql.exec(statement);
        }
        this.sql.exec("INSERT INTO _sql_schema_migrations (id, applied_at) VALUES (?, ?)", migration.version, new Date().toISOString());
      });
    }
  }

  query(sql: string, params: ControlPlaneValue[]): { results: Array<Record<string, ControlPlaneValue>>; rowsWritten: number } {
    const cursor = this.sql.exec<Record<string, SqlStorageValue>>(sql, ...params.map(sqlValue));
    return {
      results: cursor.toArray() as Array<Record<string, ControlPlaneValue>>,
      rowsWritten: cursor.rowsWritten,
    };
  }

  async getOrCreateDeploymentSecret(key: string): Promise<string> {
    return this.ctx.storage.transactionSync(() => {
      const existing = this.sql.exec<{ value: string }>("SELECT value FROM deployment_settings WHERE key = ?", key).toArray()[0]?.value;
      if (existing) return existing;
      const created = randomToken(32);
      this.sql.exec("INSERT INTO deployment_settings (key, value) VALUES (?, ?)", key, created);
      return created;
    });
  }

  private readAdminCredential(organizationId: string): AdminCredentialRow | null {
    return this.sql.exec<AdminCredentialRow>(
      `SELECT organization_id, password_hash, bootstrap_fingerprint, bootstrap_version_timestamp,
        password_change_required, failed_attempts, locked_until, created_at, updated_at
       FROM admin_credentials WHERE organization_id = ?`,
      organizationId,
    ).toArray()[0] ?? null;
  }

  private admitPasswordAttempt(organizationId: string, now: string): PasswordAdmission {
    return this.ctx.storage.transactionSync((): PasswordAdmission => {
      const row = this.readAdminCredential(organizationId);
      if (!row) return { status: "not_configured" };
      const nowMs = Date.parse(now);
      const lockedUntilMs = row.locked_until ? parseTimestampMs(row.locked_until) : null;
      if (lockedUntilMs !== null && lockedUntilMs > nowMs) return { status: "locked" };

      const priorFailures = row.locked_until ? 0 : row.failed_attempts;
      const failures = priorFailures + 1;
      const lockedUntil = failures >= loginLockThreshold ? addMilliseconds(now, loginLockLifetimeMs) : null;
      this.sql.exec(
        "UPDATE admin_credentials SET failed_attempts = ?, locked_until = ? WHERE organization_id = ?",
        failures,
        lockedUntil,
        organizationId,
      );
      return {
        status: "admitted",
        passwordHash: row.password_hash,
        passwordChangeRequired: row.password_change_required !== 0,
      };
    });
  }

  private insertAdminSession(organizationId: string, scope: "admin" | "password_change", now: string, tokenHash: string, sessionId: string, expiresAt: string): void {
    this.sql.exec(
      `INSERT INTO admin_sessions (
        session_id, organization_id, token_hash, scope, created_at, expires_at, last_used_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
      sessionId,
      organizationId,
      tokenHash,
      scope,
      now,
      expiresAt,
    );
  }

  async loginAdmin(input: AdminLoginInput): Promise<AdminLoginResult> {
    // A missing version timestamp only disables rotation candidacy (handled in the version
    // comparison below); it must not block ordinary logins with an established credential.
    if (input.bootstrapPassword === null || input.bootstrapFingerprint === null) {
      return { status: "not_configured" };
    }
    const bootstrapPassword = input.bootstrapPassword;
    const bootstrapFingerprint = input.bootstrapFingerprint;
    // Empty string parses as an invalid timestamp, so a missing version timestamp disables
    // rotation reconciliation (fail-safe) without breaking the NOT NULL column or login itself.
    const bootstrapVersionTimestamp = input.bootstrapVersionTimestamp ?? "";

    const initialCredential = this.readAdminCredential(input.organizationId);
    if (!initialCredential || initialCredential.bootstrap_fingerprint !== bootstrapFingerprint) {
      const proofQualified = await timingSafeStringEqual(input.password, bootstrapPassword);
      // The 100k-iteration hash is consumed only when provisioning the first credential or when
      // the proof of possession passed. Skipping it otherwise closes unauthenticated CPU
      // amplification during the rotation-pending window.
      const needsHash = !initialCredential || proofQualified;
      const bootstrapPasswordHash = needsHash ? await hashAdminPassword(bootstrapPassword) : "";
      this.ctx.storage.transactionSync(() => {
        const current = this.readAdminCredential(input.organizationId);
        if (!current) {
          if (!needsHash) return;
          this.sql.exec(
            `INSERT INTO admin_credentials (
              organization_id, password_hash, bootstrap_fingerprint, bootstrap_version_timestamp,
              password_change_required, failed_attempts, locked_until, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 1, 0, NULL, ?, ?)`,
            input.organizationId,
            bootstrapPasswordHash,
            bootstrapFingerprint,
            bootstrapVersionTimestamp,
            input.now,
            input.now,
          );
          return;
        }
        if (current.bootstrap_fingerprint === bootstrapFingerprint) return;
        const currentVersionMs = parseTimestampMs(current.bootstrap_version_timestamp);
        const candidateVersionMs = parseTimestampMs(bootstrapVersionTimestamp);
        // A null stored timestamp means the credential was provisioned before version
        // metadata existed: any valid candidate is definitionally newer, so rotation
        // must proceed or the recovery path is permanently bricked. A null candidate
        // still loses — rollback protection depends on provable ordering.
        if (
          !proofQualified
          || candidateVersionMs === null
          || (currentVersionMs !== null && currentVersionMs >= candidateVersionMs)
        ) return;

        this.sql.exec(
          `UPDATE admin_credentials SET
            password_hash = ?, bootstrap_fingerprint = ?, bootstrap_version_timestamp = ?,
            password_change_required = 1, failed_attempts = 0, locked_until = NULL, updated_at = ?
           WHERE organization_id = ?`,
          bootstrapPasswordHash,
          bootstrapFingerprint,
          bootstrapVersionTimestamp,
          input.now,
          input.organizationId,
        );
        this.sql.exec(
          "UPDATE admin_sessions SET revoked_at = ? WHERE organization_id = ? AND revoked_at IS NULL",
          input.now,
          input.organizationId,
        );
      });
    }

    const credential = this.readAdminCredential(input.organizationId);
    if (!credential) return { status: "not_configured" };

    const admission = this.admitPasswordAttempt(input.organizationId, input.now);
    if (admission.status === "locked" || admission.status === "not_configured") return admission.status === "locked" ? { status: "locked" } : { status: "not_configured" };

    const passwordValid = await verifyAdminPassword(input.password, admission.passwordHash);
    if (!passwordValid) return { status: "invalid" };

    const sessionToken = `${adminSessionTokenPrefix}${randomToken(32)}`;
    const sessionId = `${adminSessionIdPrefix}${randomToken(16)}`;
    const tokenHash = await sha256Hex(sessionToken);

    return this.ctx.storage.transactionSync((): AdminLoginResult => {
      const current = this.readAdminCredential(input.organizationId);
      if (!current || current.password_hash !== admission.passwordHash) return { status: "credential_changed" };
      const passwordChangeRequired = current.password_change_required !== 0;
      const scope = passwordChangeRequired ? "password_change" as const : "admin" as const;
      const expiresAt = addMilliseconds(input.now, passwordChangeRequired ? passwordChangeSessionLifetimeMs : adminSessionLifetimeMs);
      this.sql.exec(
        "UPDATE admin_credentials SET failed_attempts = 0, locked_until = NULL WHERE organization_id = ?",
        input.organizationId,
      );
      this.insertAdminSession(input.organizationId, scope, input.now, tokenHash, sessionId, expiresAt);
      return {
        status: "success",
        sessionToken,
        sessionId,
        expiresAt,
        scope,
        passwordChangeRequired,
      };
    });
  }

  async changeAdminPassword(input: AdminPasswordChangeInput): Promise<AdminPasswordChangeResult> {
    const admission = this.admitPasswordAttempt(input.organizationId, input.now);
    if (admission.status === "locked" || admission.status === "not_configured") return admission.status === "locked" ? { status: "locked" } : { status: "not_configured" };

    const passwordValid = await verifyAdminPassword(input.currentPassword, admission.passwordHash);
    if (!passwordValid) return { status: "invalid_current" };

    const nextPasswordHash = await hashAdminPassword(input.nextPassword);
    const sessionToken = `${adminSessionTokenPrefix}${randomToken(32)}`;
    const sessionId = `${adminSessionIdPrefix}${randomToken(16)}`;
    const tokenHash = await sha256Hex(sessionToken);

    return this.ctx.storage.transactionSync((): AdminPasswordChangeResult => {
      const current = this.readAdminCredential(input.organizationId);
      if (!current || current.password_hash !== admission.passwordHash) return { status: "credential_changed" };
      const expiresAt = addMilliseconds(input.now, adminSessionLifetimeMs);
      this.sql.exec(
        `UPDATE admin_credentials SET
          password_hash = ?, password_change_required = 0, failed_attempts = 0,
          locked_until = NULL, updated_at = ?
         WHERE organization_id = ?`,
        nextPasswordHash,
        input.now,
        input.organizationId,
      );
      this.sql.exec(
        "UPDATE admin_sessions SET revoked_at = ? WHERE organization_id = ? AND revoked_at IS NULL",
        input.now,
        input.organizationId,
      );
      this.insertAdminSession(input.organizationId, "admin", input.now, tokenHash, sessionId, expiresAt);
      return {
        status: "success",
        sessionToken,
        sessionId,
        expiresAt,
      };
    });
  }
}
