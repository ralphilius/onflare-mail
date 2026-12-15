let uniqueId = 0;

export function nextId(prefix) {
  uniqueId += 1;
  return `${prefix}-${uniqueId}`;
}

export function el(tagName, options = {}, ...children) {
  const node = document.createElement(tagName);
  if (options.className) node.className = options.className;
  if (options.id) node.id = options.id;
  if (options.text !== undefined) node.textContent = String(options.text);
  if (options.attrs) {
    for (const [name, value] of Object.entries(options.attrs)) {
      if (value === undefined || value === null || value === false) continue;
      node.setAttribute(name, value === true ? "" : String(value));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function replaceChildren(node, ...children) {
  node.replaceChildren(...children.filter((child) => child !== undefined && child !== null));
}

export function valueOrDash(value) {
  if (value === undefined || value === null || value === "") return "—";
  return String(value);
}

export function listText(value) {
  return Array.isArray(value) && value.length ? value.join(", ") : "—";
}

const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function formatDateTime(value) {
  if (typeof value !== "string" || !value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return dateTimeFormatter.format(date);
}

export function formatBytes(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value < 1024) return `${value} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let size = value;
  let unitIndex = -1;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[unitIndex]}`;
}

export function announce(message) {
  const region = document.getElementById("status");
  if (!region) return;
  region.textContent = "";
  window.setTimeout(() => {
    region.textContent = message;
  }, 20);
}

export function errorMessage(error, fallback = "The request failed.") {
  if (error && typeof error === "object") {
    const message = typeof error.message === "string" && error.message ? error.message : fallback;
    const fix = typeof error.fix === "string" && error.fix ? ` ${error.fix}` : "";
    return `${message}${fix}`;
  }
  if (typeof error === "string" && error) return error;
  return fallback;
}

export function createButton(label, { className = "button button-secondary", type = "button", onClick, small = false } = {}) {
  const button = el("button", {
    className: small ? `${className} button-small` : className,
    text: label,
    attrs: { type },
  });
  if (onClick) button.addEventListener("click", onClick);
  return button;
}

export function setButtonBusy(button, busy, busyLabel = "Working…") {
  if (busy) {
    if (!button.dataset.originalLabel) button.dataset.originalLabel = button.textContent ?? "";
    button.dataset.busyLabel = busyLabel;
    button.textContent = busyLabel;
    button.disabled = true;
    return;
  }
  if (
    button.dataset.originalLabel &&
    button.dataset.busyLabel &&
    button.textContent === button.dataset.busyLabel
  ) {
    button.textContent = button.dataset.originalLabel;
  }
  delete button.dataset.originalLabel;
  delete button.dataset.busyLabel;
  button.disabled = false;
}

export async function runButtonTask(button, busyLabel, task) {
  setButtonBusy(button, true, busyLabel);
  try {
    return await task();
  } finally {
    if (button.isConnected) setButtonBusy(button, false);
  }
}

export function createViewHeader(title, description, onRefresh) {
  const h1 = el("h1", { text: title, attrs: { tabindex: "-1" } });
  const titleGroup = el("div", {}, h1);
  if (description) titleGroup.append(el("p", { className: "view-description", text: description }));

  const refreshButton = createButton("Refresh", { className: "button button-secondary" });
  refreshButton.addEventListener("click", () => {
    void runButtonTask(refreshButton, "Refreshing…", onRefresh).catch((error) => {
      announce(errorMessage(error));
    });
  });

  const header = el(
    "div",
    { className: "view-header" },
    titleGroup,
    el("div", { className: "header-actions" }, refreshButton),
  );
  return { header, h1, refreshButton };
}

export function focusViewHeading(container) {
  const heading = container.querySelector("h1");
  if (!(heading instanceof HTMLElement)) return;
  if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
  heading.focus();
}

export function loadingBlock(text = "Loading…") {
  return el(
    "div",
    { className: "panel-state", attrs: { role: "status" } },
    el(
      "span",
      { className: "loading-line" },
      el("span", { className: "loading-dot", attrs: { "aria-hidden": "true" } }),
      el("span", { text }),
    ),
  );
}

export function emptyBlock(title, message) {
  return el(
    "div",
    { className: "panel-state" },
    el("strong", { text: title }),
    el("span", { text: message }),
  );
}

export function errorBlock(error, retry) {
  const wrapper = el(
    "div",
    { className: "panel-state panel-state-error", attrs: { role: "alert" } },
    el("strong", { text: "Unable to load data" }),
    el("span", { text: errorMessage(error) }),
  );
  if (retry) {
    wrapper.append(
      el("div", { className: "table-footer" }, createButton("Try again", {
        className: "button button-secondary",
        small: true,
        onClick: retry,
      })),
    );
  }
  return wrapper;
}

export function createField({
  label,
  type = "text",
  name,
  autocomplete,
  required = false,
  help,
  maxLength,
  value = "",
  placeholder,
  inputMode,
  wide = false,
}) {
  const inputId = nextId("field");
  const helpId = help ? nextId("help") : null;
  const errorId = nextId("error");
  const input = document.createElement("input");
  input.className = "text-input";
  input.type = type;
  input.id = inputId;
  input.name = name ?? inputId;
  input.value = value;
  if (autocomplete) input.setAttribute("autocomplete", autocomplete);
  if (required) input.required = true;
  if (typeof maxLength === "number") input.maxLength = maxLength;
  if (placeholder) input.placeholder = placeholder;
  if (inputMode) input.inputMode = inputMode;
  if (helpId) input.setAttribute("aria-describedby", helpId);

  const labelElement = el("label", { className: "field-label", attrs: { for: inputId } }, label);
  if (required) {
    labelElement.append(el("span", { className: "required-marker", text: " *", attrs: { "aria-hidden": "true" } }));
  }

  const children = [labelElement, input];
  if (help) children.push(el("p", { className: "field-help", id: helpId, text: help }));
  const error = el("p", { className: "field-error", id: errorId, attrs: { hidden: true } });
  children.push(error);

  const wrapper = el("div", { className: wide ? "field field-wide" : "field" }, ...children);
  const describedBy = helpId ? [helpId] : [];
  return {
    wrapper,
    input,
    error,
    setError(message) {
      if (message) {
        error.textContent = message;
        error.hidden = false;
        input.setAttribute("aria-invalid", "true");
        input.setAttribute("aria-describedby", [...describedBy, errorId].join(" "));
      } else {
        error.textContent = "";
        error.hidden = true;
        input.removeAttribute("aria-invalid");
        if (describedBy.length) input.setAttribute("aria-describedby", describedBy.join(" "));
        else input.removeAttribute("aria-describedby");
      }
    },
  };
}

export function createCheckboxField({ label, help, checked = true, name }) {
  const inputId = nextId("checkbox");
  const helpId = help ? nextId("help") : null;
  const input = document.createElement("input");
  input.type = "checkbox";
  input.id = inputId;
  input.name = name ?? inputId;
  input.checked = checked;
  if (helpId) input.setAttribute("aria-describedby", helpId);

  const copy = el("div", { className: "checkbox-copy" }, el("label", { className: "field-label", attrs: { for: inputId }, text: label }));
  if (help) copy.append(el("p", { className: "field-help", id: helpId, text: help }));
  return {
    wrapper: el("div", { className: "checkbox-field" }, input, copy),
    input,
  };
}

export function clearFieldErrors(...fields) {
  for (const field of fields) field?.setError?.("");
}

export async function copyText(value) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to the readonly textarea fallback.
    }
  }

  const textarea = el("textarea", { className: "clipboard-textarea", attrs: { readonly: true } });
  textarea.value = value;
  document.body.append(textarea);
  textarea.focus();
  textarea.select();
  textarea.setSelectionRange(0, textarea.value.length);
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  textarea.remove();
  return copied;
}

