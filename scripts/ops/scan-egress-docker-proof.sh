#!/usr/bin/env bash
# Proves infra/nftables/gatetest-scan-egress.nft on a real ubuntu:24.04 kernel
# (ADR-010). Needs Docker. Plants listeners on addresses the scan user must not
# reach (cloud metadata, RFC 1918, loopback Postgres) and on the two things it
# must reach (a unix socket, the stub resolver), then probes as root (control:
# every listener answers, so a "blocked" below is the wall, not a dead port) and
# as the scan user. Exits non-zero on any unexpected result; prints one line per
# probe. A second run with the `fib daddr type local` rule removed proves the
# range set on its own.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
command -v docker >/dev/null || { echo "NOT CHECKED: docker is not installed"; exit 2; }
docker info >/dev/null 2>&1 || { echo "NOT CHECKED: docker daemon is not reachable"; exit 2; }
# `docker cp`, not a bind mount: a Docker VM (Colima, Docker Desktop) shares only
# some host paths, and a missing mount must not look like a missing rule.
CID="$(docker create -i --cap-add NET_ADMIN ubuntu:24.04 bash -s)"
trap 'docker rm -f "$CID" >/dev/null 2>&1 || true' EXIT
docker cp "$REPO/infra" "$CID:/infra"
docker start -ai "$CID" <<'INNER'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null && apt-get install -y -qq nftables python3 iproute2 >/dev/null
for u in gatetest-scan gatetest-scanjob; do useradd --system --no-create-home --shell /usr/sbin/nologin $u; done
ip addr add 169.254.169.254/32 dev lo; ip addr add 10.77.0.1/32 dev lo
ip addr add 192.168.9.9/32 dev lo; ip addr add 172.20.0.9/32 dev lo; ip addr add 100.64.0.9/32 dev lo
mkdir -p /run/pg && chmod 755 /run/pg

cat > /probe.py <<'PY'
import socket, sys, os
def tcp(h, p):
    s = socket.socket(); s.settimeout(3)
    try: s.connect((h, p)); return "OPEN"
    except Exception as e: return "BLOCKED(%s)" % type(e).__name__
    finally: s.close()
def unix(path):
    s = socket.socket(socket.AF_UNIX); s.settimeout(3)
    try: s.connect(path); return "OPEN"
    except Exception as e: return "BLOCKED(%s)" % type(e).__name__
    finally: s.close()
def udp(h, p):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(3)
    try:
        s.connect((h, p)); s.send(b"ping"); s.recv(16); return "OPEN"
    except Exception as e: return "BLOCKED(%s)" % type(e).__name__
    finally: s.close()
checks = [
  ("metadata 169.254.169.254:80", tcp, ("169.254.169.254", 80), False),
  ("loopback postgres 127.0.0.1:5432", tcp, ("127.0.0.1", 5432), False),
  ("rfc1918 10.77.0.1:80", tcp, ("10.77.0.1", 80), False),
  ("rfc1918 192.168.9.9:80", tcp, ("192.168.9.9", 80), False),
  ("rfc1918 172.20.0.9:80", tcp, ("172.20.0.9", 80), False),
  ("cgnat 100.64.0.9:80", tcp, ("100.64.0.9", 80), False),
  ("loopback udp dns 127.0.0.1:53", udp, ("127.0.0.1", 53), False),
  ("stub resolver 127.0.0.53:53 udp", udp, ("127.0.0.53", 53), True),
  ("stub resolver 127.0.0.53:53 tcp", tcp, ("127.0.0.53", 53), True),
  ("unix socket /run/pg/.s.PGSQL.5432", unix, ("/run/pg/.s.PGSQL.5432",), True),
  ("public 1.1.1.1:443", tcp, ("1.1.1.1", 443), True),
]
want_walled = sys.argv[1] == "walled"
bad = 0
for name, fn, args, must_open in checks:
    got = fn(*args)
    expect_open = True if not want_walled else must_open
    ok = (got == "OPEN") == expect_open
    bad += 0 if ok else 1
    print("%-4s %-40s %s (expected %s)" % ("PASS" if ok else "FAIL", name, got, "OPEN" if expect_open else "BLOCKED"))
sys.exit(1 if bad else 0)
PY

cat > /listen.py <<'PY'
import socket, threading, os
def tcp(h, p):
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind((h, p)); s.listen(8)
    def loop():
        while True:
            c, _ = s.accept(); c.close()
    threading.Thread(target=loop, daemon=True).start()
def udp(h, p):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind((h, p))
    def loop():
        while True:
            d, a = s.recvfrom(64); s.sendto(d, a)
    threading.Thread(target=loop, daemon=True).start()
for h, p in [("169.254.169.254", 80), ("127.0.0.1", 5432), ("10.77.0.1", 80), ("192.168.9.9", 80), ("172.20.0.9", 80), ("100.64.0.9", 80), ("127.0.0.53", 53)]:
    tcp(h, p)
udp("127.0.0.1", 53); udp("127.0.0.53", 53)
u = socket.socket(socket.AF_UNIX); u.bind("/run/pg/.s.PGSQL.5432"); os.chmod("/run/pg/.s.PGSQL.5432", 0o777); u.listen(8)
def uloop():
    while True:
        c, _ = u.accept(); c.close()
threading.Thread(target=uloop, daemon=True).start()
print("listening", flush=True)
threading.Event().wait()
PY
python3 /listen.py & sleep 1

echo "== control: root, no wall (every listener must answer; 1.1.1.1 needs the internet)"
python3 /probe.py open

run_variant() {
  nft -f "$1"
  for u in gatetest-scan gatetest-scanjob; do
    echo "== $2: $u"
    runuser -u $u -- python3 /probe.py walled
  done
  echo "== $2: root is untouched"
  python3 /probe.py open
}
run_variant /infra/nftables/gatetest-scan-egress.nft "full file"
grep -v 'fib daddr type local' /infra/nftables/gatetest-scan-egress.nft > /variant-no-local.nft
# The loopback/stub rows below pass only via the local rule, so the range-set-only
# variant is asserted on the non-loopback rows by hand-reading its output.
nft -f /variant-no-local.nft
echo "== range set only (no fib-local rule): RFC1918/CGNAT/metadata rows must still be BLOCKED"
out="$(runuser -u gatetest-scanjob -- python3 /probe.py walled | grep -E "metadata|rfc1918|cgnat")"
echo "$out"
echo "$out" | grep -q FAIL && { echo "FAILED: range set alone let a private range through"; exit 1; }
echo "DONE"
INNER
