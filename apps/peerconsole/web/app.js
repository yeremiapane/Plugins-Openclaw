const app = document.getElementById("app");
let csrf = "";
const el = (t, p = {}, ...k) => { const e = document.createElement(t); Object.assign(e, p); for (const c of k) e.append(c); return e; };
async function api(path, opt = {}) {
  const r = await fetch(path, { ...opt, headers: { "Content-Type": "application/json", "X-CSRF": csrf }, credentials: "same-origin" });
  if (!r.ok) throw new Error(r.status === 401 ? "wrong or expired code" : r.status === 429 ? "too many tries; wait 5 minutes" : "request failed");
  return r.json();
}
function login() {
  const input = el("input", { type: "password", placeholder: "access code", autocomplete: "off" });
  const msg = el("p", { className: "bad" });
  const go = async () => { try { csrf = (await api("/api/login", { method: "POST", body: JSON.stringify({ code: input.value }) })).csrf; render(); } catch (e) { msg.textContent = e.message; } };
  app.replaceChildren(el("h1", {}, "SuperLink peer console"), el("section", {}, el("p", {}, "Enter the access code printed in the terminal that started this console."), input, " ", el("button", { onclick: go }, "Open"), msg));
}
async function render() {
  const [st, au] = await Promise.all([api("/api/status"), api("/api/audit")]);
  const p = st.pairing, pol = st.policy;
  const toggle = (label, key, hint, danger) => {
    const cb = el("input", { type: "checkbox", checked: pol[key] === true });
    cb.onchange = async () => { const next = { ...pol, [key]: cb.checked }; try { const r = await api("/api/policy", { method: "POST", body: JSON.stringify(next) }); pol[key] = r.policy[key]; note.textContent = r.note; } catch (e) { cb.checked = !cb.checked; note.textContent = e.message; } };
    return el("label", {}, cb, el("span", {}, el("b", {}, label), el("br"), el("span", { className: danger ? "warn" : "mut" }, hint)));
  };
  const note = el("p", { className: "mut" });
  const rows = au.entries.map((e) => el("tr", {}, el("td", {}, e.ts), el("td", {}, e.event), el("td", { className: e.ok ? "" : "bad" }, e.ok ? "ok" : "failed"), el("td", {}, e.conversationId || "")));
  app.replaceChildren(
    el("h1", {}, "SuperLink peer console"),
    el("section", {}, el("h2", {}, "Pairing"), p ? el("div", {}, el("p", {}, "Hub: ", el("code", {}, String(p.hubBaseUrl))), el("p", {}, "Peer ID: ", el("code", {}, String(p.peerId))), el("p", {}, "Owner fingerprint: ", el("code", {}, String(p.ownerAFingerprint))), el("p", { className: "mut" }, `State: ${p.state ?? "unknown"} · Hub pinned: ${st.hubPinned ? "yes" : "no"} · Autostart configured: ${st.autostartConfigured ? "yes" : "no"}`)) : el("p", { className: "warn" }, "This machine is not paired.")),
    el("section", {}, el("h2", {}, "Dangerous capabilities (decided on this machine)"),
      toggle("Allow skill changes", "skillWrite", "Off = this machine refuses skill writes even if the admin enables them. On = follow the Hub's setting.", false),
      toggle("Allow agent administration", "agentAdmin", "Lets an admin create, change and delete agent profiles here.", true), note),
    el("section", {}, el("h2", {}, "What admins did here (latest first)"), rows.length ? el("table", {}, el("tr", {}, el("th", {}, "When"), el("th", {}, "Event"), el("th", {}, "Result"), el("th", {}, "Conversation")), ...rows) : el("p", { className: "mut" }, "Nothing yet.")),
    el("section", {}, el("p", { className: "mut" }, "To disconnect this machine run ", el("code", {}, "superlink-peer leave"), ". Config: ", el("code", {}, st.configDir))));
}
login();
