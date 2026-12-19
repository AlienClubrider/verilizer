#!/bin/sh
# One real run of the sample shop on an installed Verilizer: start its main branch in Docker, send the
# "Simple order" preset and check the order came back created and landed in the database.
# Usage: shop-run.sh <verilizer command> <scratch folder>
set -eu
V="$1"
dir="$2"
here=$(cd "$(dirname "$0")/../.." && pwd)
URL="http://127.0.0.1:${VERILIZER_PORT:-8895}"
j() { python3 -I -c "import json,sys; d=json.load(sys.stdin); print($1)"; }

sh "$here/examples/make-shop-repo.sh" "$dir/shop"
"$V" start > "$dir/server.log" 2>&1 &
spid=$!
trap 'kill -INT $spid 2>/dev/null || true; sleep 5; tail -n 30 "$dir/server.log"' EXIT
for i in $(seq 1 60); do curl -fs "$URL/api/health" >/dev/null && break; sleep 0.5; done
curl -fs -XPOST "$URL/api/repos" -d "{\"path\":\"$dir/shop\"}" | j "'repo ' + d['id']"
curl -fs -XPOST "$URL/api/envs" -d '{"repo":"shop","branch":"main"}' >/dev/null
t0=$(date +%s)
while :; do
  st=$(curl -fs "$URL/api/envs/shop--main" | j "d['status']")
  [ "$st" = starting ] || break
  [ $(( $(date +%s) - t0 )) -lt 900 ] || { echo "not ready after 15 minutes"; exit 1; }
  sleep 3
done
echo "shop--main is $st after $(( $(date +%s) - t0 ))s"
[ "$st" = ready ] || { curl -fs "$URL/api/envs/shop--main"; exit 1; }
out=$(curl -fs -XPOST "$URL/api/envs/shop--main/send" -H 'content-type: application/json' -d '{"entrypoint":"create-order","preset":"Simple order"}')
status=$(printf '%s' "$out" | j "d['response']['status']")
echo "create-order answered $status"
[ "$status" = 201 ]
sleep 3
rows=$(curl -fs "$URL/api/envs/shop--main/db/db.orders/tables/orders?limit=10" | j "len(d['rows'])")
echo "orders table has $rows row(s)"
[ "$rows" -ge 1 ]
curl -fs -XDELETE "$URL/api/envs/shop--main" >/dev/null
echo "shop run ok"
