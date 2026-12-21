import { loginAddressText, safeBrowserUrl } from "./safe-url.js";

/** A peer-supplied login address. Only http(s) on an allowed host is clickable. */
export function OpenableAddress({ url }) {
  const href = safeBrowserUrl(url);
  if (href) return <a href={href} target="_blank" rel="noopener noreferrer">{href}</a>;
  const text = loginAddressText(url);
  return <span>{text || "The machine returned an address this page will not open."}</span>;
}
