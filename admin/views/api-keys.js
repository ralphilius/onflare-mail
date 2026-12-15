import { createApiKey, listApiKeys, revokeApiKey } from "../api.js";
import {
  announce,
  appendTableRow,
  badge,
  clearFieldErrors,
  createButton,
  createField,
  createSecretPanel,
  createTable,
  createViewHeader,
  el,
  emptyBlock,
  errorBlock,
  errorMessage,
  formatDateTime,
  loadingBlock,
  replaceChildren,
  runButtonTask,
  valueOrDash,
} from "../ui.js";

const FULL_ACCESS_HELP = "Generated keys have full access to this organization's inboxes, messages, events, and webhooks.";
const ROOT_KEY_NOTE = "ROOT_API_KEY remains active as an unmanaged deployment credential. Rotate it only as a Worker secret; it is not listed here.";

export function renderApiKeysView(container, ctx) {
  const state = {
    keys: [],
  };
  let requestVersion = 0;

  async function refreshKeys() {
    const version = ++requestVersion;
    replaceChildren(listBody, loadingBlock("Loading API keys…"));
    try {
      const payload = await listApiKeys();
      if (!ctx.isCurrent() || version !== requestVersion) return;
      state.keys = Array.isArray(payload?.api_keys) ? payload.api_keys : [];
      renderKeys();
    } catch (error) {
      if (!ctx.isCurrent() || version !== requestVersion) return;
      replaceChildren(listBody, errorBlock(error, () => void refreshKeys()));
    }
  }

  function keyStatus(key) {
    if (typeof key?.status === "string" && key.status) return key.status;
    return key?.revoked_at ? "revoked" : "active";
  }

  function keyLabel(key) {
    return typeof key?.name === "string" && key.name ? key.name : key?.api_key_id ?? "this API key";
  }

  function renderKeys() {
    if (!state.keys.length) {
      replaceChildren(listBody, emptyBlock("No API keys", "Create a key to authenticate REST API or MCP clients."));
      return;
    }

    const { scroll, tbody } = createTable(["Name", "Preview", "Status", "Created", "Last used", "Revoked", "Actions"]);
    for (const key of state.keys) {
      const status = keyStatus(key);
      const revokeButton = createButton("Revoke", {
        className: "button button-danger",
        small: true,
      });
      revokeButton.disabled = status === "revoked";
      revokeButton.addEventListener("click", () => {
        if (!window.confirm(`Revoke API key "${keyLabel(key)}"? This cannot be undone.`)) return;
        void runButtonTask(revokeButton, "Revoking…", async () => {
          try {
            const updated = await revokeApiKey(key.api_key_id);
            if (!ctx.isCurrent()) return;
            const index = state.keys.findIndex((item) => item?.api_key_id === key.api_key_id);
            if (index >= 0 && updated && typeof updated === "object") state.keys[index] = updated;
            else if (index >= 0) state.keys[index] = { ...state.keys[index], status: "revoked" };
            renderKeys();
            announce("API key revoked.");
          } catch (error) {
            announce(errorMessage(error, "The API key could not be revoked."));
          }
        });
      });

      appendTableRow(tbody, [
        valueOrDash(key?.name),
        el("span", { className: "identifier", text: valueOrDash(key?.key_preview) }),
        badge(status, status === "active" ? "accent" : "muted"),
        formatDateTime(key?.created_at),
        formatDateTime(key?.last_used_at),
        formatDateTime(key?.revoked_at),
        el("div", { className: "actions-cell" }, revokeButton),
      ], { data: { apiKeyId: key?.api_key_id ?? "" } });
    }
    replaceChildren(listBody, scroll);
  }

  function showCreatedSecret(result) {
    if (!result || typeof result.token !== "string" || !result.token) return;
    const panel = createSecretPanel({
      title: "API key created",
      secret: result.token,
      description: "Copy this token now. It will not be shown again.",
      headingLevel: 2,
    });
    replaceChildren(secretContainer, panel);
    panel.focus();
  }

  const nameField = createField({
    label: "Key name",
    type: "text",
    name: "name",
    maxLength: 120,
    help: FULL_ACCESS_HELP,
    placeholder: "Optional name",
    wide: true,
  });
  const createButtonElement = createButton("Create API key", {
    className: "button button-primary",
    type: "submit",
  });
  const createForm = el(
    "form",
    { className: "form-grid", attrs: { novalidate: true } },
    nameField.wrapper,
    el("div", { className: "form-actions" }, createButtonElement),
  );

  createForm.addEventListener("submit", (event) => {
    event.preventDefault();
    clearFieldErrors(nameField);
    const name = nameField.input.value.trim();
    if (name.length > 120) {
      nameField.setError("Key name must be at most 120 characters.");
      return;
    }
    void runButtonTask(createButtonElement, "Creating…", async () => {
      try {
        const result = await createApiKey(name || undefined);
        if (!ctx.isCurrent()) return;
        createForm.reset();
        showCreatedSecret(result);
        announce("API key created.");
        await refreshKeys();
      } catch (error) {
        if (!ctx.isCurrent()) return;
        nameField.setError(errorMessage(error, "The API key could not be created."));
      }
    });
  });

  const { header } = createViewHeader(
    "API keys",
    "Create and revoke full-organization credentials for REST API and MCP clients.",
    async () => {
      await refreshKeys();
      announce("API keys refreshed.");
    },
  );

  const secretContainer = el("div");
  const listBody = el("div", { className: "panel-body" }, loadingBlock("Loading API keys…"));
  const root = el(
    "section",
    { className: "view" },
    header,
    el("p", { className: "info-note", text: ROOT_KEY_NOTE }),
    secretContainer,
    el(
      "div",
      { className: "panel-stack" },
      el(
        "section",
        { className: "panel" },
        el(
          "div",
          { className: "panel-header" },
          el("h2", { text: "Create API key" }),
          el("p", { text: "The plaintext token is shown once after creation." }),
        ),
        el("div", { className: "panel-body" }, createForm),
      ),
      el(
        "section",
        { className: "panel" },
        el("div", { className: "panel-header" }, el("h2", { text: "API keys" })),
        listBody,
      ),
    ),
  );

  container.append(root);
  void refreshKeys();
}
