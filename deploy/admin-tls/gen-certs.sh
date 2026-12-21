#!/bin/sh
# Generates a private CA, the Hub admin server certificate and one client
# certificate (mutual TLS) into this directory. Output is gitignored (*.pem,
# *.key). Re-running overwrites; revoke by regenerating the CA.
#
#   ./gen-certs.sh [server-dns-name] [client-name]
set -eu
# Git Bash on Windows would rewrite the /CN=... subject as a path.
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
SERVER_NAME="${1:-hub}"
CLIENT_NAME="${2:-dashboard-bff}"
DAYS="${CERT_DAYS:-365}"
umask 077

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-384 -nodes -days 1825 \
  -subj "/CN=superlink-admin-ca" -keyout ca.key -out ca.pem 2>/dev/null

# Server cert: SANs cover the compose service name and local access.
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-384 -nodes \
  -subj "/CN=${SERVER_NAME}" -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=DNS:%s,DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' "$SERVER_NAME" > server.ext
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
  -days "$DAYS" -extfile server.ext -out server.pem 2>/dev/null

# Client cert for the BFF / operator.
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-384 -nodes \
  -subj "/CN=${CLIENT_NAME}" -keyout client.key -out client.csr 2>/dev/null
printf 'extendedKeyUsage=clientAuth\n' > client.ext
openssl x509 -req -in client.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
  -days "$DAYS" -extfile client.ext -out client.pem 2>/dev/null

rm -f server.csr client.csr server.ext client.ext ca.srl

# One directory per consumer, so a container never sees key material it does
# not need (in particular never ca.key). Compose mounts hub/ into the Hub and
# dashboard/ into the BFF; ca.key stays here and should be moved offline.
rm -rf hub dashboard
mkdir hub dashboard
mv server.pem server.key hub/
mv client.pem client.key dashboard/
cp ca.pem hub/ca.pem
cp ca.pem dashboard/ca.pem
chmod 755 hub dashboard
chmod 644 ca.pem hub/ca.pem hub/server.pem dashboard/ca.pem dashboard/client.pem
# The Hub entrypoint starts as root, reads this key whatever its mode, and hands the unprivileged
# process a private copy. So the key stays owner-only here (older images could not do that and
# needed 0644; if you run one, "chmod 644 hub/server.key" restores the old behaviour).
chmod 600 hub/server.key
# The BFF runs as uid 10001: on Linux hand it the client key (see the runbook).
chmod 600 dashboard/client.key
echo "Wrote ca.pem ca.key, hub/{ca.pem,server.pem,server.key}, dashboard/{ca.pem,client.pem,client.key} in $(pwd)"
echo "ca.key stays offline: move it out of this directory after issuing certs."
echo "Linux: sudo chown 10001 dashboard/client.key && chmod 400 dashboard/client.key"
