#!/bin/sh
# Start Commit Garden on the Sprite (port 8080, the port Sprites serve).
cd "$(dirname "$0")"
exec node garden.js
