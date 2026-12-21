#!/bin/bash
# Deploys SuperBid to Cloudflare Workers (superbid.vortex1.dev). Usage: ./deploy.sh [--migrate]
set -e; cd "$(dirname "$0")"
A=55281ef610b5f0de2dd5c8958c05569b
cp photo-labels.json labels.txt
cp epa-2026.json epa.txt
cp ext.js ext.txt
MIG=''; [ "$1" = "--migrate" ] && MIG=',"migrations":{"new_tag":"v1","new_sqlite_classes":["BidLog"]}'
META='{"main_module":"worker.js","compatibility_date":"2026-11-01","bindings":[{"type":"durable_object_namespace","name":"LOG","class_name":"BidLog"}],"keep_bindings":["secret_text"]'"$MIG"'}'
curl -s -X PUT "https://api.cloudflare.com/client/v4/accounts/$A/workers/scripts/superbid" \
  -F "metadata=$META;type=application/json" -F 'worker.js=@worker.js;type=application/javascript+module' \
  -F 'index.html=@index.html;type=text/plain' -F 'admin.html=@admin.html;type=text/plain' -F 'trends.html=@trends.html;type=text/plain' -F 'labels.txt=@labels.txt;type=text/plain' -F 'epa.txt=@epa.txt;type=text/plain' -F 'ext.txt=@ext.txt;type=text/plain' \
  | python3 -c "import json,sys;d=json.load(sys.stdin);print('deploy',d['success'],d['errors'])"
