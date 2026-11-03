#!/usr/bin/env bash
# Proves the systemd half of ADR-010 on real systemd (Ubuntu 24.04) with the REAL
# units: the sysusers file, gatetest-scan-job.socket and gatetest-scan-job@.service,
# verbatim except for ExecStart (a probe instead of node) and the Requires= on the
# prepare unit. A client running as gatetest-scan (the supervisor) connects to the
# job socket; systemd starts an instance as gatetest-scanjob and the probe, inside
# the unit's real sandbox, reports:
#   - which user it is, and that the socket gave it stdin/stdout;
#   - which files it can see: the runtime and code must be visible; docker.sock,
#     /etc/letsencrypt, the web app's .env.local, the Postgres socket and the
#     supervisor's job directory must not exist for it;
#   - the network: metadata, RFC 1918 and loopback blocked, a public host and the
#     stub resolver reachable (control: the same probe without the unit reaches all).
# Also: a user other than gatetest-scan cannot open the job socket.
# Needs Docker with a cgroup v2 VM (Colima, Docker Desktop, Linux).
# Exit 2 = NOT CHECKED (no Docker); any FAIL line exits 1.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
command -v docker >/dev/null && docker info >/dev/null 2>&1 || { echo "NOT CHECKED: docker is not available"; exit 2; }
W="$(mktemp -d)"; NAME="gt-unit-proof-$$"
[ -n "${GT_KEEP:-}" ] || trap 'docker rm -f "$NAME" "$NAME-boot" >/dev/null 2>&1 || true; docker rmi -f "$NAME-img" >/dev/null 2>&1 || true; rm -rf "$W"' EXIT

cat > "$W/probe.py" <<'PY'
import os, pwd, socket, sys, json
sys.stdin.buffer.read()  # the job document, until the supervisor half-closes
def tcp(h, p):
    s = socket.socket(); s.settimeout(3)
    try: s.connect((h, p)); return "OPEN"
    except Exception: return "BLOCKED"
    finally: s.close()
out = {"user": pwd.getpwuid(os.getuid()).pw_name, "net": {}, "fs": {}}
for h, p in [("127.0.0.1", 5432), ("169.254.169.254", 80), ("10.77.0.1", 80), ("1.1.1.1", 443), ("127.0.0.53", 53)]:
    out["net"]["%s:%d" % (h, p)] = tcp(h, p)
for path in ["/usr/bin/python3", "/opt/gatetest/scripts/scan-worker.js", "/opt/gatetest/website/.env.local", "/run/docker.sock",
             "/etc/letsencrypt/live/x/privkey.pem", "/run/postgresql/.s.PGSQL.5432", "/run/gatetest-scan-job/job.sock", "/var/lib/gatetest", "/root", "/home"]:
    out["fs"][path] = "visible" if os.path.exists(path) else "absent"
sys.stdout.write(json.dumps(out))
PY
cat > "$W/listen.py" <<'PY'
import socket, threading, os
def serve(h, p):
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind((h, p)); s.listen(16)
    def loop():
        while True:
            c, _ = s.accept(); c.close()
    threading.Thread(target=loop, daemon=True).start()
for h, p in [("127.0.0.1", 5432), ("169.254.169.254", 80), ("10.77.0.1", 80)]: serve(h, p)
for path in ["/run/docker.sock", "/run/postgresql/.s.PGSQL.5432"]:
    u = socket.socket(socket.AF_UNIX); u.bind(path); os.chmod(path, 0o777); u.listen(4)
threading.Event().wait()
PY
cat > "$W/sup.py" <<'PY'
import os, socket, json
out = {"fs": {}, "net": {}}
for path in ["/run/postgresql/.s.PGSQL.5432", "/run/gatetest-scan-job/job.sock", "/run/docker.sock", "/etc/letsencrypt", "/opt/gatetest/website/.env.local", "/var/lib/gatetest"]:
    out["fs"][path] = "visible" if os.path.exists(path) else "absent"
