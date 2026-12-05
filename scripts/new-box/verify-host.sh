#!/usr/bin/env bash
# verify-host.sh: assert a server's hardening controls, read-only (ADR-009
# "Host hardening"). Portable: one file, no GateTest checkout needed. Ubuntu
# 22.04, 24.04 and 26.04; anything else reports NOT CHECKED, never PASS.
#
#   verify-host.sh [--profile baseline|app|backup] [--exceptions FILE]
#
#   baseline  (default) OS controls that apply to any server: sysctl, SSH,
#             fail2ban, security updates, audit trail, firewall and listeners.
#             Nothing in it is specific to any product.
#   app       baseline + the GateTest app host (gatetest-1)
#   backup    baseline + the GateTest backup host (gatetest-backup-1)
#
# Output: one line per control, PASS / FAIL / WARN / NOT CHECKED / EXCEPTED, then
# a summary. It never prints a secret, a key, a password or an address (ports and
# interface names only). Exit 0 when nothing FAILed and no exception is stale;
# 1 otherwise; 2 for a malformed exceptions file or bad usage.
#
# Exceptions (a box that deliberately differs, e.g. authoritative DNS on 53):
#   --exceptions FILE, or /etc/verify-host/exceptions if it exists. One entry per
#   line:  control-id[:value] | reason | reviewer YYYY-MM-DD
#   e.g.   ufw.port:53/udp | authoritative DNS for the hosted zones | craig 2026-11-03
# An exact id plus, for valued controls (ufw.port, net.listener, sysctl.value),
# the exact value. No wildcards, no empty reason, no missing reviewer or date: a
# malformed line stops the run. An excepted control prints EXCEPTED (reason) and
# is counted apart from PASS; an entry that excuses nothing prints
# STALE EXCEPTION and fails the run.
#
# Internal modes, used by the tests: --parse-ufw (ufw status on stdin),
# --check-exceptions FILE, --evaluate [FILE] (raw results on stdin).
# No `pipefail` on purpose: many checks are `producer | grep -q`, and grep -q exits at
# the first match, which makes the producer die of SIGPIPE; under pipefail that turns a
# true match into a false FAIL, depending on timing. Each check judges its consumer.
set -u

VALUED_IDS="ufw.port net.listener sysctl.value"
# One definition of "private/overlay interface", shared by the ufw model (ssh.exposure)
# and the listener model (net.listener). Only interfaces that are an overlay by
# construction count: a generic tun/utun/wt tunnel can carry a public path.
PRIVATE_IFACE_RE='^(tailscale|wg|zt)[A-Za-z0-9_.-]*$'
TAB="$(printf '\t')"
RAW=""
TMPD=""

usage() { sed -n '2,31p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

# ---- result engine ----------------------------------------------------------------
# r STATUS id value text
r() { printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" >> "$RAW"; }
pass() { r PASS "$1" "${3:-}" "$2"; }
fail() { r FAIL "$1" "${3:-}" "$2"; }
warn() { r WARN "$1" "${3:-}" "$2"; }
nochk() { r "NOT CHECKED" "$1" "${3:-}" "$2"; }
have() { command -v "$1" >/dev/null 2>&1; }

# Validate an exceptions file; print normalized "id<TAB>value<TAB>reason<TAB>reviewer"
# lines on stdout. Exit 2 (after reporting every bad line) when any line is bad.
check_exceptions() {
  local file="$1" n=0 bad=0 line id reason reviewer value ident seen=""
  local id_re='^[a-z0-9_]+(\.[a-z0-9_]+)*(:[A-Za-z0-9._/:-]+)?$'
  local rev_re='^[A-Za-z0-9_.@+-]+ [0-9]{4}-[0-9]{2}-[0-9]{2}$'
  [ -r "$file" ] || { echo "verify-host: cannot read exceptions file" >&2; return 2; }
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    case "$line" in ''|'#'*|[[:space:]]*'#'*) continue ;; esac
    if [ "$(printf '%s' "$line" | tr -cd '|' | wc -c | tr -d ' ')" != 2 ]; then
      echo "verify-host: exceptions line $n: need exactly 'id | reason | reviewer YYYY-MM-DD'" >&2; bad=1; continue
    fi
    id="$(printf '%s' "$line" | cut -d'|' -f1 | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    reason="$(printf '%s' "$line" | cut -d'|' -f2 | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    reviewer="$(printf '%s' "$line" | cut -d'|' -f3 | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    case "$id" in *'*'*|*'?'*|*'['*|*']'*) echo "verify-host: exceptions line $n: wildcards are not allowed (exact id and value only)" >&2; bad=1; continue ;; esac
    if ! [[ "$id" =~ $id_re ]]; then echo "verify-host: exceptions line $n: malformed control id" >&2; bad=1; continue; fi
    ident="${id%%:*}"; value=""
    case "$id" in *:*) value="${id#*:}" ;; esac
    case " $VALUED_IDS " in
      *" $ident "*) if [ -z "$value" ]; then echo "verify-host: exceptions line $n: $ident needs an exact value (e.g. $ident:VALUE), a bare id would excuse everything" >&2; bad=1; continue; fi ;;
    esac
    if [ "${#reason}" -lt 5 ]; then echo "verify-host: exceptions line $n: a reason is mandatory" >&2; bad=1; continue; fi
    if ! [[ "$reviewer" =~ $rev_re ]]; then echo "verify-host: exceptions line $n: reviewer and date are mandatory ('name YYYY-MM-DD')" >&2; bad=1; continue; fi
    case "$seen" in *"|$id|"*) echo "verify-host: exceptions line $n: duplicate entry (one entry per control)" >&2; bad=1; continue ;; esac
    seen="$seen|$id|"
    printf '%s\t%s\t%s\t%s\n' "$ident" "$value" "$reason" "$reviewer"
  done < "$file"
  return "$bad" ; }

