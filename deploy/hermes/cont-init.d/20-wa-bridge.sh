#!/bin/sh
# Keep the WhatsApp bridge's node_modules on the fast volume (/opt/wa-bridge) and link it into the bridge folder.
# Safe to run on every start: it only copies when the volume is empty.
B=/opt/data/scripts/whatsapp-bridge
V=/opt/wa-bridge/node_modules
[ -d "$B" ] && [ ! -L "$B" ] || exit 0
mkdir -p /opt/wa-bridge
# Never follow a link Hermes can plant: copy only a real directory.
if [ -L "$B/node_modules" ]; then
  if [ ! -e "$V" ]; then
    if [ -d "$B/node_modules.orig" ] && [ ! -L "$B/node_modules.orig" ]; then cp -aP "$B/node_modules.orig" "$V"
    else rm -f "$B/node_modules"; fi
  fi
elif [ -d "$B/node_modules" ] && [ ! -L "$B/node_modules" ]; then
  [ -e "$V" ] || cp -aP "$B/node_modules" "$V"
  mv "$B/node_modules" "$B/node_modules.orig" 2>/dev/null && ln -s "$V" "$B/node_modules"
fi
chown -h -R hermes:hermes /opt/wa-bridge 2>/dev/null
exit 0
