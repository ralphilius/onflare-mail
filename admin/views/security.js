import { changeAdminPassword, storeSessionToken } from "../api.js";
import {
  announce,
  clearFieldErrors,
  createButton,
  createField,
  createViewHeader,
  definitionList,
  el,
  errorMessage,
  formatDateTime,
  replaceChildren,
  runButtonTask,
} from "../ui.js";

export function createPasswordChangeForm({ onSuccess, submitLabel = "Change password" } = {}) {
  const currentPassword = createField({
    label: "Current password",
    type: "password",
    name: "current_password",
    autocomplete: "current-password",
    required: true,
    maxLength: 4096,
    wide: true,
  });
  const nextPassword = createField({
    label: "New password",
    type: "password",
    name: "next_password",
    autocomplete: "new-password",
    required: true,
    maxLength: 1024,
    help: "Use 12 to 1024 characters.",
    wide: true,
  });
  const confirmPassword = createField({
    label: "Confirm new password",
    type: "password",
    name: "confirm_password",
    autocomplete: "new-password",
    required: true,
    maxLength: 1024,
    wide: true,
  });

  const submitButton = createButton(submitLabel, {
    className: "button button-primary",
    type: "submit",
  });

  const form = el(
    "form",
    { className: "form-grid", attrs: { novalidate: true } },
    currentPassword.wrapper,
    nextPassword.wrapper,
    confirmPassword.wrapper,
    el("div", { className: "form-actions" }, submitButton),
  );

  function validate() {
    clearFieldErrors(currentPassword, nextPassword, confirmPassword);
    let valid = true;
    const current = currentPassword.input.value;
    const next = nextPassword.input.value;
    const confirm = confirmPassword.input.value;

    if (!current) {
      currentPassword.setError("Enter your current password.");
      valid = false;
    } else if (current.length > 4096) {
      currentPassword.setError("Current password must be at most 4096 characters.");
      valid = false;
    }

    if (next.length < 12) {
      nextPassword.setError("New password must be at least 12 characters.");
      valid = false;
    } else if (next.length > 1024) {
      nextPassword.setError("New password must be at most 1024 characters.");
      valid = false;
    }

    if (confirm !== next) {
      confirmPassword.setError("New passwords do not match.");
      valid = false;
    }
    return valid;
  }

  function showApiError(error) {
    if (error?.code === "invalid_current_password") {
      currentPassword.setError(errorMessage(error));
    } else if (["password_too_short", "password_too_long", "invalid_password"].includes(error?.code)) {
      nextPassword.setError(errorMessage(error));
    } else {
      currentPassword.setError(errorMessage(error));
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!validate()) return;
    void runButtonTask(submitButton, "Changing…", async () => {
      try {
        const result = await changeAdminPassword(currentPassword.input.value, nextPassword.input.value);
        if (result && typeof result.session_token === "string") {
          storeSessionToken(result.session_token);
        }
        form.reset();
        clearFieldErrors(currentPassword, nextPassword, confirmPassword);
        announce("Password changed.");
        await onSuccess?.(result);
      } catch (error) {
        showApiError(error);
      }
    });
  });

  return { form, currentPassword, nextPassword, confirmPassword };
}

export function renderSecurityView(container, ctx) {
  async function refreshSession() {
    await ctx.refreshSession();
    renderSessionInfo();
    announce("Session information refreshed.");
  }

  const { header } = createViewHeader(
    "Security",
    "Inspect the current admin session, change the panel password, or sign out.",
    refreshSession,
  );

  const sessionBody = el("div", { className: "panel-body" });
  const logoutButton = createButton("Log out", { className: "button button-danger" });
  logoutButton.addEventListener("click", () => {
    void runButtonTask(logoutButton, "Signing out…", () => ctx.logout());
  });

  function renderSessionInfo() {
    const session = ctx.session ?? {};
    replaceChildren(
      sessionBody,
      definitionList([
        ["Session scope", session.scope ?? "—"],
        ["Session expires", formatDateTime(session.expiresAt)],
        ["Password change required", session.passwordChangeRequired ? "Yes" : "No"],
      ]),
      el("div", { className: "button-row" }, logoutButton),
    );
  }

  renderSessionInfo();

  const passwordForm = createPasswordChangeForm({
    onSuccess: (result) => ctx.passwordChanged(result),
  });

  const root = el(
    "section",
    { className: "view" },
    header,
    el(
      "div",
      { className: "security-grid" },
      el(
        "section",
        { className: "panel" },
        el("div", { className: "panel-header" }, el("h2", { text: "Current session" })),
        sessionBody,
      ),
      el(
        "section",
        { className: "panel" },
        el(
          "div",
          { className: "panel-header" },
          el("h2", { text: "Change password" }),
          el("p", { text: "Changing the password revokes every other admin session and rotates this session." }),
        ),
        el("div", { className: "panel-body" }, passwordForm.form),
      ),
    ),
  );

  container.append(root);
}
