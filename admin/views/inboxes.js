import {
  createDraft,
  createInbox,
  deleteDraft,
  getAttachmentDownload,
  getDraft,
  getInbox,
  getMessage,
  getRawMessageDownload,
  getThread,
  listDrafts,
  listInboxes,
  listMessages,
  listThreads,
  searchMessages,
  sendDraft,
  updateDraft,
} from "../api.js";
import { createHtmlBodyViewer } from "../email-html.js";
import {
  announce,
  appendTableRow,
  badge,
  clearFieldErrors,
  createButton,
  createField,
  createLoadMoreButton,
  createTable,
  createViewHeader,
  definitionList,
  el,
  emptyBlock,
  errorBlock,
  errorMessage,
  formatBytes,
  formatDateTime,
  listText,
  loadingBlock,
  nextId,
  replaceChildren,
  runButtonTask,
  valueOrDash,
} from "../ui.js";

const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/;
const NO_BODY_NOTICE = "No text body is available for this message.";

function mergeById(existing, incoming, key) {
  const seen = new Set(existing.map((item) => item?.[key]).filter(Boolean));
  for (const item of incoming) {
    const value = item?.[key];
    if (value && seen.has(value)) continue;
    existing.push(item);
    if (value) seen.add(value);
  }
}

function identifier(value) {
  return el("span", { className: "identifier", text: valueOrDash(value) });
}

function inboxStatus(inbox) {
  return typeof inbox?.status === "string" && inbox.status ? inbox.status : "active";
}

function inboxHash(inboxId) {
  return `#/inboxes/${encodeURIComponent(inboxId)}`;
}

export function renderInboxesView(container, ctx, param) {
  if (typeof param === "string" && param) {
    renderInboxMailView(container, ctx, param);
  } else {
    renderInboxIndexView(container, ctx);
  }
}

/* ------------------------------------------------------------------ */
/* Inbox index: create form plus the list of inboxes.                  */
/* ------------------------------------------------------------------ */

function renderInboxIndexView(container, ctx) {
  const state = {
    inboxes: [],
    inboxesNextPageToken: null,
  };
  let inboxRequestVersion = 0;

  async function refreshInboxes() {
    const version = ++inboxRequestVersion;
    replaceChildren(listBody, loadingBlock("Loading inboxes…"));
    try {
      const payload = await listInboxes({ limit: 50 });
      if (!ctx.isCurrent() || version !== inboxRequestVersion) return false;
      state.inboxes = Array.isArray(payload?.inboxes) ? payload.inboxes : [];
      state.inboxesNextPageToken = typeof payload?.next_page_token === "string" ? payload.next_page_token : null;
      renderInboxList();
      return true;
    } catch (error) {
      if (!ctx.isCurrent() || version !== inboxRequestVersion) return false;
      replaceChildren(listBody, errorBlock(error, () => void refreshInboxes()));
      return false;
    }
  }

  async function loadMoreInboxes() {
    const pageToken = state.inboxesNextPageToken;
    if (!pageToken) return;
    const version = inboxRequestVersion;
    const payload = await listInboxes({ limit: 50, pageToken });
    if (!ctx.isCurrent() || version !== inboxRequestVersion) return;
    mergeById(state.inboxes, Array.isArray(payload?.inboxes) ? payload.inboxes : [], "inbox_id");
    state.inboxesNextPageToken = typeof payload?.next_page_token === "string" ? payload.next_page_token : null;
    renderInboxList();
  }

  function renderInboxList() {
    if (!state.inboxes.length) {
      replaceChildren(listBody, emptyBlock("No inboxes", "Create an inbox to start sending and receiving email."));
      return;
    }
    const { scroll, tbody } = createTable(["Address", "Display name", "Status", "Client ID", "Created"]);
    for (const inbox of state.inboxes) {
      const inboxId = typeof inbox?.inbox_id === "string" ? inbox.inbox_id : "";
      const openLink = el("a", {
        className: "link-button",
        text: typeof inbox?.email === "string" && inbox.email ? inbox.email : inboxId,
        attrs: { href: inboxHash(inboxId) },
      });
      appendTableRow(tbody, [
        openLink,
        valueOrDash(inbox?.display_name),
        badge(inboxStatus(inbox)),
        valueOrDash(inbox?.client_id),
        formatDateTime(inbox?.created_at),
      ]);
    }
    const children = [scroll];
    if (state.inboxesNextPageToken) {
      children.push(el("div", { className: "table-footer" }, createLoadMoreButton(() => loadMoreInboxes())));
    }
    replaceChildren(listBody, ...children);
  }

  function validateInboxForm() {
    clearFieldErrors(usernameField, displayNameField, clientIdField);
    const username = usernameField.input.value.trim().toLowerCase();
    const displayName = displayNameField.input.value.trim();
    const clientId = clientIdField.input.value.trim();
    if (!USERNAME_PATTERN.test(username)) {
      usernameField.setError("Use lowercase letters, numbers, dots, underscores, and hyphens, with at least two characters.");
      return null;
    }
    const input = { username };
    if (displayName) input.display_name = displayName;
    if (clientId) input.client_id = clientId;
    return input;
  }

  function inboxFormError(error) {
    if (["invalid_username", "invalid_email", "inbox_already_exists"].includes(error?.code)) {
      usernameField.setError(errorMessage(error));
    } else if (error?.code === "invalid_client_id") {
      clientIdField.setError(errorMessage(error));
    } else {
      usernameField.setError(errorMessage(error, "The inbox could not be created."));
    }
  }

  const usernameField = createField({
    label: "Username",
    type: "text",
    name: "username",
    required: true,
    autocomplete: "off",
    help: "Use lowercase letters, numbers, dots, underscores, and hyphens, with at least two characters.",
    placeholder: "agent-name",
  });
  const displayNameField = createField({
    label: "Display name",
    type: "text",
    name: "display_name",
    autocomplete: "off",
    placeholder: "Optional",
  });
  const clientIdField = createField({
    label: "Client ID",
    type: "text",
    name: "client_id",
    autocomplete: "off",
    placeholder: "Optional",
  });
  const createInboxButton = createButton("Create inbox", {
    className: "button button-primary",
    type: "submit",
  });
  const createForm = el(
    "form",
    { className: "form-grid form-grid-two", attrs: { novalidate: true } },
    usernameField.wrapper,
    displayNameField.wrapper,
    clientIdField.wrapper,
    el("div", { className: "form-actions field-wide" }, createInboxButton),
  );

  createForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const input = validateInboxForm();
    if (!input) return;
    void runButtonTask(createInboxButton, "Creating…", async () => {
      try {
        const created = await createInbox(input);
        if (!ctx.isCurrent()) return;
        createForm.reset();
        announce("Inbox created.");
        const inboxId = typeof created?.inbox_id === "string" ? created.inbox_id : null;
        if (inboxId) {
          window.location.hash = inboxHash(inboxId);
        } else {
          await refreshInboxes();
        }
      } catch (error) {
        if (!ctx.isCurrent()) return;
        inboxFormError(error);
      }
    });
  });

  const { header } = createViewHeader(
    "Inboxes",
    "Create inboxes and inspect their messages, threads, and drafts.",
    async () => {
      await refreshInboxes();
      announce("Inboxes refreshed.");
    },
  );

  const listBody = el("div", { className: "panel-body" }, loadingBlock("Loading inboxes…"));

  const root = el(
    "section",
    { className: "view" },
    header,
    el(
      "div",
      { className: "inbox-layout" },
      el(
        "div",
        { className: "panel-stack" },
        el(
          "section",
          { className: "panel" },
          el("div", { className: "panel-header" }, el("h2", { text: "Create inbox" })),
          el("div", { className: "panel-body" }, createForm),
        ),
      ),
      el(
        "section",
        { className: "panel" },
        el("div", { className: "panel-header" }, el("h2", { text: "Inboxes" })),
        listBody,
      ),
    ),
  );

  container.append(root);
  void refreshInboxes();
}