export function createCopyButton(value, label = "Copy") {
  const button = createButton(label, { className: "button button-secondary", small: true });
  button.addEventListener("click", () => {
    void (async () => {
      button.disabled = true;
      button.textContent = "Copying…";
      let copied = false;
      try {
        copied = await copyText(value);
      } catch {
        copied = false;
      }
      if (!button.isConnected) return;
      button.disabled = false;
      if (copied) {
        announce("Copied to clipboard.");
        button.textContent = "Copied";
      } else {
        announce("Copy failed. Select and copy the text manually.");
        button.textContent = "Copy failed";
      }
      window.setTimeout(() => {
        if (button.isConnected && !button.disabled) button.textContent = label;
      }, 1800);
    })();
  });
  return button;
}

export function createSecretPanel({ title, secret, description, headingLevel = 2 }) {
  const heading = el(`h${headingLevel}`, { text: title });
  const panel = el(
    "section",
    { className: "secret-panel", attrs: { tabindex: "-1", role: "note" } },
    heading,
    el("p", { text: description }),
    el(
      "div",
      { className: "secret-value-row" },
      el("code", { className: "secret-value", text: secret }),
      createCopyButton(secret, "Copy"),
    ),
  );
  return panel;
}

export function createTable(headers) {
  const headRow = el("tr");
  for (const header of headers) {
    headRow.append(el("th", { text: header, attrs: { scope: "col" } }));
  }
  const tbody = el("tbody");
  const table = el(
    "table",
    { className: "data-table" },
    el("thead", {}, headRow),
    tbody,
  );
  return {
    scroll: el("div", { className: "table-scroll" }, table),
    table,
    tbody,
  };
}

function appendCellValue(cell, value) {
  if (value === undefined || value === null) {
    cell.textContent = "—";
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) appendCellValue(cell, item);
    return;
  }
  if (value instanceof Node) cell.append(value);
  else cell.textContent = String(value);
}

export function appendTableRow(tbody, cells, { selected = false, rowHeader = true, data = {} } = {}) {
  const row = el("tr", { className: selected ? "is-selected" : "" });
  for (const [key, value] of Object.entries(data)) row.dataset[key] = String(value);
  cells.forEach((cellValue, index) => {
    const cell = document.createElement(index === 0 && rowHeader ? "th" : "td");
    if (index === 0 && rowHeader) cell.scope = "row";
    appendCellValue(cell, cellValue);
    row.append(cell);
  });
  tbody.append(row);
  return row;
}

export function badge(text, tone = "muted") {
  return el("span", { className: tone === "accent" ? "badge badge-accent" : "badge badge-muted", text });
}

export function definitionList(items) {
  const list = el("dl", { className: "definition-list" });
  for (const [term, value] of items) {
    list.append(el("dt", { text: term }));
    const description = el("dd");
    if (value instanceof Node) description.append(value);
    else description.textContent = valueOrDash(value);
    list.append(description);
  }
  return list;
}

export function createLoadMoreButton(onClick) {
  const button = createButton("Load more", { className: "button button-secondary" });
  button.addEventListener("click", () => {
    void runButtonTask(button, "Loading…", onClick).catch((error) => {
      announce(errorMessage(error));
    });
  });
  return button;
}