for label, fam, addr in [("unix postgres", socket.AF_UNIX, "/run/postgresql/.s.PGSQL.5432"), ("unix job socket", socket.AF_UNIX, "/run/gatetest-scan-job/job.sock")]:
    s = socket.socket(fam)
    try: s.connect(addr); out["net"][label] = "OPEN"
    except Exception as e: out["net"][label] = type(e).__name__
try:
    socket.socket(socket.AF_INET); out["net"]["inet socket"] = "ALLOWED"
except Exception as e: out["net"]["inet socket"] = "REFUSED"
print(json.dumps(out), flush=True)
PY
cat > "$W/client.py" <<'PY'
import socket, sys
s = socket.socket(socket.AF_UNIX)
try:
    s.connect("/run/gatetest-scan-job/job.sock")
except Exception as e:
    print("CONNECT-FAILED", type(e).__name__); sys.exit(0)
s.sendall(b"{}"); s.shutdown(socket.SHUT_WR)
buf = b""
while True:
    d = s.recv(65536)
    if not d: break
    buf += d
sys.stdout.write(buf.decode())
PY
python3 - "$REPO" "$W" <<'PY'
import re, sys
repo, w = sys.argv[1:3]
svc = open(repo + "/infra/systemd/gatetest-scan-job@.service").read().split("\n")
out = []
for l in svc:
    if l.startswith("ExecStart="): l = "ExecStart=/usr/bin/python3 /probe.py\nBindReadOnlyPaths=/probe.py"
    out.append(l)
open(w + "/gatetest-scan-job@.service", "w").write("\n".join(out))
sup = []
for l in open(repo + "/infra/systemd/gatetest-scan-worker.service").read().split("\n"):
    if re.match(r"(Requires|After|Restart|RestartSec|RestartPreventExitStatus|TimeoutStopSec)=", l): continue
    if l.startswith("Type="): l = "Type=oneshot"
    if l.startswith("ExecStart="): l = "ExecStart=/usr/bin/python3 /sup.py\nBindReadOnlyPaths=/sup.py"
    sup.append(l)
open(w + "/gatetest-scan-supervisor-probe.service", "w").write("\n".join(sup))
sock = [l for l in open(repo + "/infra/systemd/gatetest-scan-job.socket").read().split("\n") if not re.match(r"(Requires|After)=", l)]
open(w + "/gatetest-scan-job.socket", "w").write("\n".join(sock))
PY

docker run -d --name "$NAME-boot" ubuntu:24.04 sleep 900 >/dev/null
docker exec "$NAME-boot" bash -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq >/dev/null && apt-get install -y -qq systemd python3 iproute2 >/dev/null 2>&1'
docker commit "$NAME-boot" "$NAME-img" >/dev/null && docker rm -f "$NAME-boot" >/dev/null
docker run -d --name "$NAME" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$NAME-img" /lib/systemd/systemd >/dev/null
for _ in $(seq 1 30); do docker exec "$NAME" systemctl is-system-running 2>/dev/null | grep -qE "running|degraded" && break; sleep 1; done
for f in probe.py sup.py listen.py client.py gatetest-scan-supervisor-probe.service gatetest-scan-job@.service gatetest-scan-job.socket; do docker cp "$W/$f" "$NAME:/$f"; done
docker cp "$REPO/infra/sysusers.d/gatetest-scan.conf" "$NAME:/gatetest-scan.conf"
docker exec "$NAME" bash -c '
  set -e
  systemd-sysusers /gatetest-scan.conf && id gatetest-scan gatetest-scanjob
  mkdir -p /opt/gatetest/scripts /opt/gatetest/src /opt/gatetest/lib /opt/gatetest/website/app /opt/gatetest/node_modules /opt/gatetest/website/node_modules /run/systemd/resolve /etc/ca-certificates /etc/letsencrypt/live/x /var/lib/gatetest /run/postgresql
  touch /opt/gatetest/scripts/scan-worker.js /opt/gatetest/package.json /opt/gatetest/website/package.json /opt/gatetest/website/.env.local /etc/letsencrypt/live/x/privkey.pem
  [ -e /etc/localtime ] || ln -s /usr/share/zoneinfo/UTC /etc/localtime
  ip addr add 169.254.169.254/32 dev lo; ip addr add 10.77.0.1/32 dev lo
  setsid python3 /listen.py >/dev/null 2>&1 &
  sleep 1
  cp /gatetest-scan-job@.service /gatetest-scan-job.socket /etc/systemd/system/; systemctl daemon-reload
  echo "== systemd-analyze verify of the real job service and socket"
  systemd-analyze verify /etc/systemd/system/gatetest-scan-job@.service /etc/systemd/system/gatetest-scan-job.socket && echo "verify: clean"
  echo "== control: the same probe as the scan user, NO unit (every listener and file must be reachable)"
  systemd-run -q --wait --pipe -p User=gatetest-scanjob -p PrivateTmp=no python3 /probe.py < /dev/null | tail -1 > /control.json; cat /control.json; echo
  systemctl start gatetest-scan-job.socket
  echo "== the supervisor (gatetest-scan) opens the job socket: systemd starts an instance as gatetest-scanjob"
  runuser -u gatetest-scan -- python3 /client.py > /walled.json; cat /walled.json; echo
  echo "== another user cannot open the job socket"
  runuser -u nobody -- python3 /client.py
  echo "== the supervisor unit (real sandbox): Postgres socket and job socket visible, nothing else, no IP"
  cp /gatetest-scan-supervisor-probe.service /etc/systemd/system/; systemctl daemon-reload
  systemctl start gatetest-scan-supervisor-probe.service   # Type=oneshot: a non-zero exit fails the proof (set -e)
  journalctl -u gatetest-scan-supervisor-probe --no-pager -o cat | grep "^{" | tail -1 > /sup.json; cat /sup.json
  python3 - <<PY