# Apply normalized exceptions ($1, may be empty) to raw results on stdin.
evaluate() {
  awk -F'\t' -v excfile="${1:-}" '
    BEGIN {
      ne = 0
      if (excfile != "") while ((getline l < excfile) > 0) {
        split(l, f, "\t"); ne++; eid[ne] = f[1]; ev[ne] = f[2]; er[ne] = f[3]; erev[ne] = f[4]; used[ne] = 0
      }
    }
    {
      st = $1; id = $2; val = $3; txt = $4; hit = 0
      if (st != "PASS") for (i = 1; i <= ne; i++) if (eid[i] == id && ev[i] == val) { hit = i; break }
      label = id; if (val != "") label = id ":" val
      if (hit) { used[hit] = 1; ex++; printf "EXCEPTED (%s; %s)  %s  %s\n", er[hit], erev[hit], label, txt; next }
      c[st]++
      printf "%-11s  %s  %s\n", st, label, txt
    }
    END {
      stale = 0
      for (i = 1; i <= ne; i++) if (!used[i]) {
        stale++; l = eid[i]; if (ev[i] != "") l = l ":" ev[i]
        printf "STALE EXCEPTION  %s  matches no control that needed an exception\n", l
      }
      printf "\nSUMMARY: %d PASS, %d FAIL, %d WARN, %d NOT CHECKED, %d EXCEPTED, %d STALE EXCEPTION\n", c["PASS"], c["FAIL"], c["WARN"], c["NOT CHECKED"], ex, stale
      exit (c["FAIL"] > 0 || stale > 0) ? 1 : 0
    }'
}

# ---- ufw status parsing (the interface/source model) --------------------------------
# stdin: `ufw status` text. stdout, one line per ALLOW/LIMIT rule:
#   <to> <scope>      to = port[/proto]; scope = open | iface:<name>:private |
#                     iface:<name>:public | source:restricted
# A rule is "open" when it admits any source on any interface.
parse_ufw() {
  awk -v ifre="$PRIVATE_IFACE_RE" '
    function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
    /^--/ { on = 1; next }
    !on { next }
    {
      n = split($0, p, /  +/)
      if (n < 3) next
      to = trim(p[1]); act = trim(p[2]); from = trim(p[3])
      # Inbound only: plain ALLOW/LIMIT is inbound in `ufw status`, ALLOW IN in
      # verbose output. ALLOW OUT is an egress allowlist entry and opens nothing.
      if (act !~ /^(ALLOW|LIMIT)( IN)?$/) next
      gsub(/ \(v6\)/, "", to); gsub(/ \(v6\)/, "", from)
      iface = ""
      if (match(to, / on [A-Za-z0-9_.-]+$/)) { iface = substr(to, RSTART + 4); to = substr(to, 1, RSTART - 1) }
      if (iface == "" && match(from, / on [A-Za-z0-9_.-]+$/)) { iface = substr(from, RSTART + 4); from = substr(from, 1, RSTART - 1) }
      anysrc = (from == "Anywhere" || from ~ /^0\.0\.0\.0\/0$/ || from == "::/0")
      if (iface != "") {
        priv = (iface ~ ifre) ? "private" : "public"
        if (priv == "public" && anysrc) print to, "iface:" iface ":public-open"
        else print to, "iface:" iface ":" priv
      } else if (anysrc) print to, "open"
      else print to, "source:restricted"
    }'
}

# ---- BEGIN BASELINE (generic OS controls; nothing here may name a product) ---------
bl_sysctl() {
  local pair k want got
  for pair in net.ipv4.conf.all.rp_filter=1 net.ipv4.conf.all.accept_redirects=0 net.ipv4.conf.all.send_redirects=0 \
      net.ipv4.conf.all.accept_source_route=0 net.ipv6.conf.all.accept_redirects=0 net.ipv4.tcp_syncookies=1 \
      net.ipv4.icmp_echo_ignore_broadcasts=1 kernel.kptr_restrict=2 kernel.dmesg_restrict=1 fs.suid_dumpable=0 \
      fs.protected_symlinks=1 fs.protected_hardlinks=1 kernel.unprivileged_bpf_disabled=1 kernel.randomize_va_space=2 \
      kernel.sysrq=0; do
    k="${pair%%=*}"; want="${pair#*=}"
    if ! got="$(sysctl -n "$k" 2>/dev/null)"; then nochk sysctl.value "$k is not present on this kernel" "$k"; continue; fi
    # kernel.kptr_restrict and unprivileged_bpf_disabled accept stricter values.
    case "$k" in
      kernel.unprivileged_bpf_disabled) [ "$got" != 0 ] && pass sysctl.value "$k=$got" "$k" || fail sysctl.value "$k=$got, want non-zero" "$k" ;;
      kernel.kptr_restrict|kernel.sysrq) [ "$got" -ge "$want" ] 2>/dev/null && pass sysctl.value "$k=$got" "$k" || { [ "$k" = kernel.sysrq ] && [ "$got" = 0 ] && pass sysctl.value "$k=$got" "$k" || fail sysctl.value "$k=$got, want $want" "$k"; } ;;
      # apport resets suid_dumpable to 2 at boot, after sysctl.d: say so in the FAIL.
      fs.suid_dumpable) [ "$got" = "$want" ] && pass sysctl.value "$k=$got" "$k" || fail sysctl.value "$k=$got, want $want (on Ubuntu, apport rewrites it at boot: mask apport.service and re-apply sysctl.d, as bootstrap's harden_sysctl does)" "$k" ;;
      *) [ "$got" = "$want" ] && pass sysctl.value "$k=$got" "$k" || fail sysctl.value "$k=$got, want $want" "$k" ;;
    esac
  done
}

bl_ssh() {
  local t
  if ! have sshd || [ "$(id -u)" -ne 0 ]; then nochk ssh.config "sshd -T needs root and openssh-server"; return; fi
  t="$(sshd -T 2>/dev/null)" || { nochk ssh.config "sshd -T failed"; return; }
  ssh_eval_config "$t"
}

