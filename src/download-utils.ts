export function downloadContentDisposition(filename: unknown, fallback: string): string {
  const original = typeof filename === "string" && filename.length > 0 ? filename : "";
  let sanitized = [...original]
    .slice(0, 200)
    .map((character) => /^[A-Za-z0-9._-]$/.test(character) ? character : "_")
    .join("")
    .slice(0, 100);
  if (sanitized.length === 0 || /^\.+$/.test(sanitized)) sanitized = fallback;
  return `attachment; filename="${sanitized}"`;
}