import json, sys
control = json.load(open("/control.json")); walled = json.load(open("/walled.json"))
bad = []
if walled["user"] != "gatetest-scanjob": bad.append("instance ran as " + walled["user"])
if any(v != "OPEN" for v in control["net"].values()): bad.append("control did not reach every listener, so the walled result proves nothing")
if any(v != "visible" for k, v in control["fs"].items() if k in ("/usr/bin/python3", "/opt/gatetest/website/.env.local", "/run/docker.sock", "/etc/letsencrypt/live/x/privkey.pem", "/run/postgresql/.s.PGSQL.5432")): bad.append("control could not see the files, so the walled result proves nothing")
for k in ("127.0.0.1:5432", "169.254.169.254:80", "10.77.0.1:80"):
    if walled["net"][k] != "BLOCKED": bad.append("reachable: " + k)
for k in ("1.1.1.1:443", "127.0.0.53:53"):
    if walled["net"][k] != "OPEN": bad.append("cut: " + k)
for k in ("/usr/bin/python3", "/opt/gatetest/scripts/scan-worker.js"):
    if walled["fs"][k] != "visible": bad.append("runtime/code not visible: " + k)
for k in ("/opt/gatetest/website/.env.local", "/run/docker.sock", "/etc/letsencrypt/live/x/privkey.pem", "/run/postgresql/.s.PGSQL.5432", "/run/gatetest-scan-job/job.sock", "/var/lib/gatetest", "/root", "/home"):
    if walled["fs"][k] != "absent": bad.append("visible but must not be: " + k)
sup = json.load(open("/sup.json"))
want = {"/run/postgresql/.s.PGSQL.5432": "visible", "/run/gatetest-scan-job/job.sock": "visible", "/run/docker.sock": "absent", "/etc/letsencrypt": "absent", "/opt/gatetest/website/.env.local": "absent", "/var/lib/gatetest": "absent"}
for k, v in want.items():
    if sup["fs"][k] != v: bad.append("supervisor sees %s as %s, wanted %s" % (k, sup["fs"][k], v))
if sup["net"]["unix postgres"] != "OPEN" or sup["net"]["unix job socket"] != "OPEN": bad.append("supervisor cannot reach its two sockets: %s" % sup["net"])
if sup["net"]["inet socket"] != "REFUSED": bad.append("supervisor can create an IP socket")
for b in bad: print("FAIL:", b)
print("PASS: socket-activated child runs as gatetest-scanjob, sees only the allowlist, is walled from private ranges" if not bad else "FAILED")
sys.exit(1 if bad else 0)
PY'
