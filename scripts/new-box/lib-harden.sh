#!/usr/bin/env bash
# Host hardening shared by every GateTest box role (ADR-009 "Host hardening").
# Sourced by bootstrap.sh; defines functions only, runs nothing. Every function
# is idempotent and changes a file only to the content infra/ holds in git.
# REPO_ROOT (the checkout bootstrap.sh runs from) is set by the caller.

step() { printf '\n\033[1;32m> %s\033[0m\n' "$1"; }
die()  { printf '\n\033[1;31mx %s\033[0m\n' "$1" >&2; exit 1; }

# put SRC DST MODE: install a file from the checkout, creating the directory.
put() { install -D -m "$3" -o root -g root "$REPO_ROOT/$1" "$2"; }

harden_packages() {
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -y -q ufw fail2ban python3-systemd unattended-upgrades needrestart auditd \
    ca-certificates openssh-server openssl util-linux
}

harden_sysctl() {
  put infra/sysctl/99-gatetest-hardening.conf /etc/sysctl.d/99-gatetest-hardening.conf 0644
  # Ubuntu's apport writes fs.suid_dumpable=2 at boot, after sysctl.d has applied 0,
  # so the hardened value lasts only until the first reboot (measured on alecrae-1,
  # 2026-11-03). Crash reports are not used on a server box: stop it and mask it.
  if systemctl cat apport.service >/dev/null 2>&1; then
    systemctl disable --now apport.service >/dev/null 2>&1 || true
    systemctl mask apport.service >/dev/null
  fi
  sysctl --system >/dev/null
}

# Keys only, root by key only, and a lockout check before anything changes: a
# valid public key must already be installed for root.
harden_ssh() {
  local sshd_err extra="${1:-}" keyfile=/root/.ssh/authorized_keys conf=/etc/ssh/sshd_config.d/10-gatetest.conf new prev=""
  [ -s "$keyfile" ] || die "$keyfile is empty: add your key first, or password login would be switched off with no way in"
  ssh-keygen -l -f "$keyfile" >/dev/null 2>&1 || die "$keyfile holds no valid public key: refusing to switch password login off"
  [[ -z "$extra" || "$extra" =~ ^[a-z_][a-z0-9_-]*( [a-z_][a-z0-9_-]*)*$ ]] || die "SSH_EXTRA_USERS is not a list of user names"
  # Never lock out whoever is running this: the invoking login (sudo user, else
  # the logged-in user, else root) must be allowed by the AllowUsers line below.
  local who="${SUDO_USER:-}"
  [ -n "$who" ] || who="$(logname 2>/dev/null)" || who="root"
  [ -n "$who" ] || who="root"
  case " root $extra " in
    *" $who "*) ;;
    *) die "you are connected as '$who', who would not be in AllowUsers (root plus SSH_EXTRA_USERS='$extra'): add it to SSH_EXTRA_USERS or connect as root, then re-run" ;;
  esac
  install -d /etc/ssh/sshd_config.d
  new="$(mktemp)"
  { cat "$REPO_ROOT/infra/ssh/10-gatetest.conf"; printf 'AllowUsers root%s\n' "${extra:+ $extra}"; } > "$new"
  if [ -f "$conf" ]; then prev="$(mktemp)"; cp -p "$conf" "$prev"; fi
  install -m 0644 -o root -g root "$new" "$conf"
  rm -f -- "${new:?}"
  if ! sshd_err="$(sshd -t 2>&1)"; then
    printf '%s\n' "$sshd_err" >&2
    if [ -n "$prev" ]; then install -m 0644 "$prev" "$conf"; else rm -f -- "${conf:?}"; fi
    die "sshd rejected the hardened config: previous config restored, nothing reloaded"
  fi
  [ -z "$prev" ] || rm -f -- "${prev:?}"
  systemctl try-reload-or-restart ssh
}

# Addresses that fail2ban must never ban (the operator's own, e.g. a Mac behind a
# fixed address) come from /etc/gatetest/fail2ban-ignoreip on the box: one
# address or CIDR per line or space-separated. They are never read from git.
# Without it, MaxAuthTries 3 plus a client whose ssh-agent offers more than 3
# keys can ban the operator: connect with `ssh -o IdentitiesOnly=yes -i <key>`.
harden_fail2ban() {
  local f=/etc/gatetest/fail2ban-ignoreip addrs="" a
  put infra/fail2ban/10-gatetest.local /etc/fail2ban/jail.d/10-gatetest.local 0644
  if [ -r "$f" ]; then
    for a in $(sed 's/#.*//' "$f"); do
      [[ "$a" =~ ^[0-9A-Fa-f:.]+(/[0-9]{1,3})?$ ]] || die "$f: '$a' is not an address or CIDR"
      addrs="$addrs $a"
    done
  fi
  if [ -n "$addrs" ]; then
    printf '# Managed by bootstrap.sh from /etc/gatetest/fail2ban-ignoreip (not in git).\n[DEFAULT]\nignoreip = 127.0.0.1/8 ::1%s\n' "$addrs" > /etc/fail2ban/jail.d/20-gatetest-ignoreip.local
    chmod 0644 /etc/fail2ban/jail.d/20-gatetest-ignoreip.local
  else
    rm -f -- /etc/fail2ban/jail.d/20-gatetest-ignoreip.local
  fi
  systemctl enable fail2ban >/dev/null
  systemctl restart fail2ban
}

# ufw is the one firewall. Arguments are the ports to allow, e.g. 22/tcp 80/tcp.
harden_ufw() {
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  local p
  for p in "$@"; do ufw allow "$p" >/dev/null; done
  ufw --force enable >/dev/null
  ufw status verbose | sed -n '1,12p'
}

harden_updates() {
  put infra/apt/52gatetest-unattended-upgrades /etc/apt/apt.conf.d/52gatetest-unattended-upgrades 0644
  put infra/needrestart/50-gatetest.conf /etc/needrestart/conf.d/50-gatetest.conf 0644
  systemctl enable --now unattended-upgrades >/dev/null
  systemctl enable --now apt-daily.timer apt-daily-upgrade.timer >/dev/null
}

# auditd for identity, ssh, units and secrets; journald persistent and bounded.
# The only file logs are auditd's own, which it rotates (max_log_file/num_logs
# in /etc/audit/auditd.conf); Caddy and every unit log to the journal.
harden_audit() {
  put infra/auditd/gatetest.rules /etc/audit/rules.d/gatetest.rules 0640
  augenrules --load >/dev/null || echo "warning: audit rules were not loaded (kernel audit unavailable?)" >&2
  systemctl enable --now auditd >/dev/null
  put infra/journald/10-gatetest.conf /etc/systemd/journald.conf.d/10-gatetest.conf 0644
  install -d -m 2755 /var/log/journal
  systemd-tmpfiles --create --prefix /var/log/journal || echo "warning: could not create /var/log/journal" >&2
  systemctl restart systemd-journald
}

harden_all() { # ports...
  step "hardening: packages (apt)";   harden_packages
  step "hardening: kernel sysctl";    harden_sysctl
  step "hardening: SSH keys only";    harden_ssh "${SSH_EXTRA_USERS:-}"
  step "hardening: fail2ban (sshd)";  harden_fail2ban
  step "hardening: firewall (ufw)";   harden_ufw "$@"
  step "hardening: security updates"; harden_updates
  step "hardening: audit trail";      harden_audit
}