/* ------------------------------------------------------------------ */
/* Inbox mail view: tabbed list pane plus contextual detail pane.      */
/* ------------------------------------------------------------------ */

function renderInboxMailView(container, ctx, inboxId) {
  const state = {
    inbox: null,
    listTab: "messages",
    messages: [],
    messagesNextPageToken: null,
    messageSearch: null,
    messagesLoaded: false,
    threads: [],
    threadsNextPageToken: null,
    threadsLoaded: false,
    threadMessages: [],
    drafts: [],
    draftsNextPageToken: null,
    draftsLoaded: false,
    detail: { type: "none" },
    autoSelected: false,
  };
  let loadVersion = 0;
  // Per-type request counters: overlapping loads of the same list (an unfiltered
  // load still in flight when a search is submitted, or two rapid searches) must
  // resolve in recency order, not network order — otherwise the slower, older
  // response clobbers newer state and renders rows that contradict the search note.
  // The shared loadVersion only invalidates in-flight work across a manual refresh;
  // detail loaders need no counter because their detail-object identity guard
  // already discriminates stale resolutions.
  let messagesRequestVersion = 0;
  let threadsRequestVersion = 0;
  let draftsRequestVersion = 0;

  /* ---------------- list pane construction ---------------- */

  const listScroll = el("div", { className: "mail-list-scroll" }, loadingBlock("Loading…"));
  const detailScroll = el("div", { className: "mail-detail-scroll" }, emptyBlock("Nothing selected", "Select an item from the list to inspect it."));

  const searchInputId = nextId("message-search");
  const searchDirectionId = nextId("message-search-direction");
  const searchInput = el("input", {
    className: "text-input",
    id: searchInputId,
    attrs: { type: "search", name: "q", autocomplete: "off", placeholder: "Subject, body, or sender" },
  });
  const searchDirection = el(
    "select",
    { className: "text-input", id: searchDirectionId, attrs: { name: "direction" } },
    el("option", { attrs: { value: "" }, text: "All messages" }),
    el("option", { attrs: { value: "inbound" }, text: "Received only" }),
    el("option", { attrs: { value: "outbound" }, text: "Sent only" }),
  );
  const searchSubmit = createButton("Search", { className: "button button-secondary", type: "submit", small: true });
  const searchClear = createButton("Clear", { className: "button button-quiet", small: true });
  searchClear.addEventListener("click", () => {
    searchInput.value = "";
    searchDirection.value = "";
    if (state.messageSearch) {
      state.messageSearch = null;
      void loadMessages(false);
    }
  });
  const searchForm = el(
    "form",
    { className: "message-search-form", attrs: { novalidate: true } },
    el("label", { className: "visually-hidden", attrs: { for: searchInputId }, text: "Search messages" }),
    searchInput,
    el("label", { className: "visually-hidden", attrs: { for: searchDirectionId }, text: "Message direction" }),
    searchDirection,
    searchSubmit,
    searchClear,
  );
  searchForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const q = searchInput.value.trim();
    const direction = searchDirection.value;
    state.messageSearch = q || direction ? { ...(q ? { q } : {}), ...(direction ? { direction } : {}) } : null;
    void loadMessages(false);
  });
  const searchWrap = el("div", { className: "mail-search" }, searchForm);

  const tabButtons = {};
  function tabButton(tab, label) {
    const button = createButton(label, { className: "mail-tab", small: true });
    button.setAttribute("role", "tab");
    button.addEventListener("click", () => switchTab(tab));
    tabButtons[tab] = button;
    return button;
  }

  const newDraftButton = createButton("New draft", { className: "button button-quiet", small: true });
  newDraftButton.addEventListener("click", () => {
    state.detail = { type: "draft-form", mode: "create" };
    renderDetail();
    updateListSelection();
    detailScroll.querySelector("input")?.focus();
  });

  const tabsBar = el(
    "div",
    { className: "mail-tabs", attrs: { role: "tablist", "aria-label": "Mailbox sections" } },
    tabButton("messages", "Messages"),
    tabButton("threads", "Threads"),
    tabButton("drafts", "Drafts"),
    el("span", { className: "mail-tabs-spacer" }),
    newDraftButton,
  );

  const listPane = el(
    "section",
    { className: "mail-list-pane", attrs: { "aria-label": "Message list" } },
    tabsBar,
    searchWrap,
    listScroll,
  );
  const detailPane = el(
    "section",
    { className: "mail-detail-pane", attrs: { "aria-label": "Detail" } },
    detailScroll,
  );

  function switchTab(tab) {
    if (state.listTab === tab) return;
    state.listTab = tab;
    renderTabs();
    renderListPane();
    if (tab === "messages" && !state.messagesLoaded) void loadMessages(false);
    if (tab === "threads" && !state.threadsLoaded) void loadThreads(false);
    if (tab === "drafts" && !state.draftsLoaded) void loadDrafts(false);
  }

  function renderTabs() {
    for (const [tab, button] of Object.entries(tabButtons)) {
      const active = tab === state.listTab;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
    }
    searchWrap.hidden = state.listTab !== "messages";
    newDraftButton.hidden = state.listTab !== "drafts";
  }

  /* ---------------- row helpers ---------------- */

  function mailRow({ subject, meta, time, selected, data, onOpen }) {
    const row = el(
      "button",
      {
        className: `mail-row${selected ? " is-selected" : ""}`,
        attrs: { type: "button" },
      },
      el(
        "span",
        { className: "mail-row-top" },
        el("span", { className: "mail-row-subject", text: subject }),
        el("span", { className: "mail-row-time", text: time }),
      ),
      el("span", { className: "mail-row-meta", text: meta }),
    );
    for (const [key, value] of Object.entries(data)) row.dataset[key] = value;
    row.addEventListener("click", onOpen);
    return row;
  }

  const rowDateFormatter = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
  const rowTimeFormatter = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

  function shortTime(value) {
    if (typeof value !== "string" || !value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "—";
    const now = new Date();
    const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
    if (sameDay) return rowTimeFormatter.format(date);
    if (date.getFullYear() === now.getFullYear()) return rowDateFormatter.format(date);
    return formatDateTime(value);
  }

  function updateListSelection() {
    let key = null;
    let value = null;
    if (state.listTab === "messages" && state.detail.type === "message") {
      key = "messageId";
      value = state.detail.messageId;
    } else if (state.listTab === "threads" && (state.detail.type === "thread" || (state.detail.type === "message" && state.detail.fromThread))) {
      key = "threadId";
      value = state.detail.type === "thread" ? state.detail.threadId : state.detail.fromThread;
    } else if (state.listTab === "drafts" && (state.detail.type === "draft" || state.detail.type === "draft-form")) {
      key = "draftId";
      value = state.detail.type === "draft" ? state.detail.draftId : state.detail.draftId ?? null;
    }
    for (const row of listScroll.querySelectorAll(".mail-row")) {
      row.classList.toggle("is-selected", key !== null && row.dataset[key] === value);
    }
  }

  function renderListPane() {
    if (state.listTab === "messages") renderMessages();
    else if (state.listTab === "threads") renderThreads();
    else renderDrafts();
  }

  /* ---------------- messages ---------------- */

  async function loadMessages(append) {
    const version = ++messagesRequestVersion;
    const pageToken = append ? state.messagesNextPageToken : undefined;
    if (!append && state.listTab === "messages") replaceChildren(listScroll, loadingBlock("Loading messages…"));
    try {
      const payload = state.messageSearch
        ? await searchMessages(inboxId, { q: state.messageSearch.q, direction: state.messageSearch.direction, limit: 50, pageToken })
        : await listMessages(inboxId, { limit: 50, pageToken });
      if (!ctx.isCurrent() || version !== messagesRequestVersion) return false;
      const incoming = Array.isArray(payload?.messages) ? payload.messages : [];
      if (append) mergeById(state.messages, incoming, "message_id");
      else state.messages = incoming;
      state.messagesNextPageToken = typeof payload?.next_page_token === "string" ? payload.next_page_token : null;
      state.messagesLoaded = true;
      if (state.listTab === "messages") renderMessages();
      if (!append && !state.autoSelected && !state.messageSearch && state.detail.type === "none" && state.messages.length) {
        state.autoSelected = true;
        const firstId = typeof state.messages[0]?.message_id === "string" ? state.messages[0].message_id : null;
        if (firstId) void selectMessage(firstId);
      }
      return true;
    } catch (error) {
      if (!ctx.isCurrent() || version !== messagesRequestVersion) return false;
      if (append) throw error;
      if (state.listTab === "messages") replaceChildren(listScroll, errorBlock(error, () => void loadMessages(false)));
      return false;
    }
  }

  function messageRowModel(message) {
    const direction = message?.direction === "inbound" ? "inbound" : "outbound";
    const counterpart = direction === "inbound"
      ? `From ${valueOrDash(message?.from)}`
      : `To ${listText(message?.to)}`;
    const labels = Array.isArray(message?.labels) ? message.labels.filter((label) => label !== "sent" && label !== "received") : [];
    return {
      subject: typeof message?.subject === "string" && message.subject ? message.subject : "(no subject)",
      meta: labels.length ? `${counterpart} · ${labels.join(", ")}` : counterpart,
      time: shortTime(message?.timestamp),
    };
  }

  function renderMessages() {
    const children = [];
    if (state.messageSearch) {
      const parts = [];
      if (state.messageSearch.q) parts.push(`“${state.messageSearch.q}”`);
      if (state.messageSearch.direction === "inbound") parts.push("received messages");
      if (state.messageSearch.direction === "outbound") parts.push("sent messages");
      children.push(el("p", { className: "muted small mail-list-note", text: `Search results for ${parts.join(" in ")}.` }));
    }
    if (!state.messages.length) {
      children.push(
        state.messageSearch
          ? emptyBlock("No matching messages", "No messages match this search. Adjust the query or clear the search.")
          : emptyBlock("No messages", "Messages in this inbox will appear here."),
      );
    } else {
      for (const message of state.messages) {
        const messageId = typeof message?.message_id === "string" ? message.message_id : "";
        const model = messageRowModel(message);
        children.push(mailRow({
          ...model,
          selected: state.detail.type === "message" && state.detail.messageId === messageId,
          data: { messageId },
          onOpen: () => {
            if (messageId) void selectMessage(messageId);
          },
        }));
      }
      if (state.messagesNextPageToken) {
        children.push(el("div", { className: "mail-list-footer" }, createLoadMoreButton(() => loadMessages(true))));
      }
    }
    replaceChildren(listScroll, ...children);
  }

  async function selectMessage(messageId, { fromThread } = {}) {
    state.detail = { type: "message", messageId, ...(fromThread ? { fromThread } : {}) };
    updateListSelection();
    await loadMessageDetail(messageId);
  }

  async function loadMessageDetail(messageId) {
    const version = loadVersion;
    replaceChildren(detailScroll, loadingBlock("Loading message…"));
    try {
      const message = await getMessage(inboxId, messageId);
      if (!ctx.isCurrent() || version !== loadVersion) return false;
      if (state.detail.type !== "message" || state.detail.messageId !== messageId) return false;
      renderMessageDetail(message);
      return true;
    } catch (error) {
      if (!ctx.isCurrent() || version !== loadVersion) return false;
      if (state.detail.type === "message" && state.detail.messageId === messageId) {
        replaceChildren(detailScroll, errorBlock(error, () => void loadMessageDetail(messageId)));
      }
      return false;
    }
  }

  function messageBodyNode(message) {
    const html =
      typeof message?.html === "string" && message.html
        ? message.html
        : typeof message?.extracted_html === "string" && message.extracted_html
          ? message.extracted_html
          : null;
    if (html) {
      const viewer = createHtmlBodyViewer(html);
      if (viewer) return viewer;
    }
    if (typeof message?.extracted_text === "string" && message.extracted_text.length > 0) {
      const body = el("pre", { className: "message-body" });
      body.textContent = message.extracted_text;
      return body;
    }
    if (typeof message?.text === "string") {
      const body = el("pre", { className: "message-body" });
      body.textContent = message.text;
      return body;
    }
    return el("p", { className: "html-only-notice", text: NO_BODY_NOTICE });
  }

  function renderMessageDetail(message) {
    const messageId = typeof message?.message_id === "string" ? message.message_id : state.detail.messageId;
    const fromThread = state.detail.type === "message" ? state.detail.fromThread : null;
    const downloadError = el("p", { className: "download-error", attrs: { role: "alert", hidden: true } });

    function showDownloadError(error) {
      downloadError.textContent = errorMessage(error, "The download could not be prepared.");
      downloadError.hidden = false;
      announce(errorMessage(error, "The download could not be prepared."));
    }

    function triggerDownload(payload) {
      if (!payload || typeof payload.download_url !== "string" || !payload.download_url) {
        throw new Error("The download response did not include a download URL.");
      }
      // A hidden-anchor click keeps the operator in the panel even when the download fails
      // (expired signature, missing object); full-page navigation would eject them into the error.
      const anchor = document.createElement("a");
      anchor.href = payload.download_url;
      anchor.rel = "noopener";
      anchor.download = "";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
    }

    const rawButton = createButton("Download raw", { className: "button button-secondary", small: true });
    rawButton.addEventListener("click", () => {
      downloadError.hidden = true;
      void runButtonTask(rawButton, "Preparing…", async () => {
        try {
          const payload = await getRawMessageDownload(inboxId, messageId);
          if (!ctx.isCurrent()) return;
          triggerDownload(payload);
        } catch (error) {
          showDownloadError(error);
        }
      });
    });

    const replyButton = createButton("Draft reply", { className: "button button-secondary", small: true });
    replyButton.addEventListener("click", () => {
      void runButtonTask(replyButton, "Creating…", () => createReplyDraft(message));
    });

    const actions = [];
    if (fromThread) {
      const backButton = createButton("← Thread", { className: "button button-quiet", small: true });
      backButton.addEventListener("click", () => {
        state.detail = { type: "thread", threadId: fromThread };
        updateListSelection();
        void loadThreadDetail(fromThread);
      });
      actions.push(backButton);
    }
    actions.push(replyButton, rawButton);

    const subject = typeof message?.subject === "string" && message.subject ? message.subject : "(no subject)";
    const metadata = definitionList([
      ["Subject", subject],
      ["From", message?.from],
      ["To", listText(message?.to)],
      ["Cc", listText(message?.cc)],
      ["Bcc", listText(message?.bcc)],
      ["Timestamp", formatDateTime(message?.timestamp)],
      ["Labels", listText(message?.labels)],
      ["Size", formatBytes(message?.size)],
      ["Message ID", identifier(messageId)],
      ["Thread ID", identifier(message?.thread_id)],
      ["In reply to", identifier(message?.in_reply_to)],
      ["References", identifier(Array.isArray(message?.references) ? message.references.join(" ") : null)],
    ]);

    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
    let attachmentsNode;
    if (!attachments.length) {
      attachmentsNode = el("p", { className: "muted small", text: "No attachments." });
    } else {
      const { scroll, tbody } = createTable(["Filename", "Content type", "Disposition", "Size", "Actions"]);
      for (const attachment of attachments) {
        const attachmentId = typeof attachment?.attachment_id === "string" ? attachment.attachment_id : "";
        const downloadButton = createButton("Download", { className: "button button-secondary", small: true });
        downloadButton.disabled = !attachmentId;
        downloadButton.addEventListener("click", () => {
          downloadError.hidden = true;
          void runButtonTask(downloadButton, "Preparing…", async () => {
            try {
              const payload = await getAttachmentDownload(inboxId, messageId, attachmentId);
              if (!ctx.isCurrent()) return;
              triggerDownload(payload);
            } catch (error) {
              showDownloadError(error);
            }
          });
        });
        appendTableRow(tbody, [
          valueOrDash(attachment?.filename),
          valueOrDash(attachment?.content_type),
          valueOrDash(attachment?.content_disposition),
          formatBytes(attachment?.size),
          el("div", { className: "actions-cell" }, downloadButton),
        ], { data: { attachmentId } });
      }
      attachmentsNode = scroll;
    }

    replaceChildren(
      detailScroll,
      el(
        "article",
        { className: "message-detail" },
        el(
          "div",
          { className: "message-detail-header" },
          el("h4", { text: subject }),
          el("div", { className: "actions-cell" }, ...actions),
        ),
        metadata,
        el("section", {}, el("h4", { text: "Body" }), messageBodyNode(message)),
        el("section", {}, el("h4", { text: "Attachments" }), attachmentsNode),
        downloadError,
      ),
    );
    detailScroll.scrollTop = 0;
  }

  /* ---------------- threads ---------------- */

  async function loadThreads(append) {
    const version = ++threadsRequestVersion;
    const pageToken = append ? state.threadsNextPageToken : undefined;
    if (!append && state.listTab === "threads") replaceChildren(listScroll, loadingBlock("Loading threads…"));
    try {
      const payload = await listThreads(inboxId, { limit: 50, pageToken });
      if (!ctx.isCurrent() || version !== threadsRequestVersion) return false;
      const incoming = Array.isArray(payload?.threads) ? payload.threads : [];
      if (append) mergeById(state.threads, incoming, "thread_id");
      else state.threads = incoming;
      state.threadsNextPageToken = typeof payload?.next_page_token === "string" ? payload.next_page_token : null;
      state.threadsLoaded = true;
      if (state.listTab === "threads") renderThreads();
      return true;
    } catch (error) {
      if (!ctx.isCurrent() || version !== threadsRequestVersion) return false;
      if (append) throw error;
      if (state.listTab === "threads") replaceChildren(listScroll, errorBlock(error, () => void loadThreads(false)));
      return false;
    }
  }

  function renderThreads() {
    const children = [];
    if (!state.threads.length) {
      children.push(emptyBlock("No threads", "Threads in this inbox will appear here."));
    } else {
      for (const thread of state.threads) {
        const threadId = typeof thread?.thread_id === "string" ? thread.thread_id : "";
        const count = typeof thread?.message_count === "number" ? `${thread.message_count} message${thread.message_count === 1 ? "" : "s"}` : null;
        const senders = listText(thread?.senders);
        children.push(mailRow({
          subject: typeof thread?.subject === "string" && thread.subject ? thread.subject : "(no subject)",
          meta: [count, senders].filter((part) => part && part !== "—").join(" · ") || "—",
          time: shortTime(thread?.timestamp),
          selected: state.detail.type === "thread" && state.detail.threadId === threadId,
          data: { threadId },
          onOpen: () => {
            if (threadId) void selectThread(threadId);
          },
        }));
      }
      if (state.threadsNextPageToken) {
        children.push(el("div", { className: "mail-list-footer" }, createLoadMoreButton(() => loadThreads(true))));
      }
    }
    replaceChildren(listScroll, ...children);
  }

  async function selectThread(threadId) {
    state.detail = { type: "thread", threadId };
    updateListSelection();
    await loadThreadDetail(threadId);
  }

  async function loadThreadDetail(threadId) {
    const version = loadVersion;
    replaceChildren(detailScroll, loadingBlock("Loading thread…"));
    try {
      const payload = await getThread(inboxId, threadId, { limit: 100 });
      if (!ctx.isCurrent() || version !== loadVersion) return false;
      if (state.detail.type !== "thread" || state.detail.threadId !== threadId) return false;
      state.threadMessages = Array.isArray(payload?.messages) ? payload.messages : [];
      renderThreadDetail(threadId, payload);
      return true;
    } catch (error) {
      if (!ctx.isCurrent() || version !== loadVersion) return false;
      if (state.detail.type === "thread" && state.detail.threadId === threadId) {
        replaceChildren(detailScroll, errorBlock(error, () => void loadThreadDetail(threadId)));
      }
      return false;
    }
  }

  function renderThreadDetail(threadId, payload) {
    const subject = typeof payload?.subject === "string" && payload.subject ? payload.subject
      : typeof state.threadMessages[0]?.subject === "string" && state.threadMessages[0].subject ? state.threadMessages[0].subject
        : "(no subject)";
    const children = [
      el(
        "div",
        { className: "message-detail-header" },
        el("h4", { text: subject }),
        el("span", { className: "muted small", text: `${state.threadMessages.length} message${state.threadMessages.length === 1 ? "" : "s"}` }),
      ),
    ];
    if (!state.threadMessages.length) {
      children.push(emptyBlock("No messages", "This thread does not contain messages."));
    } else {
      const list = el("div", { className: "mail-thread-list" });
      for (const message of state.threadMessages) {
        const messageId = typeof message?.message_id === "string" ? message.message_id : "";
        const model = messageRowModel(message);
        list.append(mailRow({
          ...model,
          selected: false,
          data: { messageId },
          onOpen: () => {
            if (messageId) void selectMessage(messageId, { fromThread: threadId });
          },
        }));
      }
      children.push(list);
    }
    replaceChildren(detailScroll, el("article", { className: "message-detail" }, ...children));
    detailScroll.scrollTop = 0;
  }

  /* ---------------- drafts ---------------- */

  async function loadDrafts(append) {
    const version = ++draftsRequestVersion;
    const pageToken = append ? state.draftsNextPageToken : undefined;
    if (!append && state.listTab === "drafts") replaceChildren(listScroll, loadingBlock("Loading drafts…"));
    try {
      const payload = await listDrafts(inboxId, { limit: 50, pageToken });
      if (!ctx.isCurrent() || version !== draftsRequestVersion) return false;
      const incoming = Array.isArray(payload?.drafts) ? payload.drafts : [];
      if (append) mergeById(state.drafts, incoming, "draft_id");
      else state.drafts = incoming;
      state.draftsNextPageToken = typeof payload?.next_page_token === "string" ? payload.next_page_token : null;
      state.draftsLoaded = true;
      if (state.listTab === "drafts") renderDrafts();
      return true;
    } catch (error) {
      if (!ctx.isCurrent() || version !== draftsRequestVersion) return false;
      if (append) throw error;
      if (state.listTab === "drafts") replaceChildren(listScroll, errorBlock(error, () => void loadDrafts(false)));
      return false;
    }
  }

  function renderDrafts() {
    const children = [];
    if (!state.drafts.length) {
      children.push(emptyBlock("No drafts", "Drafts awaiting review in this inbox will appear here."));
    } else {
      for (const draft of state.drafts) {
        const draftId = typeof draft?.draft_id === "string" ? draft.draft_id : "";
        children.push(mailRow({
          subject: typeof draft?.subject === "string" && draft.subject ? draft.subject : "(no subject)",
          meta: `To ${listText(draft?.to)}`,
          time: shortTime(draft?.updated_at),
          selected: (state.detail.type === "draft" || state.detail.type === "draft-form") && state.detail.draftId === draftId,
          data: { draftId },
          onOpen: () => {
            if (draftId) void selectDraft(draftId);
          },
        }));
      }
      if (state.draftsNextPageToken) {
        children.push(el("div", { className: "mail-list-footer" }, createLoadMoreButton(() => loadDrafts(true))));
      }
    }
    replaceChildren(listScroll, ...children);
  }

  async function selectDraft(draftId) {
    state.detail = { type: "draft", draftId };
    updateListSelection();
    await loadDraftDetail(draftId);
  }

  async function loadDraftDetail(draftId) {
    const version = loadVersion;
    replaceChildren(detailScroll, loadingBlock("Loading draft…"));
    try {
      const draft = await getDraft(inboxId, draftId);
      if (!ctx.isCurrent() || version !== loadVersion) return false;
      if (state.detail.type !== "draft" || state.detail.draftId !== draftId) return false;
      renderDraftDetail(draft);
      return true;
    } catch (error) {
      if (!ctx.isCurrent() || version !== loadVersion) return false;
      if (state.detail.type === "draft" && state.detail.draftId === draftId) {
        replaceChildren(detailScroll, errorBlock(error, () => void loadDraftDetail(draftId)));
      }
      return false;
    }
  }

  function parseRecipientsInput(value) {
    return value.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  }

  function draftBodyNode(draft) {
    if (typeof draft?.html === "string" && draft.html) {
      const viewer = createHtmlBodyViewer(draft.html);
      if (viewer) return viewer;
    }
    if (typeof draft?.text === "string" && draft.text) {
      const body = el("pre", { className: "message-body" });
      body.textContent = draft.text;
      return body;
    }
    return el("p", { className: "html-only-notice", text: "This draft has no body content yet." });
  }

  function renderDraftDetail(draft) {
    if (state.detail.type === "draft-form") {
      replaceChildren(detailScroll, buildDraftForm(state.detail.mode, draft));
      detailScroll.scrollTop = 0;
      return;
    }
    const draftId = typeof draft?.draft_id === "string" ? draft.draft_id : "";
    const subject = typeof draft?.subject === "string" && draft.subject ? draft.subject : "(no subject)";

    const editButton = createButton("Edit", { className: "button button-secondary", small: true });
    editButton.addEventListener("click", () => {
      state.detail = { type: "draft-form", mode: "edit", draftId };
      renderDraftDetail(draft);
    });

    const sendButton = createButton("Send", { className: "button button-primary", small: true });
    const recipients = Array.isArray(draft?.to) ? draft.to : [];
    if (!recipients.length && !(Array.isArray(draft?.cc) && draft.cc.length) && !(Array.isArray(draft?.bcc) && draft.bcc.length)) {
      sendButton.disabled = true;
      sendButton.title = "Add at least one recipient before sending.";
    }
    sendButton.addEventListener("click", () => {
      const target = recipients.length ? recipients.join(", ") : "the draft recipients";
      if (!window.confirm(`Send this draft to ${target}?`)) return;
      void runButtonTask(sendButton, "Sending…", async () => {
        try {
          await sendDraft(inboxId, draftId);
          if (!ctx.isCurrent()) return;
          announce("Draft sent.");
          state.detail = { type: "none" };
          state.messagesLoaded = false;
          state.threadsLoaded = false;
          replaceChildren(detailScroll, emptyBlock("Draft sent", "The draft was sent and removed from the drafts list."));
          void loadDrafts(false);
          void loadMessages(false);
          void loadThreads(false);
        } catch (error) {
          if (!ctx.isCurrent()) return;
          announce(errorMessage(error, "The draft could not be sent."));
          await loadDraftDetail(draftId);
        }
      });
    });

    const discardButton = createButton("Discard", { className: "button button-quiet", small: true });
    discardButton.addEventListener("click", () => {
      if (!window.confirm("Discard this draft? This cannot be undone.")) return;
      void runButtonTask(discardButton, "Discarding…", async () => {
        try {
          await deleteDraft(inboxId, draftId);
          if (!ctx.isCurrent()) return;
          announce("Draft discarded.");
          state.detail = { type: "none" };
          replaceChildren(detailScroll, emptyBlock("Nothing selected", "Select an item from the list to inspect it."));
          void loadDrafts(false);
        } catch (error) {
          if (!ctx.isCurrent()) return;
          announce(errorMessage(error, "The draft could not be discarded."));
        }
      });
    });

    const metadata = definitionList([
      ["To", listText(draft?.to)],
      ["Cc", listText(draft?.cc)],
      ["Bcc", listText(draft?.bcc)],
      ["Subject", subject],
      ["Labels", listText(draft?.labels)],
      ["In reply to", identifier(draft?.in_reply_to)],
      ["Created", formatDateTime(draft?.created_at)],
      ["Updated", formatDateTime(draft?.updated_at)],
    ]);

    replaceChildren(
      detailScroll,
      el(
        "article",
        { className: "message-detail" },
        el(
          "div",
          { className: "message-detail-header" },
          el("h4", { text: subject }),
          el("div", { className: "actions-cell" }, editButton, sendButton, discardButton),
        ),
        metadata,
        el("section", {}, el("h4", { text: "Body" }), draftBodyNode(draft)),
      ),
    );
    detailScroll.scrollTop = 0;
  }

  function buildDraftForm(mode, draft) {
    const isEdit = mode === "edit";
    const hasHtml = typeof draft?.html === "string" && draft.html.length > 0;
    const toField = createField({
      label: "To",
      type: "text",
      name: "draft_to",
      autocomplete: "off",
      placeholder: "recipient@example.com, another@example.com",
      value: Array.isArray(draft?.to) ? draft.to.join(", ") : "",
    });
    const ccField = createField({
      label: "Cc",
      type: "text",
      name: "draft_cc",
      autocomplete: "off",
      value: Array.isArray(draft?.cc) ? draft.cc.join(", ") : "",
    });
    const bccField = createField({
      label: "Bcc",
      type: "text",
      name: "draft_bcc",
      autocomplete: "off",
      value: Array.isArray(draft?.bcc) ? draft.bcc.join(", ") : "",
    });
    const subjectField = createField({
      label: "Subject",
      type: "text",
      name: "draft_subject",
      autocomplete: "off",
      value: typeof draft?.subject === "string" ? draft.subject : "",
    });

    const bodyId = nextId("draft-body");
    const bodyHelpId = nextId("draft-body-help");
    const bodyInput = el("textarea", {
      className: "text-input draft-body-input",
      id: bodyId,
      attrs: { name: "draft_body", rows: "8", autocomplete: "off" },
    });
    bodyInput.value = typeof draft?.text === "string" ? draft.text : "";
    const bodyError = el("p", { className: "field-error", attrs: { hidden: true } });
    const bodyField = el(
      "div",
      { className: "field field-wide" },
      el("label", { className: "field-label", attrs: { for: bodyId }, text: "Body" }),
      bodyInput,
      ...(hasHtml
        ? [el("p", { className: "field-help", id: bodyHelpId, text: "This draft also contains HTML. Editing here changes only the plain-text body; the HTML version is sent unchanged." })]
        : []),
      bodyError,
    );
    if (hasHtml) bodyInput.setAttribute("aria-describedby", bodyHelpId);

    const formError = el("p", { className: "form-error", attrs: { role: "alert", hidden: true } });
    const submitButton = createButton(isEdit ? "Save changes" : "Create draft", { className: "button button-primary", type: "submit" });
    const cancelButton = createButton("Cancel", { className: "button button-quiet" });
    cancelButton.addEventListener("click", () => {
      if (isEdit && draft) {
        state.detail = { type: "draft", draftId: typeof draft?.draft_id === "string" ? draft.draft_id : state.detail.draftId };
        renderDraftDetail(draft);
      } else {
        state.detail = { type: "none" };
        replaceChildren(detailScroll, emptyBlock("Nothing selected", "Select an item from the list to inspect it."));
      }
      updateListSelection();
    });

    const form = el(
      "form",
      { className: "form-grid form-grid-two", attrs: { novalidate: true } },
      el("h4", { className: "field-wide", text: isEdit ? "Edit draft" : "New draft" }),
      toField.wrapper,
      subjectField.wrapper,
      ccField.wrapper,
      bccField.wrapper,
      bodyField,
      formError,
      el("div", { className: "form-actions field-wide" }, submitButton, cancelButton),
    );

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      formError.hidden = true;
      const payload = {
        to: parseRecipientsInput(toField.input.value),
        cc: parseRecipientsInput(ccField.input.value),
        bcc: parseRecipientsInput(bccField.input.value),
        subject: subjectField.input.value.trim(),
        text: bodyInput.value,
      };
      void runButtonTask(submitButton, isEdit ? "Saving…" : "Creating…", async () => {
        try {
          if (isEdit) {
            const draftId = typeof draft?.draft_id === "string" ? draft.draft_id : state.detail.draftId;
            const updated = await updateDraft(inboxId, draftId, payload);
            if (!ctx.isCurrent()) return;
            announce("Draft updated.");
            state.detail = { type: "draft", draftId };
            renderDraftDetail(updated);
            updateListSelection();
            void loadDrafts(false);
          } else {
            const created = await createDraft(inboxId, payload);
            if (!ctx.isCurrent()) return;
            announce("Draft created.");
            await loadDrafts(false);
            const draftId = typeof created?.draft_id === "string" ? created.draft_id : null;
            if (draftId) void selectDraft(draftId);
          }
        } catch (error) {
          if (!ctx.isCurrent()) return;
          formError.textContent = errorMessage(error, isEdit ? "The draft could not be updated." : "The draft could not be created.");
          formError.hidden = false;
        }
      });
    });

    return form;
  }

  async function createReplyDraft(message) {
    const messageId = typeof message?.message_id === "string" ? message.message_id : "";
    if (!messageId) return;
    try {
      const created = await createDraft(inboxId, { in_reply_to: messageId });
      if (!ctx.isCurrent()) return;
      announce("Reply draft created.");
      await loadDrafts(false);
      const draftId = typeof created?.draft_id === "string" ? created.draft_id : null;
      if (draftId) {
        switchTab("drafts");
        state.detail = { type: "draft-form", mode: "edit", draftId };
        updateListSelection();
        try {
          const draft = await getDraft(inboxId, draftId);
          if (!ctx.isCurrent()) return;
          if (state.detail.type === "draft-form" && state.detail.draftId === draftId) renderDraftDetail(draft);
        } catch {
          renderDraftDetail(created);
        }
      }
    } catch (error) {
      if (!ctx.isCurrent()) return;
      announce(errorMessage(error, "The reply draft could not be created."));
    }
  }

  function renderDetail() {
    if (state.detail.type === "none") {
      replaceChildren(detailScroll, emptyBlock("Nothing selected", "Select an item from the list to inspect it."));
    } else if (state.detail.type === "draft-form") {
      replaceChildren(detailScroll, buildDraftForm(state.detail.mode, null));
    } else if (state.detail.type === "message") {
      void loadMessageDetail(state.detail.messageId);
    } else if (state.detail.type === "thread") {
      void loadThreadDetail(state.detail.threadId);
    } else if (state.detail.type === "draft") {
      void loadDraftDetail(state.detail.draftId);
    }
  }

  /* ---------------- view shell ---------------- */

  async function refreshView() {
    loadVersion += 1;
    const tasks = [loadInboxMeta()];
    if (state.listTab === "messages") tasks.push(loadMessages(false));
    else if (state.listTab === "threads") tasks.push(loadThreads(false));
    else tasks.push(loadDrafts(false));
    if (state.detail.type === "message") tasks.push(loadMessageDetail(state.detail.messageId));
    else if (state.detail.type === "thread") tasks.push(loadThreadDetail(state.detail.threadId));
    else if (state.detail.type === "draft") tasks.push(loadDraftDetail(state.detail.draftId));
    await Promise.all(tasks);
  }

  const subtitleLine = el("p", { className: "view-description", text: "Loading inbox…" });

  async function loadInboxMeta() {
    try {
      const inbox = await getInbox(inboxId);
      if (!ctx.isCurrent()) return false;
      state.inbox = inbox;
      heading.textContent = typeof inbox?.email === "string" && inbox.email ? inbox.email : inboxId;
      const parts = [
        `status ${inboxStatus(inbox)}`,
        ...(typeof inbox?.display_name === "string" && inbox.display_name ? [`display name ${inbox.display_name}`] : []),
        ...(typeof inbox?.client_id === "string" && inbox.client_id ? [`client ${inbox.client_id}`] : []),
        `created ${formatDateTime(inbox?.created_at)}`,
      ];
      subtitleLine.textContent = parts.join(" · ");
      return true;
    } catch (error) {
      if (!ctx.isCurrent()) return false;
      if (error?.status === 404 || error?.code === "inbox_not_found") {
        replaceChildren(
          mailLayout,
          errorBlock(error, null),
        );
      } else {
        subtitleLine.textContent = errorMessage(error, "The inbox metadata could not be loaded.");
      }
      return false;
    }
  }

  const backLink = el("a", { className: "back-link", text: "← All inboxes", attrs: { href: "#/inboxes" } });
  const heading = el("h1", { text: inboxId, attrs: { tabindex: "-1" } });
  const refreshButton = createButton("Refresh", { className: "button button-secondary", small: true });
  refreshButton.addEventListener("click", () => {
    void runButtonTask(refreshButton, "Refreshing…", async () => {
      await refreshView();
      if (ctx.isCurrent()) announce("Inbox refreshed.");
    });
  });

  const mailLayout = el(
    "div",
    { className: "mail-layout" },
    listPane,
    detailPane,
  );

  const root = el(
    "section",
    { className: "view mail-view" },
    el(
      "div",
      { className: "view-header" },
      el(
        "div",
        {},
        backLink,
        heading,
        subtitleLine,
      ),
      el("div", { className: "header-actions" }, refreshButton),
    ),
    mailLayout,
  );

  container.append(root);
  renderTabs();
  void loadInboxMeta();
  void loadMessages(false);
}
