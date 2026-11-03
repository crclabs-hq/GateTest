#!/usr/bin/env bash
# Proves the systemd half of ADR-010 on real systemd 255 (Ubuntu 24.04): the
# hardening block and the IPAddressAllow=/IPAddressDeny= lines of
# infra/systemd/gatetest-scan-worker.service, taken verbatim, start cleanly
# (`systemd-analyze verify`) and block the scan user from metadata, RFC 1918 and
# loopback while a public address and the stub resolver stay reachable. Only the
# ExecStart (a probe instead of node), the Type and the Requires/Restart lines
# are swapped. Needs Docker with a cgroup v2 VM (Colima, Docker Desktop, Linux).
# Exit 2 = NOT CHECKED (no Docker); any FAIL line exits 1.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
command -v docker >/dev/null && docker info >/dev/null 2>&1 || { echo "NOT CHECKED: docker is not available"; exit 2; }
W="$(mktemp -d)"; NAME="gt-unit-proof-$$"
trap 'docker rm -f "$NAME" "$NAME-boot" >/dev/null 2>&1 || true; docker rmi -f "$NAME-img" >/dev/null 2>&1 || true; rm -rf "$W"' EXIT

cat > "$W/probe.py" <<'PY'
import socket
def t(h, p):
    s = socket.socket(); s.settimeout(3)
    try: s.connect((h, p)); return "OPEN"
    except Exception as e: return "BLOCKED"
    finally: s.close()
for h, p in [("127.0.0.1", 5432), ("169.254.169.254", 80), ("10.77.0.1", 80), ("1.1.1.1", 443), ("127.0.0.53", 53)]:
    print("%s %d %s" % (h, p, t(h, p)))
PY
cat > "$W/listen.py" <<'PY'
import socket, threading
def serve(h, p):
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind((h, p)); s.listen(16)
    def loop():
        while True:
            c, _ = s.accept(); c.close()
    threading.Thread(target=loop, daemon=True).start()
for h, p in [("127.0.0.1", 5432), ("169.254.169.254", 80), ("10.77.0.1", 80)]: serve(h, p)
threading.Event().wait()
PY
python3 - "$REPO/infra/systemd/gatetest-scan-worker.service" "$W/gt-probe.service" <<'PY'
import re, sys
out = []
for l in open(sys.argv[1]).read().split("\n"):
    if re.match(r"(Requires|Restart|RestartSec|RestartPreventExitStatus|TimeoutStopSec|KillMode)=", l): continue
    if l.startswith("After="): l = "After=network.target"
    if l.startswith("ExecStart="): l = "ExecStart=/usr/bin/python3 /probe.py"
    if l.startswith("Type="): l = "Type=oneshot"
    out.append(l)
open(sys.argv[2], "w").write("\n".join(out))
PY

# Build an image with systemd, boot it as PID 1, then probe.
docker run -d --name "$NAME-boot" ubuntu:24.04 sleep 600 >/dev/null
docker exec "$NAME-boot" bash -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq >/dev/null && apt-get install -y -qq systemd python3 iproute2 >/dev/null 2>&1'
docker commit "$NAME-boot" "$NAME-img" >/dev/null && docker rm -f "$NAME-boot" >/dev/null
docker run -d --name "$NAME" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$NAME-img" /lib/systemd/systemd >/dev/null
for _ in $(seq 1 30); do docker exec "$NAME" systemctl is-system-running 2>/dev/null | grep -qE "running|degraded" && break; sleep 1; done
for f in probe.py listen.py gt-probe.service; do docker cp "$W/$f" "$NAME:/$f"; done
docker exec "$NAME" bash -c 'mv /gt-probe.service /etc/systemd/system/; mkdir -p /opt/gatetest; useradd -r -s /usr/sbin/nologin gatetest-scan
  ip addr add 169.254.169.254/32 dev lo; ip addr add 10.77.0.1/32 dev lo; setsid python3 /listen.py >/dev/null 2>&1 &
  sleep 1; systemctl daemon-reload
  echo "== systemd-analyze verify of the real hardening block"; systemd-analyze verify /etc/systemd/system/gt-probe.service && echo "verify: clean"
  echo "== control: scan user, no filter (every listener must be OPEN)"; systemd-run -q --wait --pipe -p User=gatetest-scan python3 /probe.py | grep -E "^[0-9]" > /control.txt; cat /control.txt
  echo "== the real unit (hardening + IPAddressAllow/Deny)"; systemctl start gt-probe; journalctl -u gt-probe --no-pager -o cat | grep -E "^[0-9]" > /walled.txt; cat /walled.txt
  grep -c OPEN /control.txt | grep -qx 5 || { echo "FAIL: control did not reach every listener, so the next block proves nothing"; exit 1; }
  grep -E "^(127.0.0.1|169.254.169.254|10.77.0.1) " /walled.txt | grep -qv BLOCKED && { echo "FAIL: a private address was reachable"; exit 1; }
  grep -E "^(1.1.1.1|127.0.0.53) " /walled.txt | grep -qv OPEN && { echo "FAIL: a public address or the stub resolver was cut"; exit 1; }
  echo "PASS: unit blocks metadata, RFC 1918 and loopback; public + stub resolver reachable"'
