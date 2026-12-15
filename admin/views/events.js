import { listEvents } from "../api.js";
import {
  announce,
  appendTableRow,
  createButton,
  createLoadMoreButton,
  createTable,
  createViewHeader,
  el,
  emptyBlock,
  errorBlock,
  formatDateTime,
  loadingBlock,
  replaceChildren,
  valueOrDash,
} from "../ui.js";

const EVENT_CHILD_KEYS = ["message", "send", "delivery", "bounce", "complaint", "reject"];

function eventChildren(event) {
  const children = [];
  for (const key of EVENT_CHILD_KEYS) {
    const child = event?.[key];
    if (child && typeof child === "object" && !Array.isArray(child)) children.push(child);
  }
  return children;
}

function eventInbox(event) {
  for (const child of eventChildren(event)) {
    if (typeof child.inbox_id === "string" && child.inbox_id) return child.inbox_id;
  }
  return null;
}

function eventTimestamp(event) {
  for (const child of eventChildren(event)) {
    if (child.timestamp !== undefined && child.timestamp !== null && child.timestamp !== "") return String(child.timestamp);
  }
  return null;
}

function eventId(event, index) {
  return typeof event?.event_id === "string" && event.event_id ? event.event_id : `event-${index}`;
}

export function renderEventsView(container, ctx) {
  const state = {
    events: [],
    nextPageToken: null,
    expandedKey: null,
  };
  let requestVersion = 0;

  async function refreshEvents() {
    const version = ++requestVersion;
    replaceChildren(listBody, loadingBlock("Loading events…"));
    try {
      const payload = await listEvents({ limit: 50 });
      if (!ctx.isCurrent() || version !== requestVersion) return;
      state.events = Array.isArray(payload?.events) ? payload.events : [];
      state.nextPageToken = typeof payload?.next_page_token === "string" ? payload.next_page_token : null;
      state.expandedKey = null;
      renderEvents();
    } catch (error) {
      if (!ctx.isCurrent() || version !== requestVersion) return;
      replaceChildren(listBody, errorBlock(error, () => void refreshEvents()));
    }
  }

  async function loadMoreEvents() {
    const pageToken = state.nextPageToken;
    if (!pageToken) return;
    const version = requestVersion;
    const payload = await listEvents({ limit: 50, pageToken });
    if (!ctx.isCurrent() || version !== requestVersion) return;
    const existing = new Set(state.events.map((event, index) => eventId(event, index)));
    const incoming = Array.isArray(payload?.events) ? payload.events : [];
    for (const event of incoming) {
      const key = typeof event?.event_id === "string" ? event.event_id : null;
      if (key && existing.has(key)) continue;
      state.events.push(event);
      if (key) existing.add(key);
    }
    state.nextPageToken = typeof payload?.next_page_token === "string" ? payload.next_page_token : null;
    renderEvents();
  }

  function collapseExpanded() {
    const existing = listBody.querySelector(".event-detail-row");
    if (existing) existing.remove();
    for (const button of listBody.querySelectorAll("[data-event-toggle]")) {
      button.setAttribute("aria-expanded", "false");
    }
    state.expandedKey = null;
  }

  function toggleEvent(row, toggleButton, event, key) {
    if (state.expandedKey === key) {
      collapseExpanded();
      return;
    }
    collapseExpanded();
    const pre = el("pre", { className: "event-payload" });
    pre.textContent = JSON.stringify(event ?? null, null, 2);
    const detailCell = el("td", { attrs: { colspan: "4" } }, pre);
    const detailRow = el("tr", { className: "event-detail-row" }, detailCell);
    row.after(detailRow);
    toggleButton.setAttribute("aria-expanded", "true");
    state.expandedKey = key;
  }

  function renderEvents() {
    state.expandedKey = null;
    if (!state.events.length) {
      replaceChildren(listBody, emptyBlock("No events", "Events emitted by this organization will appear here."));
      return;
    }

    const { scroll, tbody } = createTable(["Event type", "Inbox", "Event ID", "Timestamp"]);
    state.events.forEach((event, index) => {
      const key = eventId(event, index);
      const inspectButton = createButton("Inspect", {
        className: "button button-quiet",
        small: true,
      });
      const typeCell = el("div", { className: "row-actions" }, el("span", { text: valueOrDash(event?.event_type) }), inspectButton);
      const row = appendTableRow(tbody, [
        typeCell,
        el("span", { className: "identifier", text: valueOrDash(eventInbox(event)) }),
        el("span", { className: "identifier", text: valueOrDash(event?.event_id) }),
        formatDateTime(eventTimestamp(event)),
      ], { data: { eventKey: key } });
      inspectButton.setAttribute("data-event-toggle", "true");
      inspectButton.setAttribute("aria-expanded", "false");
      inspectButton.addEventListener("click", () => toggleEvent(row, inspectButton, event, key));
    });

    const children = [scroll];
    if (state.nextPageToken) {
      children.push(el("div", { className: "table-footer" }, createLoadMoreButton(loadMoreEvents)));
    }
    replaceChildren(listBody, ...children);
  }

  const { header } = createViewHeader(
    "Events",
    "Inspect organization events without rendering untrusted message content.",
    async () => {
      await refreshEvents();
      announce("Events refreshed.");
    },
  );

  const listBody = el("div", { className: "panel-body" }, loadingBlock("Loading events…"));
  const root = el(
    "section",
    { className: "view" },
    header,
    el(
      "section",
      { className: "panel" },
      el("div", { className: "panel-header" }, el("h2", { text: "Organization events" })),
      listBody,
    ),
  );
  container.append(root);
  void refreshEvents();
}
