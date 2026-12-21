/** An address the dashboard may turn into a link. http is only for this machine. */
export function safeBrowserUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return null;
  if (/[\u0000-\u001f\u007f]/.test(raw) || raw.trim() !== raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (url.username !== "" || url.password !== "") return null;
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return url.href;
  return null;
}

/** Text that is safe to show when the address must not be a link. */
export function loginAddressText(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return "";
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "";
  return raw;
}
