import DOMPurify from "./vendor/purify.es.mjs";
import { createButton, el } from "./ui.js";

// Sandboxed without allow-scripts or allow-same-origin: even a DOMPurify
// bypass executes nothing, and the content runs in an opaque origin with no
// access to the panel, its session token, or the API. Popups are allowed so
// links inside emails can open in a new tab; they escape the sandbox so the
// destination site works normally. Top navigation is deliberately NOT allowed:
// an attacker-crafted target="_top" link must never replace the panel tab, and
// target="_blank" links already carry implicit noopener isolation.
const SANDBOX_FLAGS = "allow-popups allow-popups-to-escape-sandbox";

function sanitizeEmailHtml(html) {
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style"],
    ADD_ATTR: ["target"],
    FORCE_BODY: true,
  });
}

function frameDocument(cleanHtml, { loadImages }) {
  // Remote images are attacker-controlled tracking pixels: they leak operator
  // IP and reading activity, so they stay blocked until explicitly enabled.
  // The meta CSP is defense-in-depth beneath the sandbox; inline styles are
  // required because HTML email layout depends on them. Scripts are absent
  // entirely, so no script-src relaxation exists anywhere in this document.
  const imgSrc = loadImages ? "img-src data: https:" : "img-src data:";
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; ${imgSrc}">
<base target="_blank">
<style>
* { box-sizing: border-box; }
html { background: #ffffff; color-scheme: light; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 14px;
  line-height: 1.6;
  color: #1a1a1a;
  background: #ffffff;
  padding: 16px;
  margin: 0;
  word-wrap: break-word;
  overflow-wrap: break-word;
}
a { color: #2563eb; }
img { max-width: 100%; height: auto; }
blockquote {
  border-left: 3px solid #d1d5db;
  padding-left: 1em;
  margin-left: 0;
  color: #6b7280;
}
pre {
  background: #f3f4f6;
  padding: 12px;
  border-radius: 6px;
  overflow-x: auto;
  font-size: 13px;
  white-space: pre-wrap;
}
table { border-collapse: collapse; max-width: 100%; }
td, th { padding: 4px 8px; }
p { margin: 4px 0; }
h1, h2, h3 { margin: 8px 0 4px; }
ul, ol { padding-left: 20px; margin: 4px 0; }
hr { border: none; border-top: 1px solid #e5e7eb; margin: 12px 0; }
</style>
</head>
<body>${cleanHtml}</body>
</html>`;
}

/**
 * Render an email HTML body inside a fully sandboxed iframe.
 * Returns null when the sanitized content is empty so callers can fall back
 * to the plain-text representation.
 */
export function createHtmlBodyViewer(html) {
  const clean = sanitizeEmailHtml(html);
  if (!clean || !clean.trim()) return null;

  let loadImages = false;
  const iframe = el("iframe", {
    className: "email-html-frame",
    attrs: {
      sandbox: SANDBOX_FLAGS,
      title: "Rendered email HTML",
    },
  });

  function renderFrame() {
    iframe.srcdoc = frameDocument(clean, { loadImages });
  }

  const imagesButton = createButton("Load remote images", { small: true });
  const imagesNote = el("span", {
    className: "muted small",
    text: "Remote images are blocked because they can track reading activity.",
  });
  imagesButton.addEventListener("click", () => {
    loadImages = !loadImages;
    renderFrame();
    imagesButton.textContent = loadImages ? "Block remote images" : "Load remote images";
    imagesNote.textContent = loadImages
      ? "Remote images are loaded. The sender may be able to tell that this message was viewed."
      : "Remote images are blocked because they can track reading activity.";
  });

  renderFrame();

  return el(
    "div",
    { className: "email-html-viewer" },
    iframe,
    el(
      "div",
      { className: "email-html-controls" },
      imagesButton,
      imagesNote,
      el("span", { className: "muted small", text: "HTML is sanitized and rendered inside a sandboxed frame." }),
    ),
  );
}
