import {
  clearSessionToken,
  getAdminSession,
  getSessionToken,
  login,
  logoutAdmin,
  setSessionHandlers,
  storeSessionToken,
} from "./api.js";
import {
  announce,
  createButton,
  createField,
  el,
  errorMessage,
  focusViewHeading,
  loadingBlock,
  replaceChildren,
  runButtonTask,
} from "./ui.js";
import { renderInboxesView } from "./views/inboxes.js";
import { renderWebhooksView } from "./views/webhooks.js";
import { renderEventsView } from "./views/events.js";
import { renderApiKeysView } from "./views/api-keys.js";
import { createPasswordChangeForm, renderSecurityView } from "./views/security.js";

const appRoot = document.getElementById("app");

const routes = {
  inboxes: { label: "Inboxes", render: renderInboxesView },
  webhooks: { label: "Webhooks", render: renderWebhooksView },
  events: { label: "Events", render: renderEventsView },
  "api-keys": { label: "API keys", render: renderApiKeysView },
  security: { label: "Security", render: renderSecurityView },
};

let session = null;
let renderGeneration = 0;

function normalizeSession(payload) {
  return {
    expiresAt: typeof payload?.expires_at === "string" ? payload.expires_at : null,
    passwordChangeRequired: payload?.password_change_required === true,
    scope: typeof payload?.session_scope === "string" ? payload.session_scope : "admin",
  };
}

function isRestrictedSession(value) {
  return !value || value.passwordChangeRequired || value.scope !== "admin";
}

function routeFromHash() {
  const match = window.location.hash.match(/^#\/([a-z-]+)(?:\/([^/?#]+))?\/?$/);
  if (!match) return null;
  if (!Object.hasOwn(routes, match[1])) return null;
  let param = null;
  if (match[2] && match[1] === "inboxes") {
    try {
      param = decodeURIComponent(match[2]);
    } catch {
      param = null;
    }
  }
  return { name: match[1], param };
}

function renderBoot() {
  renderGeneration += 1;
  replaceChildren(
    appRoot,
    el(
      "div",
      { className: "boot-layout" },
      el(
        "section",
        { className: "boot-card" },
        el("h1", { text: "Onflare Mail control panel", attrs: { tabindex: "-1" } }),
        loadingBlock("Loading control panel…"),
      ),
    ),
  );
  focusViewHeading(appRoot);
}

function renderLogin(initialError) {
  renderGeneration += 1;
  session = null;

  const password = createField({
    label: "Password",
    type: "password",
    name: "password",
    autocomplete: "current-password",
    required: true,
    maxLength: 4096,
    wide: true,
  });
  const submitButton = createButton("Sign in", {
    className: "button button-primary",
    type: "submit",
  });

  const formChildren = [];
  if (initialError) {
    formChildren.push(el("p", {
      className: "form-error-summary",
      text: errorMessage(initialError, "The stored session could not be verified."),
      attrs: { role: "alert" },
    }));
  }
  formChildren.push(
    password.wrapper,
    el("div", { className: "form-actions" }, submitButton),
  );

  const form = el("form", { className: "form-grid", attrs: { novalidate: true } }, ...formChildren);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    password.setError("");
    const value = password.input.value;
    if (!value) {
      password.setError("Enter the admin password.");
      return;
    }
    if (value.length > 4096) {
      password.setError("Password must be at most 4096 characters.");
      return;
    }

    void runButtonTask(submitButton, "Signing in…", async () => {
      try {
        const result = await login(value);
        if (!result || typeof result.session_token !== "string") {
          throw new Error("The login response did not include a session token.");
        }
        storeSessionToken(result.session_token);
        session = normalizeSession(result);
        announce("Signed in.");
        if (isRestrictedSession(session)) renderForcedPasswordChange();
        else enterPanel();
      } catch (error) {
        password.setError(errorMessage(error, "Sign in failed."));
      }
    });
  });

  replaceChildren(
    appRoot,
    el(
      "div",
      { className: "auth-layout" },
      el(
        "section",
        { className: "auth-card" },
        el("p", { className: "auth-brand", text: "Onflare Mail" }),
        el("h1", { text: "Sign in", attrs: { tabindex: "-1" } }),
        el("p", { className: "auth-intro", text: "Use the deployment admin password to access this organization's control panel." }),
        form,
      ),
    ),
  );
  focusViewHeading(appRoot);
}

