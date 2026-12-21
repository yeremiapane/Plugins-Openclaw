// cleanDomain turns what an admin pastes into the Domain field into the bare
// DNS name the Hub accepts: "https://Abc.ngrok-free.app/" becomes
// "abc.ngrok-free.app". A port is left in place so the Hub still rejects it.
export function cleanDomain(value) {
  let host = String(value || '').trim().toLowerCase()
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  host = host.replace(/[/?#].*$/, '')
  return host.replace(/\.$/, '')
}
