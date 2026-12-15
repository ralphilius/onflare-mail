const TOKEN_KEY = "onflare.admin.session";
const ADMIN_BASE = "/admin/api";
const V0_BASE = "/admin/api/v0";

export class ApiError extends Error {
  constructor(status, code, message, fix) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.fix = fix;
  }
}

let sessionInvalidHandler = null;
let passwordChangeRequiredHandler = null;

export function setSessionHandlers({ onSessionInvalid, onPasswordChangeRequired } = {}) {
  sessionInvalidHandler = typeof onSessionInvalid === "function" ? onSessionInvalid : null;
  passwordChangeRequiredHandler = typeof onPasswordChangeRequired === "function" ? onPasswordChangeRequired : null;
}

export function getSessionToken() {
  return sessionStorage.getItem(TOKEN_KEY);
}

export function storeSessionToken(token) {
  sessionStorage.setItem(TOKEN_KEY, token);
}

export function clearSessionToken() {
  sessionStorage.removeItem(TOKEN_KEY);
}

function encodePathParameter(value) {
  return encodeURIComponent(String(value));
}

function queryString(parameters) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(parameters)) {
    if (value === undefined || value === null || value === "") continue;
    query.set(key, String(value));
  }
  const serialized = query.toString();
  return serialized ? `?${serialized}` : "";
}

function normalizeError(response, payload) {
  const fallbackMessage = response.status
    ? `The API returned HTTP ${response.status}.`
    : "The control panel could not reach the API.";
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload;
    return new ApiError(
      response.status,
      typeof record.code === "string" && record.code ? record.code : `http_${response.status}`,
      typeof record.message === "string" && record.message ? record.message : fallbackMessage,
      typeof record.fix === "string" && record.fix ? record.fix : undefined,
    );
  }
  return new ApiError(response.status, `http_${response.status}`, fallbackMessage);
}

async function parseJsonPayload(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function request(path, { method = "GET", body } = {}) {
  const headers = new Headers();
  const token = getSessionToken();
  if (token) headers.set("authorization", `Bearer ${token}`);

  const init = {
    method,
    headers,
    cache: "no-store",
    credentials: "same-origin",
  };
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    init.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new ApiError(0, "network_error", "The control panel could not reach the API.", "Check that the Worker is running and try again.");
  }

  const payload = await parseJsonPayload(response);
  if (!response.ok) {
    const error = normalizeError(response, payload);
    // Credential-validation failures are form errors; session-authentication failures end the session.
    // Only the session that actually failed may be torn down: a response authenticating a stale
    // credential (logged out or rotated mid-flight) must not destroy the current session state.
    if (
      response.status === 401 &&
      error.code !== "invalid_admin_password" &&
      error.code !== "invalid_current_password" &&
      getSessionToken() === token
    ) {
      clearSessionToken();
      sessionInvalidHandler?.(error);
    }
    if (response.status === 403 && error.code === "admin_password_change_required") {
      passwordChangeRequiredHandler?.(error);
    }
    throw error;
  }
  return payload;
}

function adminRequest(path, options) {
  return request(`${ADMIN_BASE}${path}`, options);
}

function v0Request(path, options) {
  return request(`${V0_BASE}/${path}`, options);
}

export function login(password) {
  return adminRequest("/login", {
    method: "POST",
    body: { password },
  });
}

export function getAdminSession() {
  return adminRequest("/session");
}

export function logoutAdmin() {
  return adminRequest("/logout", { method: "POST" });
}

export function changeAdminPassword(currentPassword, nextPassword) {
  return adminRequest("/password", {
    method: "POST",
    body: {
      current_password: currentPassword,
      next_password: nextPassword,
    },
  });
}

export function listApiKeys() {
  return adminRequest("/api-keys");
}

export function createApiKey(name) {
  const body = name ? { name } : {};
  return adminRequest("/api-keys", {
    method: "POST",
    body,
  });
}

export function revokeApiKey(apiKeyId) {
  return adminRequest(`/api-keys/${encodePathParameter(apiKeyId)}/revoke`, { method: "POST" });
}

export function listInboxes({ limit = 50, pageToken } = {}) {
  return v0Request(`inboxes${queryString({ limit, page_token: pageToken })}`);
}

export function createInbox(input) {
  return v0Request("inboxes", {
    method: "POST",
    body: input,
  });
}

export function getInbox(inboxId) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}`);
}

export function listThreads(inboxId, { limit = 50, pageToken } = {}) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}/threads${queryString({ limit, page_token: pageToken })}`);
}

export function getThread(inboxId, threadId, { limit = 100, pageToken } = {}) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}/threads/${encodePathParameter(threadId)}${queryString({ limit, page_token: pageToken })}`);
}

export function listMessages(inboxId, { limit = 50, pageToken } = {}) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}/messages${queryString({ limit, page_token: pageToken })}`);
}

export function searchMessages(inboxId, { q, direction, limit = 50, pageToken } = {}) {
  return v0Request(
    `inboxes/${encodePathParameter(inboxId)}/messages/search${queryString({ q, direction, limit, page_token: pageToken })}`,
  );
}

export function listDrafts(inboxId, { limit = 50, pageToken } = {}) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}/drafts${queryString({ limit, page_token: pageToken })}`);
}

export function createDraft(inboxId, input) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}/drafts`, { method: "POST", body: input });
}

export function getDraft(inboxId, draftId) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}/drafts/${encodePathParameter(draftId)}`);
}

export function updateDraft(inboxId, draftId, patch) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}/drafts/${encodePathParameter(draftId)}`, { method: "PATCH", body: patch });
}

export function deleteDraft(inboxId, draftId) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}/drafts/${encodePathParameter(draftId)}`, { method: "DELETE" });
}

export function sendDraft(inboxId, draftId) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}/drafts/${encodePathParameter(draftId)}/send`, { method: "POST", body: {} });
}

export function getMessage(inboxId, messageId) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}/messages/${encodePathParameter(messageId)}`);
}

export function getRawMessageDownload(inboxId, messageId) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}/messages/${encodePathParameter(messageId)}/raw`);
}

export function getAttachmentDownload(inboxId, messageId, attachmentId) {
  return v0Request(`inboxes/${encodePathParameter(inboxId)}/messages/${encodePathParameter(messageId)}/attachments/${encodePathParameter(attachmentId)}`);
}

export function listWebhooks() {
  return v0Request("webhooks");
}

export function createWebhook(input) {
  return v0Request("webhooks", {
    method: "POST",
    body: input,
  });
}

export function updateWebhook(webhookId, input) {
  return v0Request(`webhooks/${encodePathParameter(webhookId)}`, {
    method: "PATCH",
    body: input,
  });
}

export function deleteWebhook(webhookId) {
  return v0Request(`webhooks/${encodePathParameter(webhookId)}`, {
    method: "DELETE",
  });
}

export function listWebhookDeliveries(webhookId, { limit = 50, pageToken } = {}) {
  return v0Request(`webhooks/${encodePathParameter(webhookId)}/deliveries${queryString({ limit, page_token: pageToken })}`);
}

export function listEvents({ limit = 50, pageToken } = {}) {
  return v0Request(`events${queryString({ limit, page_token: pageToken })}`);
}