# Judge `sshd -T` output ($1). OpenSSH 9.6 prints permitrootlogin as without-password
# for a config that says prohibit-password: both names are the same setting.
ssh_eval_config() {
  local t="$1" k v
  v="$(printf '%s\n' "$t" | awk '$1=="passwordauthentication"{print $2}')"
  [ "$v" = no ] && pass ssh.password_auth "password authentication is off" || fail ssh.password_auth "password authentication is ${v:-unknown}"
  v="$(printf '%s\n' "$t" | awk '$1=="kbdinteractiveauthentication"{print $2}')"
  [ "$v" = no ] && pass ssh.kbd_interactive "keyboard-interactive is off" || fail ssh.kbd_interactive "keyboard-interactive is ${v:-unknown}"
  v="$(printf '%s\n' "$t" | awk '$1=="permitrootlogin"{print $2}')"
  case "$v" in no|prohibit-password|without-password|forced-commands-only) pass ssh.root_login "root login: $v" ;; *) fail ssh.root_login "root login: ${v:-unknown}" ;; esac
  v="$(printf '%s\n' "$t" | awk '$1=="maxauthtries"{print $2}')"
  [ -n "$v" ] && [ "$v" -le 4 ] 2>/dev/null && pass ssh.max_auth_tries "MaxAuthTries $v" || fail ssh.max_auth_tries "MaxAuthTries ${v:-unknown}, want 4 or less"
  v="$(printf '%s\n' "$t" | awk '$1=="logingracetime"{print $2}')"
  [ -n "$v" ] && [ "$v" -le 60 ] 2>/dev/null && pass ssh.login_grace "LoginGraceTime ${v}s" || fail ssh.login_grace "LoginGraceTime ${v:-unknown}, want 60 or less"
  for k in x11forwarding allowagentforwarding allowtcpforwarding; do
    v="$(printf '%s\n' "$t" | awk -v k="$k" '$1==k{print $2}')"
    [ "$v" = no ] && pass "ssh.$k" "$k is off" || fail "ssh.$k" "$k is ${v:-unknown}"
  done
}

# SSH reachability from the firewall rules, per interface and per source.
bl_ssh_exposure() {
  local port="22" scopes line to scope open=0 priv=0 src=0 pub_iface=0
  have sshd && [ "$(id -u)" -eq 0 ] && port="$(sshd -T 2>/dev/null | awk '$1=="port"{print $2; exit}')"
  if ! have ufw || [ "$(id -u)" -ne 0 ]; then nochk ssh.exposure "needs ufw and root to read the rules"; return; fi
  if ! ufw status 2>/dev/null | head -n 1 | grep -q 'Status: active'; then nochk ssh.exposure "ufw is not active, so no rule set to evaluate"; return; fi
  scopes="$(ufw status 2>/dev/null | parse_ufw | awk -v p="$port" '{split($1, a, "/"); if (a[1] == p) print $2}')"
  if [ -z "$scopes" ]; then pass ssh.exposure "no ingress rule for port $port: not reachable"; return; fi
  while IFS= read -r scope; do
    case "$scope" in
      open) open=1 ;;
      iface:*:public-open) pub_iface=1 ;;
      iface:*:private) priv=1 ;;
      iface:*:public) src=1 ;;
      source:restricted) src=1 ;;
    esac
  done <<EOS
$scopes
EOS
  if [ "$open" = 1 ] || [ "$pub_iface" = 1 ]; then
    warn ssh.exposure "SSH is open to any source on a public interface (password login is off and fail2ban bans guessers; restrict the source or move SSH to a private interface to remove the exposure)"
  elif [ "$priv" = 1 ] || [ "$src" = 1 ]; then
    pass ssh.exposure "SSH is reachable only from a restricted source or a private/overlay interface"
  fi
}

bl_fail2ban() {
  if ! have fail2ban-client; then fail fail2ban.sshd "fail2ban is not installed"; return; fi
  if systemctl is-active --quiet fail2ban 2>/dev/null && fail2ban-client status sshd >/dev/null 2>&1; then pass fail2ban.sshd "fail2ban is active with an sshd jail"
  else fail fail2ban.sshd "fail2ban is not running with an sshd jail (or needs root to ask)"; fi
}

bl_updates() {
  local v
  if ! have apt-config; then nochk updates.unattended "no apt on this host"; return; fi
  v="$(apt-config dump 2>/dev/null | awk -F'"' '/^APT::Periodic::Unattended-Upgrade /{print $2}')"
  if [ "$v" = 1 ] && dpkg -s unattended-upgrades >/dev/null 2>&1; then pass updates.unattended "unattended security upgrades are enabled"; else fail updates.unattended "unattended security upgrades are not enabled"; fi
  if apt-config dump 2>/dev/null | grep -q -- '-security'; then pass updates.security_pocket "the security pocket is an allowed origin"; else fail updates.security_pocket "no security origin is allowed for unattended upgrades"; fi
  if [ -e /var/run/reboot-required ]; then warn updates.reboot_required "a reboot is pending to finish an update"; else pass updates.reboot_required "no reboot pending"; fi
  if have needrestart && [ "$(id -u)" -eq 0 ]; then
    if needrestart -b -r l 2>/dev/null | grep -q '^NEEDRESTART-SVC:'; then warn updates.services_restart "services run old libraries and need a restart"; else pass updates.services_restart "no service needs a restart"; fi
  else nochk updates.services_restart "needrestart is not installed or not root"; fi
}

bl_audit() {
  if systemctl is-active --quiet auditd 2>/dev/null; then
    if [ "$(id -u)" -ne 0 ]; then nochk audit.rules "auditctl needs root"
    elif auditctl -l 2>/dev/null | grep -qv '^No rules'; then pass audit.rules "auditd is running with rules loaded"
    else fail audit.rules "auditd is running with no rules"; fi
  else fail audit.rules "auditd is not running"; fi
  if [ -d /var/log/journal ] && [ -n "$(ls -A /var/log/journal 2>/dev/null)" ]; then pass audit.journal "the journal is persistent"; else fail audit.journal "the journal is not persistent (/var/log/journal missing)"; fi
}