function renderForcedPasswordChange() {
  renderGeneration += 1;
  const passwordForm = createPasswordChangeForm({
    submitLabel: "Change password and continue",
    onSuccess: handlePasswordChanged,
  });

  replaceChildren(
    appRoot,
    el(
      "div",
      { className: "auth-layout" },
      el(
        "section",
        { className: "auth-card" },
        el("p", { className: "auth-brand", text: "Onflare Mail" }),
        el("h1", { text: "Choose a new password", attrs: { tabindex: "-1" } }),
        el("p", {
          className: "auth-intro",
          text: "The initial or rotated deployment password must be replaced before the control panel can access organization data.",
        }),
        passwordForm.form,
      ),
    ),
  );
  focusViewHeading(appRoot);
}

function handlePasswordChanged(result) {
  session = normalizeSession(result);
  enterPanel();
}

async function refreshSessionInfo() {
  const payload = await getAdminSession();
  session = normalizeSession(payload);
  if (isRestrictedSession(session)) renderForcedPasswordChange();
  return session;
}

async function performLogout() {
  try {
    await logoutAdmin();
  } catch {
    // The local session is always discarded below; expired sessions already fail closed.
  }
  clearSessionToken();
  session = null;
  renderLogin();
  announce("Signed out.");
}

function makeViewContext(renderId) {
  return {
    get session() {
      return session;
    },
    isCurrent() {
      return renderId === renderGeneration && session !== null && !isRestrictedSession(session);
    },
    refreshSession: refreshSessionInfo,
    logout: performLogout,
    passwordChanged: handlePasswordChanged,
  };
}

function navigation(activeRoute) {
  const items = Object.entries(routes).map(([route, config]) => {
    const link = el("a", {
      className: "nav-link",
      text: config.label,
      attrs: {
        href: `#/${route}`,
        ...(route === activeRoute ? { "aria-current": "page" } : {}),
      },
    });
    return el("li", {}, link);
  });

  return el(
    "aside",
    { className: "sidebar" },
    el(
      "a",
      { className: "brand", attrs: { href: "#/inboxes" } },
      el("span", { className: "brand-name", text: "Onflare Mail" }),
      el("span", { className: "brand-subtitle", text: "Control panel" }),
    ),
    el(
      "nav",
      { className: "primary-nav", attrs: { "aria-label": "Control panel" } },
      el("ul", {}, ...items),
    ),
    el("p", { className: "sidebar-note", text: "Single organization" }),
  );
}

function renderRoute(route, param = null) {
  renderGeneration += 1;
  const renderId = renderGeneration;
  replaceChildren(appRoot);

  const content = el("div", { className: "content" });
  const shell = el("div", { className: "shell" }, navigation(route), content);
  appRoot.append(shell);

  routes[route].render(content, makeViewContext(renderId), param);
  focusViewHeading(content);
}

function currentRoute() {
  const route = routeFromHash();
  if (route) return route;
  history.replaceState(null, "", "#/inboxes");
  return { name: "inboxes", param: null };
}

function enterPanel() {
  const route = currentRoute();
  renderRoute(route.name, route.param);
}

function handleHashChange() {
  if (!session || isRestrictedSession(session)) return;
  const route = currentRoute();
  renderRoute(route.name, route.param);
}

async function bootstrap() {
  renderBoot();
  if (!getSessionToken()) {
    renderLogin();
    return;
  }

  try {
    const payload = await getAdminSession();
    session = normalizeSession(payload);
    if (isRestrictedSession(session)) renderForcedPasswordChange();
    else enterPanel();
  } catch (error) {
    if (getSessionToken()) renderLogin(error);
  }
}

setSessionHandlers({
  onSessionInvalid(error) {
    session = null;
    renderLogin(error);
  },
  onPasswordChangeRequired() {
    if (session) session.passwordChangeRequired = true;
    renderForcedPasswordChange();
  },
});

window.addEventListener("hashchange", handleHashChange);
void bootstrap();
