import {
  createWebhook,
  deleteWebhook,
  listWebhookDeliveries,
  listWebhooks,
  updateWebhook,
} from "../api.js";
import {
  announce,
  appendTableRow,
  badge,
  clearFieldErrors,
  createButton,
  createCheckboxField,
  createField,
  createLoadMoreButton,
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

const EVENT_TYPES_HELP = "Available events: message.received, message.sent, message.delivered, message.bounced, message.complained, message.rejected.";

export function renderWebhooksView(container, ctx) {
  const state = {
    webhooks: [],
    editingId: null,
    selectedWebhookId: null,
    deliveries: [],
    deliveriesNextPageToken: null,
  };
  let webhookRequestVersion = 0;
  let deliveryRequestVersion = 0;

  function commaSeparated(value) {
    return value.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  }

  function webhookScope(webhook) {
    return Array.isArray(webhook?.inbox_ids) && webhook.inbox_ids.length ? webhook.inbox_ids.join(", ") : "All inboxes";
  }

  function resetEditor() {
    state.editingId = null;
    editorForm.reset();
    enabledField.input.checked = true;
    clearFieldErrors(urlField, eventTypesField, inboxIdsField);
    editorHeading.textContent = "Create webhook endpoint";
    submitButton.textContent = "Create webhook";
    cancelEditButton.hidden = true;
  }

  function startEdit(webhook) {
    state.editingId = typeof webhook?.webhook_id === "string" ? webhook.webhook_id : null;
    urlField.input.value = typeof webhook?.url === "string" ? webhook.url : "";
    eventTypesField.input.value = Array.isArray(webhook?.event_types) ? webhook.event_types.join(", ") : "";
    inboxIdsField.input.value = Array.isArray(webhook?.inbox_ids) ? webhook.inbox_ids.join(", ") : "";
    enabledField.input.checked = webhook?.enabled !== false;
    clearFieldErrors(urlField, eventTypesField, inboxIdsField);
    editorHeading.textContent = "Edit webhook endpoint";
    submitButton.textContent = "Save webhook";
    cancelEditButton.hidden = false;
    urlField.input.focus();
  }

  function validateEditor() {
    clearFieldErrors(urlField, eventTypesField, inboxIdsField);
    let valid = true;
    const url = urlField.input.value.trim();
    const eventTypes = commaSeparated(eventTypesField.input.value);
    const inboxIds = commaSeparated(inboxIdsField.input.value);

    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("unsupported protocol");
    } catch {
      urlField.setError("Enter an absolute https or http URL.");
      valid = false;
    }
    if (!eventTypes.length) {
      eventTypesField.setError("Enter at least one event type.");
      valid = false;
    }
    return {
      valid,
      input: {
        url,
        event_types: eventTypes,
        inbox_ids: inboxIds,
        enabled: enabledField.input.checked,
      },
    };
  }

  function editorError(error) {
    if (error?.code === "invalid_url") {
      urlField.setError(errorMessage(error));
    } else if (error?.code === "missing_event_types") {
      eventTypesField.setError(errorMessage(error));
    } else {
      urlField.setError(errorMessage(error, "The webhook endpoint could not be saved."));
    }
  }

  async function refreshWebhooks() {
    const version = ++webhookRequestVersion;
    replaceChildren(listBody, loadingBlock("Loading webhook endpoints…"));
    try {
      const payload = await listWebhooks();
      if (!ctx.isCurrent() || version !== webhookRequestVersion) return;
      state.webhooks = Array.isArray(payload?.webhooks) ? payload.webhooks : [];
      renderWebhooks();
    } catch (error) {
      if (!ctx.isCurrent() || version !== webhookRequestVersion) return;
      replaceChildren(listBody, errorBlock(error, () => void refreshWebhooks()));
    }
  }

  async function refreshDeliveries() {
    if (!state.selectedWebhookId) return;
    const webhookId = state.selectedWebhookId;
    const version = ++deliveryRequestVersion;
    replaceChildren(deliveriesBody, loadingBlock("Loading deliveries…"));
    try {
      const payload = await listWebhookDeliveries(webhookId, { limit: 50 });
      if (!ctx.isCurrent() || version !== deliveryRequestVersion || state.selectedWebhookId !== webhookId) return;
      state.deliveries = Array.isArray(payload?.deliveries) ? payload.deliveries : [];
      state.deliveriesNextPageToken = typeof payload?.next_page_token === "string" ? payload.next_page_token : null;
      renderDeliveries();
    } catch (error) {
      if (!ctx.isCurrent() || version !== deliveryRequestVersion || state.selectedWebhookId !== webhookId) return;
      replaceChildren(deliveriesBody, errorBlock(error, () => void refreshDeliveries()));
    }
  }

  async function loadMoreDeliveries() {
    const pageToken = state.deliveriesNextPageToken;
    const webhookId = state.selectedWebhookId;
    if (!pageToken || !webhookId) return;
    const version = deliveryRequestVersion;
    const payload = await listWebhookDeliveries(webhookId, { limit: 50, pageToken });
    if (!ctx.isCurrent() || version !== deliveryRequestVersion || state.selectedWebhookId !== webhookId) return;
    const existing = new Set(state.deliveries.map((delivery) => delivery?.delivery_id).filter(Boolean));
    for (const delivery of Array.isArray(payload?.deliveries) ? payload.deliveries : []) {
      if (delivery?.delivery_id && existing.has(delivery.delivery_id)) continue;
      state.deliveries.push(delivery);
      if (delivery?.delivery_id) existing.add(delivery.delivery_id);
    }
    state.deliveriesNextPageToken = typeof payload?.next_page_token === "string" ? payload.next_page_token : null;
    renderDeliveries();
  }

  function renderWebhooks() {
    if (!state.webhooks.length) {
      replaceChildren(listBody, emptyBlock("No webhook endpoints", "Create an endpoint to receive signed organization events."));
      return;
    }

    const { scroll, tbody } = createTable(["URL", "Event types", "Enabled", "Inbox scope", "Created", "Actions"]);
    for (const webhook of state.webhooks) {
      const editButton = createButton("Edit", { className: "button button-quiet", small: true });
      editButton.addEventListener("click", () => startEdit(webhook));

      const deliveriesButton = createButton("Deliveries", { className: "button button-quiet", small: true });
      deliveriesButton.addEventListener("click", () => {
        state.selectedWebhookId = webhook.webhook_id;
        deliveriesFor.textContent = typeof webhook.url === "string" ? webhook.url : "Selected endpoint";
        void refreshDeliveries();
      });

      const deleteButton = createButton("Delete", { className: "button button-danger", small: true });
      deleteButton.addEventListener("click", () => {
        if (!window.confirm(`Delete webhook endpoint "${webhook.url ?? webhook.webhook_id}"?`)) return;
        void runButtonTask(deleteButton, "Deleting…", async () => {
          try {
            await deleteWebhook(webhook.webhook_id);
            if (!ctx.isCurrent()) return;
            if (state.editingId === webhook.webhook_id) resetEditor();
            if (state.selectedWebhookId === webhook.webhook_id) {
              state.selectedWebhookId = null;
              state.deliveries = [];
              state.deliveriesNextPageToken = null;
              deliveriesFor.textContent = "Select a webhook endpoint to inspect deliveries.";
              replaceChildren(deliveriesBody, emptyBlock("No endpoint selected", "Choose Deliveries for a webhook endpoint."));
            }
            announce("Webhook endpoint deleted.");
            await refreshWebhooks();
          } catch (error) {
            announce(errorMessage(error, "The webhook endpoint could not be deleted."));
          }
        });
      });

      appendTableRow(tbody, [
        el("span", { className: "identifier", text: valueOrDash(webhook?.url) }),
        valueOrDash(Array.isArray(webhook?.event_types) ? webhook.event_types.join(", ") : null),
        badge(webhook?.enabled === false ? "Disabled" : "Enabled", webhook?.enabled === false ? "muted" : "accent"),
        el("span", { className: "identifier", text: webhookScope(webhook) }),
        formatDateTime(webhook?.created_at),
        el("div", { className: "actions-cell row-actions" }, editButton, deliveriesButton, deleteButton),
      ], { data: { webhookId: webhook?.webhook_id ?? "" } });
    }
    replaceChildren(listBody, scroll);
  }

  function renderDeliveries() {
    if (!state.deliveries.length) {
      replaceChildren(deliveriesBody, emptyBlock("No deliveries yet", "Delivery attempts for this endpoint will appear here."));
      return;
    }

    const { scroll, tbody } = createTable(["Event ID", "Status", "Attempts", "Response status", "Last error", "Last attempt", "Created"]);
    for (const delivery of state.deliveries) {
      appendTableRow(tbody, [
        el("span", { className: "identifier", text: valueOrDash(delivery?.event_id) }),
        badge(valueOrDash(delivery?.status), delivery?.status === "success" ? "accent" : "muted"),
        typeof delivery?.attempts === "number" ? String(delivery.attempts) : valueOrDash(delivery?.attempts),
        valueOrDash(delivery?.response_status),
        valueOrDash(delivery?.last_error),
        formatDateTime(delivery?.last_attempt_at),
        formatDateTime(delivery?.created_at),
      ], { data: { deliveryId: delivery?.delivery_id ?? "" } });
    }

    const children = [scroll];
    if (state.deliveriesNextPageToken) {
      children.push(el("div", { className: "table-footer" }, createLoadMoreButton(loadMoreDeliveries)));
    }
    replaceChildren(deliveriesBody, ...children);
  }

  async function refreshAll() {
    const tasks = [refreshWebhooks()];
    if (state.selectedWebhookId) tasks.push(refreshDeliveries());
    await Promise.all(tasks);
  }

  const urlField = createField({
    label: "Endpoint URL",
    type: "url",
    name: "url",
    required: true,
    help: "Use an absolute https or http URL.",
    placeholder: "https://example.com/hook",
    wide: true,
  });
  const eventTypesField = createField({
    label: "Event types",
    type: "text",
    name: "event_types",
    required: true,
    help: EVENT_TYPES_HELP,
    placeholder: "message.received, message.delivered",
    wide: true,
  });
  const inboxIdsField = createField({
    label: "Inbox IDs",
    type: "text",
    name: "inbox_ids",
    help: "Comma-separated inbox IDs. Leave empty to include all inboxes.",
    placeholder: "agent@example.com, another@example.com",
    wide: true,
  });
  const enabledField = createCheckboxField({
    label: "Enabled",
    help: "Disabled endpoints do not receive deliveries.",
    checked: true,
    name: "enabled",
  });

  const submitButton = createButton("Create webhook", {
    className: "button button-primary",
    type: "submit",
  });
  const cancelEditButton = createButton("Cancel edit", { className: "button button-secondary" });
  cancelEditButton.hidden = true;
  cancelEditButton.addEventListener("click", resetEditor);

  const editorForm = el(
    "form",
    { className: "form-grid", attrs: { novalidate: true } },
    urlField.wrapper,
    eventTypesField.wrapper,
    inboxIdsField.wrapper,
    enabledField.wrapper,
    el("div", { className: "form-actions" }, submitButton, cancelEditButton),
  );

  editorForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const { valid, input } = validateEditor();
    if (!valid) return;
    void runButtonTask(submitButton, state.editingId ? "Saving…" : "Creating…", async () => {
      try {
        if (state.editingId) {
          await updateWebhook(state.editingId, input);
          if (!ctx.isCurrent()) return;
          announce("Webhook endpoint updated.");
          resetEditor();
        } else {
          const created = await createWebhook(input);
          if (!ctx.isCurrent()) return;
          if (created && typeof created.secret === "string" && created.secret) {
            const panel = createSecretPanel({
              title: "Webhook endpoint created",
              secret: created.secret,
              description: "Copy this signing secret now. It will not be shown again.",
              headingLevel: 2,
            });
            replaceChildren(secretContainer, panel);
            panel.focus();
          }
          announce("Webhook endpoint created.");
          resetEditor();
        }
        await refreshWebhooks();
      } catch (error) {
        if (!ctx.isCurrent()) return;
        editorError(error);
      }
    });
  });

  async function refreshAndAnnounce() {
    await refreshAll();
    announce("Webhooks refreshed.");
  }

  const { header } = createViewHeader(
    "Webhooks",
    "Manage signed webhook endpoints and inspect delivery attempts.",
    refreshAndAnnounce,
  );

  const editorHeading = el("h2", { text: "Create webhook endpoint" });
  const secretContainer = el("div");
  const listBody = el("div", { className: "panel-body" }, loadingBlock("Loading webhook endpoints…"));
  const deliveriesFor = el("p", { text: "Select a webhook endpoint to inspect deliveries." });
  const deliveriesBody = el("div", { className: "panel-body" }, emptyBlock("No endpoint selected", "Choose Deliveries for a webhook endpoint."));

  const root = el(
    "section",
    { className: "view" },
    header,
    secretContainer,
    el(
      "div",
      { className: "panel-stack" },
      el(
        "section",
        { className: "panel" },
        el("div", { className: "panel-header" }, editorHeading),
        el("div", { className: "panel-body" }, editorForm),
      ),
      el(
        "section",
        { className: "panel" },
        el("div", { className: "panel-header" }, el("h2", { text: "Webhook endpoints" })),
        listBody,
      ),
      el(
        "section",
        { className: "panel" },
        el("div", { className: "panel-header" }, el("h2", { text: "Deliveries" }), deliveriesFor),
        deliveriesBody,
      ),
    ),
  );

  container.append(root);
  void refreshWebhooks();
}