bl_firewall() {
  local expected="$1" st to scope proto
  if ! have ufw; then nochk firewall.ufw "ufw is not installed (another firewall may be in use)"; return; fi
  if [ "$(id -u)" -ne 0 ]; then nochk firewall.ufw "needs root"; return; fi
  st="$(ufw status verbose 2>/dev/null)"
  if ! printf '%s\n' "$st" | grep -q 'Status: active'; then fail firewall.ufw "ufw is installed but not active"; return; fi
  if printf '%s\n' "$st" | grep -qE 'Default: deny \(incoming\)'; then pass firewall.default_deny "default policy denies incoming"; else fail firewall.default_deny "default policy does not deny incoming"; fi
  printf '%s\n' "$st" | parse_ufw | sort -u | while read -r to scope; do
    case "$scope" in open|iface:*:public-open) ;; *) continue ;; esac
    case " $expected " in *" ${to%%/*} "*) pass ufw.port "$to is open to the world, as this role expects" "$to" ;; *) fail ufw.port "$to is open to the world and this role does not expect it" "$to" ;; esac
  done
}

# Owner verification. A process NAME is spoofable (comm is whatever the binary is called),
# so an owner counts only when /proc/PID/exe resolves to the packaged binary and the uid
# is root (or, for networkd, the systemd-network user). ownerok=2 means the packaged
# binary was replaced by an upgrade and the daemon still runs the old one (" (deleted)"). $1 = proc root, stdin = ss lines
# (with -p); each line is echoed with a trailing ownerok=0|1|2 token when it names a pid.
annotate_owners() {
  local proc="${1:-/proc}" line name pid exe uid nuid ok allowed stale
  nuid="$(id -u systemd-network 2>/dev/null || echo -1)"
  while IFS= read -r line; do
    ok=0
    if [[ "$line" =~ users:\(\(\"([^\"]*)\",pid=([0-9]+) ]]; then
      name="${BASH_REMATCH[1]}"; pid="${BASH_REMATCH[2]}"
      exe="$(readlink "$proc/$pid/exe" 2>/dev/null)"; stale=0
      case "$exe" in *" (deleted)") exe="${exe% (deleted)}"; stale=1 ;; esac
      uid="$(awk '$1=="Uid:"{print $2; exit}' "$proc/$pid/status" 2>/dev/null)"
      case "$name" in
        tailscaled) allowed="/usr/sbin/tailscaled" ;;
        systemd-network) allowed="/usr/lib/systemd/systemd-networkd /lib/systemd/systemd-networkd" ;;
        dhclient) allowed="/usr/sbin/dhclient /sbin/dhclient" ;;
        NetworkManager) allowed="/usr/sbin/NetworkManager" ;;
        *) allowed="" ;;
      esac
      case " $allowed " in *" $exe "*) [ -n "$exe" ] && { [ "$uid" = 0 ] || { [ "$name" = systemd-network ] && [ "$uid" = "$nuid" ]; }; } && ok=$((1 + stale)) ;; esac
    fi
    printf '%s ownerok=%s\n' "$line" "$ok"
  done
}

# Judge listening sockets. stdin: `ss -H -tulpn` lines annotated by annotate_owners.
# $1 = ports a public listener may use, $2 = file with `ip -o addr` output, $3 = optional
# file of WireGuard listen ports, $4 = 1 when running as root.
#   PASS    bound only to an overlay interface (tailscale*/wg*/zt*, the address owned by it
#           per ip -o addr) or the Tailscale ULA; the DHCP client (udp 68) and tailscaled
#           (udp) when the verified owner is the packaged binary; a role-expected port
#   WARN    bound to an RFC1918 / 100.64/10 address on any other interface (NAT can map a
#           private address to the internet: confirm or except)
#   NOT CHECKED  an unexpected public udp socket when not root (owner cannot be read)
#   FAIL    everything else
# Output, one line per proto:port: STATUS<TAB>proto:port<TAB>text. No addresses printed.
classify_listeners() {
  awk -v expected="${1:-}" -v ifre="$PRIVATE_IFACE_RE" -v ipfile="${2:-}" -v wgfile="${3:-}" -v isroot="${4:-0}" '
    function priv_addr(a) {
      if (a ~ /^10\./ || a ~ /^192\.168\./ || a ~ /^172\.(1[6-9]|2[0-9]|3[01])\./) return 1
      if (a ~ /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./) return 1
      return 0
    }
    BEGIN {
      if (ipfile != "") while ((getline l < ipfile) > 0) { n = split(l, f, " "); if (n >= 4) { a = f[4]; sub(/\/.*/, "", a); ifc[tolower(a)] = f[2] } }
      if (wgfile != "") while ((getline w < wgfile) > 0) if (w != "") wg[w] = 1
      m = split(expected, ex, " "); for (i = 1; i <= m; i++) exp_[ex[i]] = 1
    }
    {
      proto = $1; loc = $5
      if (proto != "tcp" && proto != "udp") next
      c = match(loc, /:[0-9]+$/); if (!c) next
      port = substr(loc, RSTART + 1); addr = substr(loc, 1, RSTART - 1)
      gsub(/[\[\]]/, "", addr); addr = tolower(addr)
      if (match(addr, /%.*$/)) addr = substr(addr, 1, RSTART - 1)
      if (addr ~ /^::ffff:[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) addr = substr(addr, 8)
      if (addr ~ /^127\./ || addr == "::1") next
      owner = ""; if (match($0, /users:\(\("[^"]*"/)) owner = substr($0, RSTART + 9, RLENGTH - 10)
      ownerok = ($0 ~ /ownerok=[12]$/); stale = ($0 ~ /ownerok=2$/)
      key = proto ":" port; seen[key] = 1
      wild = (addr == "*" || addr == "::" || addr ~ /^0+(\.0+)+$/)
      iface = ifc[addr]
      if (!wild && iface != "" && iface ~ ifre) { pif[key] = iface; next }
      if (!wild && addr ~ /^fd7a:115c:a1e0:/) { pif[key] = "tailscale ULA range"; next }
      if (!wild && priv_addr(addr)) { warn[key] = (iface != "") ? iface : "an unmapped interface"; next }
      if (proto == "tcp" || (port in exp_)) { pub[key] = 1; next }
      if (!isroot) { nc[key] = 1; next }
      if (port == "68" && (owner == "systemd-network" || owner == "dhclient" || owner == "NetworkManager") && ownerok) { if (stale) rp[key] = owner; else ok[key] = "the DHCP client socket (" owner "), not a service"; next }
      if (owner == "tailscaled" && ownerok) { if (stale) rp[key] = owner; else ok[key] = "the overlay transport (" owner "), not a service"; next }
      if (owner == "" && (port in wg)) { ok[key] = "a WireGuard interface listen port, not a service"; next }
      pub[key] = 1
    }
    END {
      for (k in seen) {
        split(k, kp, ":"); port = kp[2]; proto = kp[1]
        if (k in pub) {
          if (port in exp_) printf "PASS\t%s\t%s %s listens publicly, as this role expects\n", k, proto, port
          else printf "FAIL\t%s\t%s %s listens on a non-loopback address and this role does not expect it\n", k, proto, port
        } else if (k in nc) printf "NOT CHECKED\t%s\t%s %s: run as root to judge socket owners\n", k, proto, port
        else if (k in warn) printf "WARN\t%s\t%s %s listens on a private address (%s); reachable from the internet if NAT-mapped: confirm or add an exception\n", k, proto, port, warn[k]
        else if (k in rp) printf "WARN\t%s\t%s %s: restart pending after upgrade (%s)\n", k, proto, port, rp[k]
        else if (k in ok) printf "PASS\t%s\t%s %s is %s\n", k, proto, port, ok[k]
        else printf "PASS\t%s\t%s %s listens only on a private/overlay interface (%s)\n", k, proto, port, pif[k]
      }
    }' | sort -u
}

bl_listeners() {
  local expected="$1" ip wg status value text root=0
  if ! have ss; then nochk net.listener "ss is not available"; return; fi
  [ "$(id -u)" -eq 0 ] && root=1
  ip="$TMPD/ipaddr"; wg="$TMPD/wgports"; : > "$ip"; : > "$wg"
  have ip && ip -o addr 2>/dev/null > "$ip"
  if have wg && [ "$root" = 1 ]; then wg show all listen-port 2>/dev/null | awk '{print $NF}' > "$wg"; fi
  ss -H -tulpn 2>/dev/null | annotate_owners /proc | classify_listeners "$expected" "$ip" "$wg" "$root" \
    | while IFS="$TAB" read -r status value text; do r "$status" net.listener "$value" "$text"; done
}

bl_accounts() {
  local u
  u="$(awk -F: '$3==0{print $1}' /etc/passwd | grep -vx root | head -n 1)"
  [ -z "$u" ] && pass accounts.uid0 "only root has UID 0" || fail accounts.uid0 "another account has UID 0"
  if [ "$(id -u)" -eq 0 ]; then
    [ -z "$(awk -F: '$2==""{print $1}' /etc/shadow)" ] && pass accounts.empty_password "no account has an empty password" || fail accounts.empty_password "an account has an empty password"
  else nochk accounts.empty_password "needs root to read /etc/shadow"; fi
}

profile_baseline() { # open-port list
  local ports="${1:-22 80 443}"
  [ -r /etc/os-release ] && . /etc/os-release
  case "${ID:-}:${VERSION_ID:-}" in
    ubuntu:22.04|ubuntu:24.04|ubuntu:26.04) pass os.supported "Ubuntu ${VERSION_ID}" ;;
    *) nochk os.supported "only Ubuntu 22.04, 24.04 and 26.04 are covered (found ${ID:-unknown} ${VERSION_ID:-})" ;;
  esac
  bl_sysctl; bl_ssh; bl_ssh_exposure; bl_fail2ban; bl_updates; bl_audit
  bl_firewall "$ports"; bl_listeners "$ports"; bl_accounts
}
# ---- END BASELINE ------------------------------------------------------------------

# ---- GateTest roles ----------------------------------------------------------------
score_of() { systemd-analyze security --no-pager "$1" 2>/dev/null | sed -n 's/.*[Oo]verall exposure level for [^:]*: \([0-9.]*\).*/\1/p' | head -n 1; }

unit_score() { # unit max
  local s; s="$(score_of "$1")"
  if [ -z "$s" ]; then nochk unit.exposure "systemd-analyze security gave no score" "$1"; return; fi
  if awk -v s="$s" -v m="$2" 'BEGIN{exit !(s<=m)}'; then pass unit.exposure "$1 exposure $s (limit $2)" "$1"; else fail unit.exposure "$1 exposure $s is above $2" "$1"; fi
}

unit_prop() { systemctl show -p "$2" --value "$1" 2>/dev/null; }

gt_units() {
  local u p want
  for u in gatetest-web gatetest-pull-deploy gatetest-tick gatetest-watches gatetest-estate-sweep gatetest-self-scan gatetest-secrets-apply gatetest-db-backup gatetest-db-verify; do
    if ! systemctl cat "$u.service" >/dev/null 2>&1; then fail unit.installed "$u.service is not installed" "$u"; continue; fi
    [ "$(unit_prop "$u.service" User)" != "" ] && [ "$(unit_prop "$u.service" User)" != root ] && pass unit.user "$u runs as $(unit_prop "$u.service" User)" "$u" || fail unit.user "$u runs as root" "$u"
    for p in NoNewPrivileges=yes ProtectSystem=strict ProtectHome=yes PrivateTmp=yes PrivateDevices=yes ProtectKernelTunables=yes \
        ProtectKernelModules=yes ProtectKernelLogs=yes ProtectControlGroups=yes ProtectClock=yes ProtectHostname=yes \
        RestrictSUIDSGID=yes RestrictRealtime=yes LockPersonality=yes SystemCallArchitectures=native; do
      want="${p#*=}"
      [ "$(unit_prop "$u.service" "${p%%=*}")" = "$want" ] || fail unit.sandbox "$u: ${p%%=*} is not $want" "$u:${p%%=*}"
    done
    [ -n "$(unit_prop "$u.service" CapabilityBoundingSet | tr -d ' ')" ] && fail unit.caps "$u keeps capabilities" "$u" || pass unit.caps "$u has an empty capability bounding set" "$u"
    [ "$(unit_prop "$u.service" MemoryMax)" != infinity ] && pass unit.memory "$u has a MemoryMax" "$u" || fail unit.memory "$u has no MemoryMax" "$u"
  done
  unit_score gatetest-web.service 3.0
  for u in gatetest-pull-deploy gatetest-tick gatetest-watches gatetest-estate-sweep gatetest-secrets-apply gatetest-db-backup gatetest-db-verify; do unit_score "$u.service" 4.5; done
  [ "$(unit_prop gatetest-web.service MemoryDenyWriteExecute)" = no ] && pass unit.mdwe "web unit leaves MemoryDenyWriteExecute off (V8 needs a JIT)" || fail unit.mdwe "web unit sets MemoryDenyWriteExecute, which V8 cannot run under"
}

gt_polkit() {
  if ! have pkcheck || [ "$(id -u)" -ne 0 ] || ! id gatetest >/dev/null 2>&1; then nochk polkit.restart "needs pkcheck, root and the gatetest user"; return; fi
  # pkcheck only accepts --detail from a trusted caller, so ask as root about the
  # pid of a process that really runs as gatetest.
  local pid ok_web=1 ok_ssh=1
  runuser -u gatetest -- sleep 20 &
  sleep 1
  pid="$(pgrep -u gatetest -n sleep)"
  if [ -z "$pid" ]; then nochk polkit.restart "could not start a probe process as gatetest"; return; fi
  pkcheck --action-id org.freedesktop.systemd1.manage-units --process "$pid" --detail unit gatetest-web.service --detail verb restart >/dev/null 2>&1 && ok_web=0
  pkcheck --action-id org.freedesktop.systemd1.manage-units --process "$pid" --detail unit ssh.service --detail verb restart >/dev/null 2>&1 && ok_ssh=0
  kill "$pid"
  if [ "$ok_web" = 0 ]; then pass polkit.restart "gatetest may restart gatetest-web"; else fail polkit.restart "gatetest may not restart gatetest-web"; fi
  if [ "$ok_ssh" = 0 ]; then fail polkit.scope "gatetest may restart ssh.service: the rule is too wide"; else pass polkit.scope "gatetest may not restart any other unit"; fi
}

gt_postgres() {
  local ps="runuser -u postgres -- psql -X -tA"
  if [ "$(id -u)" -ne 0 ] || ! have psql; then nochk postgres.config "needs root and psql"; return; fi
  [ "$($ps -c 'show password_encryption' 2>/dev/null)" = scram-sha-256 ] && pass postgres.scram "password_encryption is scram-sha-256" || fail postgres.scram "password_encryption is not scram-sha-256"
  [ "$($ps -c 'show listen_addresses' 2>/dev/null)" = 127.0.0.1 ] && pass postgres.listen "PostgreSQL listens on loopback only" || fail postgres.listen "listen_addresses is not loopback only"
  [ "$($ps -c 'show log_connections' 2>/dev/null)" = on ] && pass postgres.log_connections "connections are logged" || fail postgres.log_connections "log_connections is off"
  [ "$($ps -c "select rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls from pg_roles where rolname='gatetest'" 2>/dev/null)" = f ] && pass postgres.role_least "the app role has no elevated attribute" || fail postgres.role_least "the app role is missing or has an elevated attribute"
  [ "$($ps -c "select count(*) from pg_authid where rolname='gatetest' and rolpassword is not null" 2>/dev/null)" = 0 ] && pass postgres.no_password "the app role has no password (peer auth)" || fail postgres.no_password "the app role has a password"
  grep -vE '^[[:space:]]*(#|$)' /etc/postgresql/17/main/pg_hba.conf 2>/dev/null | grep -qE '(^|[[:space:]])(trust|md5|password)([[:space:]]|$)' && fail postgres.hba "pg_hba.conf allows trust, md5 or plain password" || pass postgres.hba "pg_hba.conf allows only peer and scram"
  [ "$(runuser -u gatetest -- psql -X -tA -d gatetest -h /var/run/postgresql -c 'select current_user' 2>/dev/null)" = gatetest ] && pass postgres.socket "the app user connects over the unix socket by peer auth" || fail postgres.socket "the app user cannot connect over the unix socket"
}

gt_app() {
  local owner mode
  id gatetest >/dev/null 2>&1 && [ "$(getent passwd gatetest | cut -d: -f7)" = /usr/sbin/nologin ] && pass app.user "gatetest exists with no login shell" || fail app.user "gatetest user missing or has a login shell"
  id -nG gatetest 2>/dev/null | tr ' ' '\n' | grep -qxE 'sudo|admin|root' && fail app.sudo "gatetest is in a privileged group" || pass app.sudo "gatetest is in no privileged group"
  grep -rqs 'gatetest' /etc/sudoers /etc/sudoers.d 2>/dev/null && fail app.sudoers "a sudoers entry names gatetest" || pass app.sudoers "no sudoers entry names gatetest"
  mode="$(stat -c '%a %U' /opt/gatetest/website/.env.local 2>/dev/null)"; [ "$mode" = "600 gatetest" ] && pass app.env_file "the env file is 600 and owned by gatetest" || fail app.env_file "the env file is not 600 gatetest"
  mode="$(stat -c '%a %U %G' /etc/gatetest 2>/dev/null)"; [ "$mode" = "750 root gatetest" ] && pass app.etc_dir "/etc/gatetest is 750 root:gatetest" || fail app.etc_dir "/etc/gatetest is not 750 root:gatetest"
  mode="$(stat -c '%a %U' /var/lib/gatetest 2>/dev/null)"; [ "$mode" = "700 gatetest" ] && pass app.state_dir "/var/lib/gatetest is 700 gatetest" || fail app.state_dir "/var/lib/gatetest is not 700 gatetest"
  [ -e /var/lib/gatetest/unit-env ] && { owner="$(stat -c '%U' /var/lib/gatetest/unit-env)"; [ "$owner" = gatetest ] && pass app.vault_dir "the vault directory is owned by gatetest" || fail app.vault_dir "the vault directory is owned by $owner"; }
  [ "$(swapon --show=NAME --noheadings 2>/dev/null | head -n 1)" != "" ] && pass app.swap "swap is active" || fail app.swap "no swap: next build can be killed on 4 GB"
  [ "$(sysctl -n vm.swappiness 2>/dev/null)" = 10 ] && pass app.swappiness "vm.swappiness is 10" || fail app.swappiness "vm.swappiness is not 10"
  have bun && fail app.no_bun "bun is installed; the app is Node-only" || pass app.no_bun "bun is not installed"
  [ "$(/usr/local/bin/node --version 2>/dev/null)" != "" ] && pass app.node "node is installed under /usr/local/bin ($(/usr/local/bin/node --version))" || fail app.node "node is missing"
  [ "$(stat -c '%U' "$(readlink -f /usr/local/bin/node 2>/dev/null)" 2>/dev/null)" = root ] && pass app.node_owner "the node binary is root-owned" || fail app.node_owner "the node binary is not root-owned or missing"
  grep -rhv '^#' /etc/apt/sources.list.d/ /etc/apt/sources.list 2>/dev/null | grep -E '^(deb|URIs)' | grep -qE '(^|[^[:alnum:]])bun([^[:alnum:]]|$)|nodesource|ppa\.launchpad' && fail app.apt_sources "an unexpected third-party apt source is configured" || pass app.apt_sources "apt sources are Ubuntu and the Caddy repo only"
  if have caddy; then
    # The Caddyfile reads its two values from the unit drop-in bootstrap wrote.
    local cenv="/etc/systemd/system/caddy.service.d/10-gatetest.conf" ae sh
    ae="$(sed -n 's/^Environment=ACME_EMAIL=//p' "$cenv" 2>/dev/null)"; sh="$(sed -n 's/^Environment=SITE_HOST=//p' "$cenv" 2>/dev/null)"
    if [ -z "$ae" ] || [ -z "$sh" ]; then nochk caddy.valid "no ACME_EMAIL/SITE_HOST drop-in to validate with"
    elif ACME_EMAIL="$ae" SITE_HOST="$sh" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then pass caddy.valid "the Caddyfile validates"
    else fail caddy.valid "the Caddyfile does not validate"; fi
    grep -qE '^[[:space:]]*admin off' /etc/caddy/Caddyfile && pass caddy.admin "the Caddy admin API is off" || fail caddy.admin "the Caddy admin API is not off"
    grep -qE 'protocols tls1\.2 tls1\.3' /etc/caddy/Caddyfile && pass caddy.tls "TLS 1.2 is the floor" || fail caddy.tls "TLS versions are not pinned"
    grep -q 'request_body' /etc/caddy/Caddyfile && pass caddy.body_limit "request bodies are limited" || fail caddy.body_limit "no request body limit"
    awk '!/^[[:space:]]*#/ && /Strict-Transport-Security/{f=1} END{exit f}' /etc/caddy/Caddyfile && pass caddy.hsts_single "HSTS has one definition (the app's), not Caddy's" || fail caddy.hsts_single "Caddy sets HSTS and would override the app's"
  else fail caddy.installed "caddy is not installed"; fi
  gt_units; gt_polkit; gt_postgres
  [ -f /etc/audit/rules.d/gatetest.rules ] && pass audit.gatetest_rules "the GateTest audit rules are installed" || fail audit.gatetest_rules "the GateTest audit rules are missing"
  [ -s /var/lib/gatetest-backup/.ssh/id_ed25519 ] && pass backup.push_key "the off-box push key exists" || fail backup.push_key "no off-box push key"
  # The push must authenticate with an explicit identity and known_hosts (OpenSSH reads ~/.ssh from the
  # passwd home of postgres, not $HOME, so an installed script without them cannot find either).
  local sd=/var/lib/gatetest-backup
  [ "$(stat -c '%a %U' "$sd/.ssh/id_ed25519" 2>/dev/null)" = "600 postgres" ] && pass backup.push_key_perms "the push key is 0600 and owned by postgres" || fail backup.push_key_perms "the push key is not 0600 postgres"
  [ -s "$sd/.ssh/known_hosts" ] && [ "$(stat -c '%U' "$sd/.ssh/known_hosts" 2>/dev/null)" = postgres ] && pass backup.known_hosts "the backup server's host key is enrolled for postgres" || nochk backup.known_hosts "no backup server host key enrolled: run gatetest-offbox-enroll"
  grep -q 'IdentitiesOnly=yes' /usr/local/sbin/gatetest-db-backup.sh 2>/dev/null && grep -q 'UserKnownHostsFile=' /usr/local/sbin/gatetest-db-backup.sh 2>/dev/null && grep -q 'StrictHostKeyChecking=yes' /usr/local/sbin/gatetest-db-backup.sh 2>/dev/null && pass backup.push_identity "the installed backup script names its push key and known_hosts" || fail backup.push_identity "the installed backup script does not name its push key and known_hosts: the push cannot authenticate"
  [ -r /var/backups/gatetest/OFFBOX_STATE ] && case "$(cut -d' ' -f1 /var/backups/gatetest/OFFBOX_STATE)" in ok) pass backup.offbox "the last off-box push was verified" ;; failed) fail backup.offbox "the last off-box push failed" ;; *) nochk backup.offbox "no off-box copy is configured yet" ;; esac || nochk backup.offbox "no backup has run yet"
}

gt_backup() {
  local f=/etc/ssh/gatetest-backup.authorized_keys base=/var/lib/gatetest-backup
  id gatetest-backup >/dev/null 2>&1 && pass backup.user "the gatetest-backup user exists" || fail backup.user "the gatetest-backup user is missing"
  if [ -r "$f" ]; then
    [ "$(grep -c . "$f")" = 1 ] && grep -qE '^restrict,command="/usr/local/sbin/gatetest-backup-receive" ssh-ed25519 ' "$f" && pass backup.forced_command "the key is restricted to the receive command" || fail backup.forced_command "the authorized key is not 'restrict,command=receive'"
    [ "$(stat -c '%U' "$f")" = root ] && pass backup.key_owner "the key file is root-owned (the user cannot edit its own command)" || fail backup.key_owner "the key file is not root-owned"
  else fail backup.forced_command "the backup key file is missing"; fi
  sshd -T -C user=gatetest-backup,host=x,addr=127.0.0.1 2>/dev/null | grep -q '^authorizedkeysfile /etc/ssh/gatetest-backup.authorized_keys' && pass backup.ssh_match "sshd points gatetest-backup at the root-owned key file" || fail backup.ssh_match "sshd does not use the root-owned key file for gatetest-backup"
  [ "$(stat -c '%a %U %G' "$base/vault" 2>/dev/null)" = "750 root gatetest-backup" ] && pass backup.vault_perms "the vault is root-owned, read-only to the receiver" || fail backup.vault_perms "the vault is not 750 root:gatetest-backup"
  [ "$(stat -c '%a %U' "$base/inbox" 2>/dev/null)" = "700 gatetest-backup" ] && pass backup.inbox_perms "the inbox is the receiver's only writable place" || fail backup.inbox_perms "the inbox permissions are wrong"
  if ls "$base/vault"/gatetest-*.dump.gz.gpg >/dev/null 2>&1; then
    lsattr "$base/vault"/gatetest-*.dump.gz.gpg 2>/dev/null | awk '{ if ($1 !~ /i/) bad=1 } END{exit bad}' && pass backup.immutable "sealed dumps are immutable" || fail backup.immutable "a sealed dump is not immutable"
  else nochk backup.immutable "no dump has been received yet"; fi
  systemctl is-active --quiet gatetest-backup-ingest.path && systemctl is-enabled --quiet gatetest-backup-ingest.timer && pass backup.ingest "the sealer and the age-based pruner are scheduled" || fail backup.ingest "the sealer or pruner is not active"
  grep -q '^RECIPIENT_FPR=[0-9A-F]\{40\}$' /etc/gatetest-backup/backup.conf 2>/dev/null && pass backup.recipient "only dumps encrypted to the configured recipient are sealed" || fail backup.recipient "no recipient fingerprint is configured"
  for p in node caddy postgres psql; do have "$p" && fail backup.minimal "$p is installed on a box that must hold nothing else" "$p" || pass backup.minimal "$p is not installed" "$p"; done
  [ -d /opt/gatetest ] && fail backup.no_app "/opt/gatetest exists on the backup box" || pass backup.no_app "no application is installed"
  local used; used="$(df --output=pcent "$base" 2>/dev/null | tail -n 1 | tr -d ' %')"
  if [ -z "$used" ]; then nochk backup.disk "could not read disk usage"
  elif [ "$used" -lt 80 ]; then pass backup.disk "disk is ${used}% full (puts are refused at 80%)"
  else warn backup.disk "disk is ${used}% full: new backups are being refused"; fi
  unit_score gatetest-backup-ingest.service 4.5
}

# ---- main ------------------------------------------------------------------------------
main() {
  local profile="baseline" exc=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --profile) profile="${2:-}"; shift 2 ;;
      --exceptions) exc="${2:-}"; shift 2 ;;
      --parse-ufw) parse_ufw; return 0 ;;
      --eval-sshd) TMPD="$(mktemp -d)"; trap 'rm -rf -- "${TMPD:?}"' EXIT; RAW="$TMPD/raw"; : > "$RAW"; ssh_eval_config "$(cat)"; evaluate "" < "$RAW"; return $? ;;
      --classify-listeners) annotate_owners "${6:-/proc}" | classify_listeners "${2:-}" "${3:-}" "${4:-}" "${5:-0}"; return 0 ;;
      --check-exceptions) check_exceptions "${2:-}"; return $? ;;
      --evaluate) shift; TMPD="$(mktemp -d)"; trap 'rm -rf -- "${TMPD:?}"' EXIT
        if [ -n "${1:-}" ]; then check_exceptions "$1" > "$TMPD/exc" || return 2; evaluate "$TMPD/exc"; else evaluate ""; fi; return $? ;;
      -h|--help) usage ;;
      *) echo "verify-host: unknown argument" >&2; usage ;;
    esac
  done
  case "$profile" in baseline|app|backup) ;; *) echo "verify-host: --profile must be baseline, app or backup" >&2; exit 2 ;; esac
  [ -n "$exc" ] || { [ -r /etc/verify-host/exceptions ] && exc=/etc/verify-host/exceptions; }
  TMPD="$(mktemp -d)"; trap 'rm -rf -- "${TMPD:?}"' EXIT
  RAW="$TMPD/raw"; : > "$RAW"
  : > "$TMPD/exc"
  if [ -n "$exc" ]; then check_exceptions "$exc" > "$TMPD/exc" || { echo "verify-host: exceptions file is malformed: refusing to run" >&2; exit 2; }; fi
  echo "verify-host: profile $profile, $(grep -c . "$TMPD/exc" | tr -d ' ') exception(s) loaded"
  [ "$(id -u)" -eq 0 ] || echo "verify-host: not root: socket owners cannot be read, so owner-dependent net.listener results are NOT CHECKED"
  case "$profile" in
    baseline) profile_baseline "22 80 443" ;;
    app) profile_baseline "22 80 443"; gt_app ;;
    backup) profile_baseline "22"; gt_backup ;;
  esac
  evaluate "$TMPD/exc" < "$RAW"
}
main "$@"
