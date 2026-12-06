#!/bin/sh
# Ayana installer for Linux: install, update or remove Ayana on a server.
#
#   curl -fsSL https://raw.githubusercontent.com/YCR17/Ayana/main/install.sh | sh
#
# With options (everything after `sh -s --` goes to the installer; --help lists them):
#
#   curl -fsSL https://raw.githubusercontent.com/YCR17/Ayana/main/install.sh | sh -s -- --acme-email you@example.com
#
# Ayana has no prebuilt releases yet, so this builds it from source, in one of two ways:
#
#   native (default)  The engine and the dashboard run as systemd services under their own
#                     "ayana" system user, with the data in /var/lib/ayana. Go and Node.js are
#                     set up for the build inside the install folder (/opt/ayana).
#   docker            The repository's docker-compose.yml, with the ports published on this host.
#
# Run it again to update: it keeps the settings of the last run (/etc/ayana/install.conf).
# `--uninstall` removes Ayana and keeps its data; `--uninstall --purge` deletes the data too.
#
# Nothing runs until the last line calls main, so a download cut short does nothing.

# ---------------------------------------------------------------------------------------
# Output
# ---------------------------------------------------------------------------------------

setup_colors() {
	if [ -t 1 ] && [ -z "${NO_COLOR-}" ]; then
		BOLD=$(printf '\033[1m') DIM=$(printf '\033[2m') RED=$(printf '\033[31m')
		GREEN=$(printf '\033[32m') YELLOW=$(printf '\033[33m') RESET=$(printf '\033[0m')
	else
		BOLD='' DIM='' RED='' GREEN='' YELLOW='' RESET=''
	fi
}

step() {
	STEP_N=$((STEP_N + 1))
	CURRENT_STEP=$1
	printf '\n%s==> %s. %s%s\n' "$BOLD" "$STEP_N" "$1" "$RESET"
}

info() {
	for line in "$@"; do printf '    %s\n' "$line"; done
}

ok() {
	printf '    %sok%s  %s\n' "$GREEN" "$RESET" "$1"
}

warn() {
	printf '    %swarning:%s %s\n' "$YELLOW" "$RESET" "$1" >&2
	shift
	for line in "$@"; do printf '             %s\n' "$line" >&2; done
}

die() {
	DIED=1
	printf '\n%sError:%s %s\n' "$RED$BOLD" "$RESET" "$1" >&2
	shift
	for line in "$@"; do printf '       %s\n' "$line" >&2; done
	exit 1
}

# Runs on every exit. A failed command (set -e) lands here without a message of its own.
on_exit() {
	code=$?
	if [ -n "${TMP_DIR-}" ]; then rm -rf "$TMP_DIR"; fi
	if [ "$code" -ne 0 ] && [ "${DIED-0}" = 0 ]; then
		printf '\n%sError:%s the installer stopped during "%s" (exit code %s).\n' "$RED$BOLD" "$RESET" "${CURRENT_STEP-starting}" "$code" >&2
		printf '       The output above shows what went wrong. Running the installer again is safe:\n' >&2
		printf '       it picks up where it stopped.\n' >&2
	fi
}

usage() {
	cat <<EOF
Install, update or remove Ayana on a Linux server (amd64 or arm64).

  curl -fsSL $INSTALL_URL | sh
  curl -fsSL $INSTALL_URL | sh -s -- [options]

Ayana has no prebuilt releases yet, so this builds it from source on this server.

How to run it
  --mode native|docker    native (default): the engine and the dashboard as systemd services,
                          run by the "ayana" user, data in /var/lib/ayana.
                          docker: the repository's docker-compose.yml, ports published here.
  --ref NAME              branch, tag or full commit hash to install (default: main)
  --branch NAME           same as --ref
  --repo URL              Git repository (default: $REPO_DEFAULT)
  --dir PATH              install folder: source, build tools, dashboard (default: /opt/ayana)
  --data-dir PATH         native mode: database, certificates, local CA (default: /var/lib/ayana)

Network
  --http-port N           where visitors connect over HTTP (default: 80)
  --acme-email EMAIL      email for the Let's Encrypt / ZeroSSL account; turns on HTTPS
  --https                 HTTPS with automatic certificates (works without an email too)
  --https-port N          where visitors connect over HTTPS and HTTP/3 (default: 443)
  --no-https              plain HTTP only (the default), e.g. behind a proxy that does HTTPS
  --api-port N            the dashboard API, on 127.0.0.1 only (default: 9090)
  --dashboard-port N      the dashboard (default: 3000)
  --dashboard-bind ADDR   where the dashboard listens (default: 0.0.0.0, every address;
                          127.0.0.1 keeps it to this machine, reach it over an SSH tunnel)
  --no-dashboard          the engine only (--dashboard brings it back)
  --public-ip LIST        this server's public address(es), comma-separated, for the DNS
                          records the dashboard shows (default: the engine finds them)
  --trusted-proxies LIST  proxies whose X-Forwarded-* and CF-* headers are believed
                          (default: 127.0.0.0/8,::1)
  --demo, --no-demo       sample backends and sample sites in an empty database

Updating and removing
  (run it again)          update to the newest commit of --ref, keeping your settings
  --rebuild               build again even when nothing changed
  --uninstall             remove Ayana but keep its data and settings
  --purge                 with --uninstall: also delete the data, settings and the ayana user
  -y, --yes               don't ask before deleting (needed for --purge without a terminal)
  -h, --help              this help

Each option can also be set as an environment variable for sh:
  curl -fsSL $INSTALL_URL | AYANA_MODE=docker sh

  AYANA_MODE  AYANA_REF  AYANA_REPO  AYANA_DIR  AYANA_DATA_DIR  AYANA_HTTP_PORT
  AYANA_TLS (on|off)  AYANA_HTTPS_PORT  AYANA_ACME_EMAIL  AYANA_API_PORT
  AYANA_DASHBOARD (yes|no)  AYANA_DASHBOARD_PORT  AYANA_DASHBOARD_BIND
  AYANA_PUBLIC_IP  AYANA_TRUSTED_PROXIES  AYANA_DEMO (true|false)

Options win over variables, and both win over the last run's settings ($CONF_FILE).
EOF
}

# ---------------------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------------------

have() {
	command -v "$1" >/dev/null 2>&1
}

# Like have, but with root's PATH (useradd, ss and friends live in sbin on some systems).
have_root() {
	as_root sh -c 'command -v "$1"' sh "$1" >/dev/null 2>&1
}

as_root() {
	if [ "$IS_ROOT" = 1 ]; then
		"$@"
	else
		sudo "$@"
	fi
}

# Is the dotted version $1 at least $2? (1.26.2 >= 1.26, 22.14.0 >= 22.14.0)
version_ge() {
	va=$1 vb=$2
	while [ -n "$va$vb" ]; do
		pa=${va%%.*} pb=${vb%%.*}
		case $va in *.*) va=${va#*.} ;; *) va='' ;; esac
		case $vb in *.*) vb=${vb#*.} ;; *) vb='' ;; esac
		pa=${pa%%[!0-9]*} pb=${pb%%[!0-9]*}
		pa=${pa:-0} pb=${pb:-0}
		if [ "$pa" -gt "$pb" ]; then return 0; fi
		if [ "$pa" -lt "$pb" ]; then return 1; fi
	done
	return 0
}

shell_quote() {
	printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

download() {
	if ! curl -fsSL --retry 3 --connect-timeout 20 -o "$2" "$1"; then
		die "Could not download $1" \
			"Check this server's internet connection and DNS, then run the installer again."
	fi
}

check_sha256() {
	got=$(sha256sum "$1" | awk '{ print $1 }')
	if [ "$got" != "$2" ]; then
		die "The checksum of $(basename "$1") is wrong." \
			"expected $2" \
			"got      $got" \
			"The download was damaged or changed on the way. Run the installer again."
	fi
}

# Installs $1 at $2 with mode $3 when the content differs; PUT_CHANGED says whether it did.
put_file() {
	PUT_CHANGED=0
	if as_root test -f "$2" && as_root cmp -s "$1" "$2"; then
		return 0
	fi
	as_root install -m "$3" "$1" "$2"
	PUT_CHANGED=1
}

ask_yes() {
	if [ "$ASSUME_YES" = 1 ]; then
		return 0
	fi
	if ! (: </dev/tty) 2>/dev/null; then
		die "$1" "There is no terminal to ask in. Add --yes to confirm."
	fi
	printf '%s [y/N] ' "$1" >/dev/tty
	answer=''
	read -r answer </dev/tty || answer=''
	case $answer in
		y | Y | yes | YES | Yes) return 0 ;;
		*) return 1 ;;
	esac
}

# The address people reach this server on, for the URLs in the summary.
server_address() {
	if [ -n "$PUBLIC_IP" ]; then
		printf '%s' "${PUBLIC_IP%%,*}"
		return 0
	fi
	addr=''
	if have ip; then
		addr=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit } }')
	fi
	if [ -z "$addr" ] && have hostname; then
		addr=$(hostname -I 2>/dev/null | awk '{ print $1 }')
	fi
	printf '%s' "${addr:-SERVER-ADDRESS}"
}

url_host() {
	case $1 in
		*:*) printf '[%s]' "$1" ;;
		*) printf '%s' "$1" ;;
	esac
}

# ---------------------------------------------------------------------------------------
# Options
# ---------------------------------------------------------------------------------------

need_value() {
	if [ $# -lt 2 ]; then
		die "$1 needs a value." "Run with --help to see every option."
	fi
	case $2 in
		--*) die "$1 needs a value, not $2." "Run with --help to see every option." ;;
	esac
}

parse_args() {
	ACTION=install PURGE=0 ASSUME_YES=0 REBUILD=0
	while [ $# -gt 0 ]; do
		case $1 in
			--*=*)
				opt_name=${1%%=*} opt_value=${1#*=}
				shift
				set -- "$opt_name" "$opt_value" "$@"
				continue
				;;
			--mode) need_value "$@"; ARG_MODE=$2; shift ;;
			--ref | --branch) need_value "$@"; ARG_REF=$2; shift ;;
			--repo) need_value "$@"; ARG_REPO=$2; shift ;;
			--dir) need_value "$@"; ARG_DIR=$2; shift ;;
			--data-dir) need_value "$@"; ARG_DATA_DIR=$2; shift ;;
			--http-port) need_value "$@"; ARG_HTTP_PORT=$2; shift ;;
			--https-port) need_value "$@"; ARG_HTTPS_PORT=$2; shift ;;
			--acme-email) need_value "$@"; ARG_ACME_EMAIL=$2; shift ;;
			--api-port) need_value "$@"; ARG_API_PORT=$2; shift ;;
			--dashboard-port) need_value "$@"; ARG_DASHBOARD_PORT=$2; shift ;;
			--dashboard-bind) need_value "$@"; ARG_DASHBOARD_BIND=$2; shift ;;
			--public-ip) need_value "$@"; ARG_PUBLIC_IP=$2; shift ;;
			--trusted-proxies) need_value "$@"; ARG_TRUSTED_PROXIES=$2; shift ;;
			--https) ARG_TLS=on ;;
			--no-https) ARG_TLS=off ;;
			--dashboard) ARG_DASHBOARD=yes ;;
			--no-dashboard) ARG_DASHBOARD=no ;;
			--demo) ARG_DEMO=true ;;
			--no-demo) ARG_DEMO=false ;;
			--rebuild) REBUILD=1 ;;
			--uninstall) ACTION=uninstall ;;
			--purge) PURGE=1 ;;
			-y | --yes) ASSUME_YES=1 ;;
			-h | --help) usage; exit 0 ;;
			*) die "Unknown option: $1" "Run with --help to see every option." ;;
		esac
		shift
	done
	if [ "$PURGE" = 1 ] && [ "$ACTION" != uninstall ]; then
		die "--purge only works together with --uninstall."
	fi
}

# opt NAME DEFAULT sets NAME from, in order: the command line (ARG_NAME), the environment
# (AYANA_NAME), the last run (SAVED_NAME in install.conf), DEFAULT. FROM_NAME says which.
opt() {
	from_arg='' from_env='' from_saved=''
	eval "from_arg=\${ARG_$1+1} from_env=\${AYANA_$1+1} from_saved=\${SAVED_$1+1}"
	if [ -n "$from_arg" ]; then
		eval "$1=\$ARG_$1 FROM_$1=new"
	elif [ -n "$from_env" ]; then
		eval "$1=\$AYANA_$1 FROM_$1=new"
	elif [ -n "$from_saved" ]; then
		eval "$1=\$SAVED_$1 FROM_$1=saved"
	else
		eval "$1=\$2 FROM_$1=default"
	fi
}

check_port_value() {
	case $2 in
		'' | *[!0-9]*) die "$1 must be a port number (1-65535), not '$2'." ;;
	esac
	if [ "$2" -lt 1 ] || [ "$2" -gt 65535 ]; then
		die "$1 must be a port number (1-65535), not '$2'."
	fi
}

check_dir_value() {
	case $2 in
		/*) ;;
		*) die "$1 must be an absolute path (starting with /), not '$2'." ;;
	esac
	case $2 in
		*[!A-Za-z0-9._/-]*) die "$1 may only use letters, digits, '.', '_', '-' and '/': '$2'." ;;
	esac
	case $2 in
		/ | /bin | /boot | /dev | /etc | /home | /lib | /lib64 | /media | /mnt | /opt | /proc | /root | /run | /sbin | /srv | /sys | /tmp | /usr | /usr/* | /var | /var/lib)
			die "$1 can't be $2: --uninstall deletes that folder." "Use a folder of its own, such as /opt/ayana or /var/lib/ayana." ;;
	esac
}

resolve_options() {
	opt MODE native
	opt REF main
	opt REPO "$REPO_DEFAULT"
	opt DIR /opt/ayana
	opt DATA_DIR /var/lib/ayana
	opt HTTP_PORT 80
	opt TLS off
	opt HTTPS_PORT 443
	opt ACME_EMAIL ''
	opt API_PORT 9090
	opt DASHBOARD yes
	opt DASHBOARD_PORT 3000
	opt DASHBOARD_BIND 0.0.0.0
	opt PUBLIC_IP ''
	opt TRUSTED_PROXIES '127.0.0.0/8,::1'
	opt DEMO false

	# An email given this time turns HTTPS on, unless this run also says otherwise.
	if [ -n "$ACME_EMAIL" ] && [ "$FROM_ACME_EMAIL" = new ] && [ "$FROM_TLS" != new ]; then
		TLS=on
	fi

	case $MODE in
		native | docker) ;;
		*) die "--mode must be native or docker, not '$MODE'." ;;
	esac
	case $TLS in
		on | yes | true | 1) TLS=on ;;
		off | no | false | 0 | '') TLS=off ;;
		*) die "AYANA_TLS must be on or off, not '$TLS'." ;;
	esac
	case $DASHBOARD in
		yes | on | true | 1) DASHBOARD=yes ;;
		no | off | false | 0) DASHBOARD=no ;;
		*) die "AYANA_DASHBOARD must be yes or no, not '$DASHBOARD'." ;;
	esac
	case $DEMO in
		true | yes | on | 1) DEMO=true ;;
		false | no | off | 0 | '') DEMO=false ;;
		*) die "AYANA_DEMO must be true or false, not '$DEMO'." ;;
	esac
	case $REF in
		'' | -* | *[!A-Za-z0-9._/-]*) die "--ref must be a branch, tag or full commit hash, not '$REF'." ;;
	esac
	case $REPO in
		'' | -* | *[[:space:]]* | *\'* | *\"*) die "--repo must be a Git URL, not '$REPO'." ;;
	esac
	DIR=${DIR%/} DATA_DIR=${DATA_DIR%/}
	check_dir_value --dir "$DIR"
	check_dir_value --data-dir "$DATA_DIR"
	check_port_value --http-port "$HTTP_PORT"
	check_port_value --https-port "$HTTPS_PORT"
	check_port_value --api-port "$API_PORT"
	check_port_value --dashboard-port "$DASHBOARD_PORT"
	if [ -n "$ACME_EMAIL" ]; then
		case $ACME_EMAIL in
			*[[:space:]]* | *\'* | *\"* | *\\*) die "--acme-email doesn't look like an email address: '$ACME_EMAIL'." ;;
			?*@?*.?*) ;;
			*) die "--acme-email doesn't look like an email address: '$ACME_EMAIL'." ;;
		esac
	fi
	case $DASHBOARD_BIND in
		'' | *[!0-9A-Fa-f.:]*) die "--dashboard-bind must be an IP address such as 0.0.0.0 or 127.0.0.1, not '$DASHBOARD_BIND'." ;;
	esac
	case $PUBLIC_IP in
		*[!0-9A-Fa-f.:,]*) die "--public-ip must be IP addresses separated by commas, not '$PUBLIC_IP'." ;;
	esac
	case $TRUSTED_PROXIES in
		*[!0-9A-Fa-f.:/,]*) die "--trusted-proxies must be addresses or CIDRs separated by commas, not '$TRUSTED_PROXIES'." ;;
	esac

	# Two listeners on one port can't both start.
	ports="$HTTP_PORT $API_PORT"
	if [ "$TLS" = on ]; then ports="$ports $HTTPS_PORT"; fi
	if [ "$DASHBOARD" = yes ]; then ports="$ports $DASHBOARD_PORT"; fi
	seen=' '
	for p in $ports; do
		case $seen in
			*" $p "*) die "Port $p is set for two things at once." "Give each of --http-port, --https-port, --api-port and --dashboard-port its own port." ;;
		esac
		seen="$seen$p "
	done

	SRC=$DIR/src
}

# ---------------------------------------------------------------------------------------
# This machine
# ---------------------------------------------------------------------------------------

check_system() {
	step "Checking this machine"
	os=$(uname -s)
	if [ "$os" != Linux ]; then
		die "This installer is for Linux; this machine runs $os."
	fi
	machine=$(uname -m)
	case $machine in
		x86_64 | amd64) ARCH=amd64 NODE_ARCH=x64 ;;
		aarch64 | arm64) ARCH=arm64 NODE_ARCH=arm64 ;;
		*) die "This processor ($machine) is not supported." "Ayana's installer supports amd64 (x86_64) and arm64 (aarch64)." ;;
	esac
	if have getconf && [ "$(getconf LONG_BIT 2>/dev/null || echo 64)" = 32 ]; then
		die "This system is 32-bit (on a $machine processor)." "Ayana needs a 64-bit system: install the 64-bit (arm64 or amd64) version of your distribution."
	fi
	distro=Linux
	if [ -r /etc/os-release ]; then
		# shellcheck disable=SC1091
		distro=$(. /etc/os-release && printf '%s' "${PRETTY_NAME:-${NAME:-Linux}}")
	fi
	ok "$distro, $ARCH"

	if [ "$(id -u)" = 0 ]; then
		IS_ROOT=1
		ok "Running as root"
	elif have sudo; then
		IS_ROOT=0
		info "Not running as root: the steps that need root go through sudo (it may ask for your password)."
		if ! sudo -v; then
			die "sudo did not give root access." "Run the installer as root, or as a user who may use sudo."
		fi
		ok "sudo works"
	else
		die "The installer needs root, and sudo is not installed." "Run it as root (for example after 'su -')."
	fi

	PKG=''
	for candidate in apt-get dnf yum zypper pacman apk; do
		if have "$candidate"; then
			PKG=$candidate
			break
		fi
	done
	if [ -n "$PKG" ]; then
		ok "Package manager: $PKG"
	else
		warn "No known package manager (apt, dnf, yum, zypper, pacman, apk)." "Anything missing has to be installed by hand."
	fi
}

load_saved() {
	INSTALLED_BEFORE=0
	if as_root test -f "$CONF_FILE"; then
		as_root cat "$CONF_FILE" >"$TMP_DIR/saved.conf"
		# shellcheck source=/dev/null
		. "$TMP_DIR/saved.conf"
		INSTALLED_BEFORE=1
	fi
}

save_conf() {
	f=$TMP_DIR/install.conf
	{
		printf '%s\n' "# Settings of the last Ayana installer run, read again by the next one so updates keep" \
			"# them. Change them by running the installer with options (--help lists them)."
		for key in MODE REF REPO DIR DATA_DIR HTTP_PORT TLS HTTPS_PORT ACME_EMAIL API_PORT DASHBOARD DASHBOARD_PORT DASHBOARD_BIND PUBLIC_IP TRUSTED_PROXIES DEMO; do
			value=''
			eval "value=\$$key"
			printf 'SAVED_%s=%s\n' "$key" "$(shell_quote "$value")"
		done
	} >"$f"
	as_root mkdir -p "$CONF_DIR"
	as_root chmod 0755 "$CONF_DIR"
	put_file "$f" "$CONF_FILE" 0600
}

# Installs the packages for the commands named, when any is missing.
ensure_commands() {
	missing='' pkgs=''
	for c in "$@"; do
		if have "$c"; then continue; fi
		missing="$missing $c"
		case $c in
			sha256sum) pkgs="$pkgs coreutils" ;;
			*) pkgs="$pkgs $c" ;;
		esac
	done
	if [ -z "$missing" ]; then
		ok "Already installed: $*"
		return 0
	fi
	if [ -z "$PKG" ]; then
		die "Missing:$missing" "Install them with your package manager, then run the installer again."
	fi
	info "Installing:$pkgs (with $PKG) ..."
	# The package names are separate words on purpose.
	# shellcheck disable=SC2086
	case $PKG in
		apt-get)
			as_root env DEBIAN_FRONTEND=noninteractive apt-get update -qq </dev/null || true
			install_ok=0
			as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates $pkgs </dev/null && install_ok=1
			;;
		dnf | yum)
			install_ok=0
			as_root "$PKG" install -y -q ca-certificates $pkgs </dev/null && install_ok=1
			;;
		zypper)
			install_ok=0
			as_root zypper --non-interactive --quiet install ca-certificates $pkgs </dev/null && install_ok=1
			;;
		pacman)
			install_ok=0
			as_root pacman -Sy --noconfirm --needed ca-certificates $pkgs </dev/null && install_ok=1
			;;
		apk)
			install_ok=0
			as_root apk add --no-cache ca-certificates $pkgs </dev/null && install_ok=1
			;;
	esac
	if [ "$install_ok" != 1 ]; then
		die "Installing$pkgs with $PKG failed." "The package manager's message is above. Install them by hand, then run the installer again."
	fi
	for c in "$@"; do
		if ! have "$c"; then
			die "$c is still missing after installing it." "Install it by hand, then run the installer again."
		fi
	done
	ok "Installed:$pkgs"
}

check_resources() {
	mem_kb=$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo 2>/dev/null)
	swap_kb=$(awk '/^SwapTotal:/ { print $2 }' /proc/meminfo 2>/dev/null)
	mem_kb=${mem_kb:-0} swap_kb=${swap_kb:-0}
	total_mb=$(((mem_kb + swap_kb) / 1024))
	if [ "$total_mb" -lt 2000 ]; then
		warn "This server has ${total_mb} MB of memory and swap; building Ayana needs about 2 GB." \
			"If a build step dies with 'killed', add swap and run the installer again:" \
			"  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile"
	else
		ok "Memory: ${total_mb} MB with swap"
	fi
	# Compiling the embedded Caddy runs out of memory on small servers with full parallelism.
	GOFLAGS_EXTRA=''
	if [ "$mem_kb" -lt 4000000 ]; then GOFLAGS_EXTRA=-p=2; fi

	parent=$DIR
	while [ ! -d "$parent" ]; do parent=$(dirname "$parent"); done
	free_kb=$(df -Pk "$parent" 2>/dev/null | awk 'NR == 2 { print $4 }')
	free_kb=${free_kb:-0}
	if [ "$free_kb" -lt 3000000 ]; then
		warn "Only $((free_kb / 1024)) MB free on $parent; the build needs about 3 GB."
	else
		ok "Disk: $((free_kb / 1024)) MB free on $parent"
	fi
}

port_in_use() {
	as_root ss -ltn 2>/dev/null | awk -v p=":$1" 'NR > 1 { n = length(p); if (substr($4, length($4) - n + 1) == p) found = 1 } END { exit !found }'
}

# check_port PORT PORT_OF_THE_RUNNING_INSTALL RUNNING WHAT OPTION
check_port() {
	if [ "$3" = 1 ] && [ "$1" = "$2" ]; then
		return 0
	fi
	if port_in_use "$1"; then
		die "Port $1 ($4) is already used by another program." \
			"See which one with:  sudo ss -ltnp 'sport = :$1'" \
			"Stop it, or give Ayana another port with $5."
	fi
}

check_ports() {
	if ! have_root ss; then
		info "Can't check whether the ports are free (the ss command is missing); going on."
		return 0
	fi
	if [ "$MODE" = native ]; then
		engine_running=0 dashboard_running=0
		if as_root systemctl is-active --quiet ayana 2>/dev/null; then engine_running=1; fi
		if as_root systemctl is-active --quiet ayana-dashboard 2>/dev/null; then dashboard_running=1; fi
	else
		engine_running=0
		if [ -n "$(as_root docker ps -q --filter label=com.docker.compose.project=ayana 2>/dev/null)" ]; then engine_running=1; fi
		dashboard_running=$engine_running
	fi
	saved_https=''
	if [ "${SAVED_TLS-}" = on ]; then saved_https=${SAVED_HTTPS_PORT-}; fi
	check_port "$HTTP_PORT" "${SAVED_HTTP_PORT-}" "$engine_running" "visitors over HTTP" --http-port
	if [ "$TLS" = on ]; then
		check_port "$HTTPS_PORT" "$saved_https" "$engine_running" "visitors over HTTPS" --https-port
	fi
	check_port "$API_PORT" "${SAVED_API_PORT-}" "$engine_running" "the dashboard API" --api-port
	if [ "$DASHBOARD" = yes ]; then
		check_port "$DASHBOARD_PORT" "${SAVED_DASHBOARD_PORT-}" "$dashboard_running" "the dashboard" --dashboard-port
	fi
	ok "Ports are free: $ports"
	if [ "$TLS" = on ] && { [ "$HTTP_PORT" != 80 ] || [ "$HTTPS_PORT" != 443 ]; }; then
		warn "HTTPS is on with ports $HTTP_PORT and $HTTPS_PORT." \
			"Let's Encrypt checks domains on ports 80 and 443, so certificates only come when" \
			"something forwards those ports here."
	fi
}

# ---------------------------------------------------------------------------------------
# Source
# ---------------------------------------------------------------------------------------

get_source() {
	if as_root test -d "$SRC/.git"; then
		info "Updating $SRC from $REPO ($REF) ..."
		as_root git -C "$SRC" remote set-url origin "$REPO"
	else
		info "Downloading $REPO ($REF) into $SRC ..."
		as_root mkdir -p "$SRC"
		as_root git -c init.defaultBranch=main -C "$SRC" init -q
		as_root git -C "$SRC" remote add origin "$REPO"
	fi
	if ! as_root git -C "$SRC" fetch -q --depth 1 origin "$REF"; then
		die "Could not fetch '$REF' from $REPO." \
			"Check that the branch, tag or full commit hash exists and that this server can reach it."
	fi
	as_root git -C "$SRC" checkout -q --force --detach FETCH_HEAD
	# Untracked files go; ignored ones (node_modules, .next) stay to speed up the next build.
	as_root git -C "$SRC" clean -q -fd
	COMMIT=$(as_root git -C "$SRC" rev-parse HEAD)
	SHORT_COMMIT=$(printf '%s' "$COMMIT" | cut -c1-7)
	ok "$REF at $SHORT_COMMIT"
}

# ---------------------------------------------------------------------------------------
# Native mode: toolchains, builds, systemd
# ---------------------------------------------------------------------------------------

ensure_go() {
	need=$(awk '$1 == "go" { print $2; exit }' "$SRC/go.mod" 2>/dev/null)
	need=${need:-1.26}
	GO_BIN=''
	for cand in "$DIR/toolchain/go/bin/go" "$(command -v go 2>/dev/null || true)" /usr/local/go/bin/go; do
		if [ -z "$cand" ] || [ ! -x "$cand" ]; then continue; fi
		case $cand in /home/* | /root/*) continue ;; esac
		v=$("$cand" env GOVERSION 2>/dev/null || true)
		v=${v#go}
		v=${v%% *}
		if [ -n "$v" ] && version_ge "$v" "$need"; then
			GO_BIN=$cand
			ok "Go $v ($cand)"
			return 0
		fi
	done

	info "Downloading Go (Ayana needs $need or newer) ..."
	download 'https://go.dev/dl/?mode=json' "$TMP_DIR/go.json"
	tr ',{}' '\n\n\n' <"$TMP_DIR/go.json" >"$TMP_DIR/go.lines"
	go_version=$(awk -F'"' '$2 == "version" { print $4; exit }' "$TMP_DIR/go.lines")
	if [ -z "$go_version" ]; then
		die "Could not tell which Go version is the newest (https://go.dev/dl/?mode=json)." \
			"Install Go $need or newer yourself (https://go.dev/doc/install) and run the installer again."
	fi
	go_file=$go_version.linux-$ARCH.tar.gz
	go_sum=$(awk -F'"' -v f="$go_file" '$2 == "filename" { cur = $4 } $2 == "sha256" && cur == f { print $4; exit }' "$TMP_DIR/go.lines")
	if [ -z "$go_sum" ]; then
		die "go.dev lists no $go_file." "Install Go $need or newer yourself (https://go.dev/doc/install) and run the installer again."
	fi
	download "https://go.dev/dl/$go_file" "$TMP_DIR/$go_file"
	check_sha256 "$TMP_DIR/$go_file" "$go_sum"
	as_root mkdir -p "$DIR/toolchain"
	as_root rm -rf "$DIR/toolchain/go"
	as_root tar --no-same-owner -C "$DIR/toolchain" -xzf "$TMP_DIR/$go_file"
	GO_BIN=$DIR/toolchain/go/bin/go
	if ! version_ge "${go_version#go}" "$need"; then
		die "The newest Go ($go_version) is older than the $need Ayana needs." "Pick an older --ref, or install a newer Go yourself."
	fi
	ok "Go ${go_version#go} ($GO_BIN)"
}

ensure_node() {
	NODE_BIN=''
	for cand in "$DIR/toolchain/node/bin/node" "$(command -v node 2>/dev/null || true)"; do
		if [ -z "$cand" ] || [ ! -x "$cand" ]; then continue; fi
		# The service can't see home folders (ProtectHome), so a Node from nvm won't do.
		case $cand in /home/* | /root/*) continue ;; esac
		v=$("$cand" -v 2>/dev/null || true)
		v=${v#v}
		# corepack, which brings the pnpm the dashboard pins, comes with Node 22.14 and later
		# with keys that still verify pnpm; Node 25 and later don't ship it.
		if [ -n "$v" ] && version_ge "$v" "$NODE_MIN" && [ -x "$(dirname "$cand")/corepack" ]; then
			NODE_BIN=$cand
			ok "Node.js $v ($cand)"
			return 0
		fi
	done

	info "Downloading Node.js $NODE_MAJOR ..."
	node_base=https://nodejs.org/dist/latest-v$NODE_MAJOR.x
	download "$node_base/SHASUMS256.txt" "$TMP_DIR/node.sums"
	node_file=$(awk -v s="-linux-$NODE_ARCH.tar.gz" '$2 ~ /^node-v/ && substr($2, length($2) - length(s) + 1) == s { print $2; exit }' "$TMP_DIR/node.sums")
	if [ -z "$node_file" ]; then
		die "nodejs.org lists no Node.js $NODE_MAJOR for linux-$NODE_ARCH." "Install Node.js $NODE_MIN or newer (with corepack) yourself and run the installer again."
	fi
	node_sum=$(awk -v f="$node_file" '$2 == f { print $1; exit }' "$TMP_DIR/node.sums")
	download "$node_base/$node_file" "$TMP_DIR/$node_file"
	check_sha256 "$TMP_DIR/$node_file" "$node_sum"
	as_root mkdir -p "$DIR/toolchain"
	as_root rm -rf "$DIR/toolchain/node" "$DIR/toolchain/${node_file%.tar.gz}"
	as_root tar --no-same-owner -C "$DIR/toolchain" -xzf "$TMP_DIR/$node_file"
	as_root mv "$DIR/toolchain/${node_file%.tar.gz}" "$DIR/toolchain/node"
	NODE_BIN=$DIR/toolchain/node/bin/node
	ok "Node.js $("$NODE_BIN" -v) ($NODE_BIN)"
}

# Runs a command as root in the source folder, with the toolchains on PATH and every cache
# inside the install folder (so --uninstall takes it all away).
in_src() {
	tool_path=$(dirname "$GO_BIN")
	if [ -n "${NODE_BIN-}" ]; then tool_path=$tool_path:$(dirname "$NODE_BIN"); fi
	as_root env \
		PATH="$tool_path:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
		HOME="$DIR/cache/home" \
		XDG_CACHE_HOME="$DIR/cache" XDG_DATA_HOME="$DIR/cache/share" XDG_CONFIG_HOME="$DIR/cache/config" \
		GOPATH="$DIR/cache/go" GOCACHE="$DIR/cache/go-build" GOTOOLCHAIN=local GOFLAGS="$GOFLAGS_EXTRA" \
		COREPACK_HOME="$DIR/cache/corepack" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_STRICT=0 \
		NEXT_TELEMETRY_DISABLED=1 \
		sh -c 'cd "$0" && exec "$@"' "$SRC" "$@"
}

stamp_get() {
	as_root sed -n "s/^$1=//p" "$DIR/build/stamp" 2>/dev/null || true
}

stamp_set() {
	{
		as_root sed "/^$1=/d" "$DIR/build/stamp" 2>/dev/null || true
		printf '%s=%s\n' "$1" "$2"
	} >"$TMP_DIR/stamp"
	as_root install -m 0644 "$TMP_DIR/stamp" "$DIR/build/stamp"
}

install_binary() {
	if as_root cmp -s "$DIR/build/$1" "/usr/local/bin/$1" 2>/dev/null; then
		return 0
	fi
	as_root install -m 0755 "$DIR/build/$1" "/usr/local/bin/$1.new"
	as_root mv -f "/usr/local/bin/$1.new" "/usr/local/bin/$1"
	ENGINE_CHANGED=1
	ok "Installed /usr/local/bin/$1"
}

build_engine() {
	as_root mkdir -p "$DIR/build" "$DIR/cache/home"
	if [ "$REBUILD" = 0 ] && [ "$(stamp_get engine)" = "$COMMIT" ] && as_root test -x "$DIR/build/ayana" && as_root test -x "$DIR/build/ayana-cli"; then
		ok "Already built for $SHORT_COMMIT (--rebuild builds it again)"
	else
		info "Compiling ./cmd/ayana and ./cmd/ayana-cli (a few minutes the first time) ..."
		for cmd in ayana ayana-cli; do
			if ! in_src env CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="-s -w" -o "$DIR/build/$cmd" "./cmd/$cmd"; then
				die "Building $cmd failed." \
					"The Go compiler's message is above. If it says 'signal: killed', the server ran" \
					"out of memory: add swap and run the installer again."
			fi
		done
		stamp_set engine "$COMMIT"
		ok "Built ayana and ayana-cli"
	fi
	install_binary ayana
	install_binary ayana-cli
}

build_dashboard() {
	want="$COMMIT api=$API_PORT"
	if [ "$REBUILD" = 0 ] && [ "$(stamp_get dashboard)" = "$want" ] && as_root test -f "$DIR/dashboard/apps/dashboard/server.js"; then
		ok "Already built for $SHORT_COMMIT (--rebuild builds it again)"
		return 0
	fi
	pnpm_version=$(sed -n 's/.*"packageManager": *"pnpm@\([0-9.]*\)".*/\1/p' "$SRC/apps/dashboard/package.json" 2>/dev/null)
	pnpm_version=${pnpm_version:-$PNPM_FALLBACK}

	info "Installing the dashboard's packages (pnpm $pnpm_version) ..."
	if ! in_src corepack "pnpm@$pnpm_version" install --frozen-lockfile --filter 'dashboard...'; then
		die "Installing the dashboard's packages failed." "pnpm's message is above. Running the installer again often gets past network hiccups."
	fi
	info "Building the dashboard (Next.js; a few minutes) ..."
	# Browsers call /edge-api on the dashboard, which passes it to the engine's API on this
	# machine. Both are written in at build time: a new --api-port means a new build.
	if ! in_src env NEXT_OUTPUT=standalone NEXT_PUBLIC_API_URL=/edge-api AYANA_API_INTERNAL="http://127.0.0.1:$API_PORT" \
		corepack "pnpm@$pnpm_version" --filter dashboard build; then
		die "Building the dashboard failed." \
			"The message is above. If the build was 'killed', the server ran out of memory:" \
			"add swap and run the installer again."
	fi

	out=$SRC/apps/dashboard
	new=$DIR/dashboard.new
	as_root rm -rf "$new"
	as_root mkdir -p "$new"
	as_root cp -a "$out/.next/standalone/." "$new/"
	as_root mkdir -p "$new/apps/dashboard/.next"
	as_root cp -a "$out/.next/static" "$new/apps/dashboard/.next/static"
	if as_root test -d "$out/public"; then
		as_root cp -a "$out/public" "$new/apps/dashboard/public"
	fi
	if ! as_root test -f "$new/apps/dashboard/server.js"; then
		die "The dashboard build has no apps/dashboard/server.js." "Next.js did not make a standalone server; check the build output above."
	fi
	as_root rm -rf "$DIR/dashboard.old"
	if as_root test -d "$DIR/dashboard"; then
		as_root mv "$DIR/dashboard" "$DIR/dashboard.old"
	fi
	as_root mv "$new" "$DIR/dashboard"
	as_root rm -rf "$DIR/dashboard.old"
	stamp_set dashboard "$want"
	DASHBOARD_CHANGED=1
	ok "Built the dashboard into $DIR/dashboard"
}

ensure_user() {
	if id ayana >/dev/null 2>&1; then
		ok "System user ayana exists"
		return 0
	fi
	nologin=/bin/false
	for candidate in /usr/sbin/nologin /sbin/nologin /usr/bin/nologin; do
		if [ -x "$candidate" ]; then
			nologin=$candidate
			break
		fi
	done
	if have_root useradd; then
		as_root useradd --system --user-group --home-dir "$DATA_DIR" --no-create-home --shell "$nologin" --comment "Ayana edge" ayana
	elif have_root adduser; then
		as_root adduser --system --group --home "$DATA_DIR" --no-create-home --shell "$nologin" ayana
	else
		die "Can't create the ayana user: neither useradd nor adduser is installed."
	fi
	ok "Created the system user ayana"
}

write_native_files() {
	ensure_user

	# The data: database, certificates, ACME accounts, the local CA's key.
	as_root mkdir -p "$DATA_DIR"
	as_root chown -R ayana:ayana "$DATA_DIR"
	as_root chmod 0750 "$DATA_DIR"
	ok "Data folder $DATA_DIR (owner ayana, mode 750)"

	if [ "$DASHBOARD" = yes ]; then
		# Next.js writes its cache (and pages it renders again) inside .next.
		as_root mkdir -p "$DIR/dashboard/apps/dashboard/.next/cache"
		as_root chown -R ayana:ayana "$DIR/dashboard/apps/dashboard/.next"
	fi

	https_addr=''
	if [ "$TLS" = on ]; then https_addr=:$HTTPS_PORT; fi
	f=$TMP_DIR/ayana.env
	{
		printf '%s\n' "# The Ayana engine's settings, written by the installer from $CONF_FILE and" \
			"# rewritten on every run: change them by running the installer again with options." \
			"# Settings of your own go in $CONF_DIR/local.env, which wins over this file." \
			""
		printf 'AYANA_PROXY=:%s\n' "$HTTP_PORT"
		printf 'AYANA_HTTPS=%s\n' "$https_addr"
		printf 'AYANA_ACME_EMAIL=%s\n' "$ACME_EMAIL"
		printf 'AYANA_ADMIN=127.0.0.1:%s\n' "$API_PORT"
		printf 'AYANA_DB=%s/ayana.db\n' "$DATA_DIR"
		printf 'AYANA_DATA=%s/ayana-data\n' "$DATA_DIR"
		printf 'AYANA_TRUSTED_PROXIES=%s\n' "$TRUSTED_PROXIES"
		if [ -n "$PUBLIC_IP" ]; then printf 'AYANA_PUBLIC_IP=%s\n' "$PUBLIC_IP"; fi
		printf 'AYANA_DEMO=%s\n' "$DEMO"
	} >"$f"
	put_file "$f" "$CONF_DIR/ayana.env" 0600
	ENGINE_CONFIG_CHANGED=$PUT_CHANGED
	ok "Settings $CONF_DIR/ayana.env"

	if ! as_root test -f "$CONF_DIR/local.env"; then
		f=$TMP_DIR/local.env
		printf '%s\n' "# Your own settings for the Ayana engine. This file wins over ayana.env, and the" \
			"# installer never changes it. Every AYANA_* setting is in the README. After a change:" \
			"#   sudo systemctl restart ayana" \
			"#" \
			"# AYANA_TOKEN=             a master key for the API (Authorization: Bearer ...)" \
			"# AYANA_BUFFER=10000       requests kept in memory for the Requests view" \
			"# AYANA_GEOIP_COUNTRY=     a DB-IP Lite country CSV, e.g. $DATA_DIR/geoip/dbip-country-lite.csv.gz" \
			"# AYANA_GEOIP_ASN=         a DB-IP Lite ASN CSV" >"$f"
		as_root install -m 0600 "$f" "$CONF_DIR/local.env"
		ok "Your own settings go in $CONF_DIR/local.env"
	fi

	f=$TMP_DIR/ayana.service
	cat >"$f" <<EOF
# Written by the Ayana installer; rewritten on every run.
[Unit]
Description=Ayana edge: reverse proxy, firewall, HTTPS and the dashboard API
Documentation=https://github.com/YCR17/Ayana
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ayana
Group=ayana
EnvironmentFile=$CONF_DIR/ayana.env
EnvironmentFile=-$CONF_DIR/local.env
Environment=HOME=$DATA_DIR XDG_DATA_HOME=$DATA_DIR/.local/share XDG_CONFIG_HOME=$DATA_DIR/.config
WorkingDirectory=$DATA_DIR
ExecStart=/usr/local/bin/ayana
Restart=on-failure
RestartSec=3
TimeoutStopSec=40
LimitNOFILE=1048576
# Ports below 1024 (80, 443) without running as root.
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
EOF
	put_file "$f" /etc/systemd/system/ayana.service 0644
	UNITS_CHANGED=$PUT_CHANGED
	if [ "$PUT_CHANGED" = 1 ]; then ENGINE_CONFIG_CHANGED=1; fi

	if [ "$DASHBOARD" = yes ]; then
		f=$TMP_DIR/ayana-dashboard.service
		cat >"$f" <<EOF
# Written by the Ayana installer; rewritten on every run.
[Unit]
Description=Ayana dashboard
Documentation=https://github.com/YCR17/Ayana
After=network-online.target ayana.service
Wants=network-online.target

[Service]
Type=simple
User=ayana
Group=ayana
Environment=NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=$DASHBOARD_PORT HOSTNAME=$DASHBOARD_BIND
WorkingDirectory=$DIR/dashboard
ExecStart=$NODE_BIN $DIR/dashboard/apps/dashboard/server.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
		put_file "$f" /etc/systemd/system/ayana-dashboard.service 0644
		if [ "$PUT_CHANGED" = 1 ]; then UNITS_CHANGED=1 DASHBOARD_CHANGED=1; fi
	fi
	ok "systemd units in /etc/systemd/system"
}

show_journal() {
	printf '\n%sLast lines of the %s log:%s\n' "$DIM" "$1" "$RESET" >&2
	as_root journalctl -u "$1" -n 40 --no-pager >&2 || true
}

wait_http() {
	tries=0
	while [ "$tries" -lt "$2" ]; do
		if curl -fsS -o /dev/null --max-time 3 "$1" 2>/dev/null; then
			return 0
		fi
		tries=$((tries + 1))
		sleep 1
	done
	return 1
}

local_url_host() {
	case $1 in
		0.0.0.0 | '') printf '127.0.0.1' ;;
		::) printf '[::1]' ;;
		*) url_host "$1" ;;
	esac
}

start_native() {
	if [ "$UNITS_CHANGED" = 1 ]; then
		as_root systemctl daemon-reload
	fi
	as_root systemctl enable -q ayana.service
	if [ "$ENGINE_CHANGED" = 1 ] || [ "$ENGINE_CONFIG_CHANGED" = 1 ] || ! as_root systemctl is-active --quiet ayana; then
		info "Starting the engine (ayana.service) ..."
		as_root systemctl restart ayana.service
	fi
	if ! wait_http "http://127.0.0.1:$API_PORT/v1/auth/status" 40; then
		show_journal ayana
		die "The engine did not come up (its API on 127.0.0.1:$API_PORT does not answer)." \
			"Its log is above. Check it later with:  sudo journalctl -u ayana -e"
	fi
	ok "The engine is running (ayana.service)"

	if [ "$DASHBOARD" = yes ]; then
		as_root systemctl enable -q ayana-dashboard.service
		if [ "$DASHBOARD_CHANGED" = 1 ] || ! as_root systemctl is-active --quiet ayana-dashboard; then
			info "Starting the dashboard (ayana-dashboard.service) ..."
			as_root systemctl restart ayana-dashboard.service
		fi
		if ! wait_http "http://$(local_url_host "$DASHBOARD_BIND"):$DASHBOARD_PORT/login" 60; then
			show_journal ayana-dashboard
			die "The dashboard did not come up on port $DASHBOARD_PORT." \
				"Its log is above. Check it later with:  sudo journalctl -u ayana-dashboard -e"
		fi
		ok "The dashboard is running (ayana-dashboard.service)"
	elif as_root test -f /etc/systemd/system/ayana-dashboard.service; then
		as_root systemctl disable -q --now ayana-dashboard.service 2>/dev/null || true
		as_root rm -f /etc/systemd/system/ayana-dashboard.service
		as_root rm -rf "$DIR/dashboard"
		as_root systemctl daemon-reload
		ok "Removed the dashboard (--no-dashboard)"
	fi
}

install_native() {
	if [ ! -d /run/systemd/system ]; then
		die "The native mode needs systemd, and this machine doesn't run it." \
			"Use the Docker mode instead:" \
			"  curl -fsSL $INSTALL_URL | sh -s -- --mode docker"
	fi
	check_resources
	check_ports
	if [ -n "${SAVED_DATA_DIR-}" ] && [ "$SAVED_DATA_DIR" != "$DATA_DIR" ] &&
		as_root test -f "$SAVED_DATA_DIR/ayana.db" && ! as_root test -f "$DATA_DIR/ayana.db"; then
		die "The data is in $SAVED_DATA_DIR, and --data-dir now says $DATA_DIR." \
			"The installer doesn't move data. To move it:" \
			"  sudo systemctl stop ayana && sudo mv $SAVED_DATA_DIR $DATA_DIR" \
			"then run the installer again."
	fi
	if [ -n "${SAVED_DIR-}" ] && [ "$SAVED_DIR" != "$DIR" ] && as_root test -d "$SAVED_DIR"; then
		warn "Ayana was installed in $SAVED_DIR before; this run uses $DIR." "Delete the old folder yourself once this works: sudo rm -rf $SAVED_DIR"
	fi
	save_conf

	step "Installing system packages"
	ensure_commands curl git tar gzip sha256sum

	step "Getting the source"
	get_source

	step "Preparing Go and Node.js"
	ensure_go
	NODE_BIN=''
	if [ "$DASHBOARD" = yes ]; then ensure_node; fi

	ENGINE_CHANGED=0 DASHBOARD_CHANGED=0 ENGINE_CONFIG_CHANGED=0 UNITS_CHANGED=0
	step "Building the engine"
	build_engine

	if [ "$DASHBOARD" = yes ]; then
		step "Building the dashboard"
		build_dashboard
	fi

	step "Setting up the ayana user, folders and services"
	write_native_files

	step "Starting Ayana"
	start_native

	summary
}

# ---------------------------------------------------------------------------------------
# Docker mode
# ---------------------------------------------------------------------------------------

compose() {
	if as_root test -f "$DIR/local.env"; then
		as_root docker compose -p ayana -f "$SRC/docker-compose.yml" -f "$DIR/docker-compose.override.yml" \
			--env-file "$DIR/docker.env" --env-file "$DIR/local.env" "$@"
	else
		as_root docker compose -p ayana -f "$SRC/docker-compose.yml" -f "$DIR/docker-compose.override.yml" \
			--env-file "$DIR/docker.env" "$@"
	fi
}

check_docker() {
	if ! have docker; then
		die "Docker is not installed." \
			"Install Docker Engine with the Compose plugin: https://docs.docker.com/engine/install/" \
			"or use the native mode (the default), which needs no Docker."
	fi
	if ! as_root docker info >/dev/null 2>&1; then
		die "Docker is installed but not running ('docker info' fails)." "Start it with:  sudo systemctl start docker"
	fi
	compose_version=$(as_root docker compose version --short 2>/dev/null | sed 's/^v//')
	if [ -z "$compose_version" ]; then
		die "Docker Compose v2 ('docker compose') is missing." "Install the Compose plugin: https://docs.docker.com/compose/install/linux/"
	fi
	if ! version_ge "$compose_version" 2.17; then
		die "Docker Compose $compose_version is too old; Ayana needs 2.17 or newer." "Update it: https://docs.docker.com/compose/install/linux/"
	fi
	ok "Docker $(as_root docker version --format '{{.Server.Version}}' 2>/dev/null || echo ''), Compose $compose_version"
}

write_docker_files() {
	as_root mkdir -p "$DIR"
	https_addr=''
	if [ "$TLS" = on ]; then https_addr=:443; fi
	f=$TMP_DIR/docker.env
	{
		printf '%s\n' "# Settings for docker-compose.yml, written by the Ayana installer from $CONF_FILE and" \
			"# rewritten on every run: change them by running the installer again with options." \
			"# Settings of your own (see .env.example) go in $DIR/local.env, which wins over this" \
			"# file; run the installer again to apply them." \
			""
		printf 'AYANA_HTTPS=%s\n' "$https_addr"
		printf 'AYANA_ACME_EMAIL=%s\n' "$ACME_EMAIL"
		printf 'AYANA_PUBLIC_IP=%s\n' "$PUBLIC_IP"
		printf 'AYANA_TRUSTED_PROXIES=%s\n' "$TRUSTED_PROXIES"
		printf 'AYANA_DEMO=%s\n' "$DEMO"
		printf '%s\n' "" "# DB-IP Lite CSV files for the country and network filter; inside the container" \
			"# they are under /geoip (AYANA_GEOIP_COUNTRY=/geoip/... in local.env)."
		printf 'GEOIP_DIR=%s/geoip\n' "$DIR"
	} >"$f"
	as_root mkdir -p "$DIR/geoip"
	put_file "$f" "$DIR/docker.env" 0600
	ok "Settings $DIR/docker.env"

	if [ "$DASHBOARD_BIND" = 0.0.0.0 ]; then
		dashboard_publish=$DASHBOARD_PORT:3000
	else
		dashboard_publish=$DASHBOARD_BIND:$DASHBOARD_PORT:3000
	fi
	f=$TMP_DIR/docker-compose.override.yml
	{
		printf '%s\n' "# Written by the Ayana installer; rewritten on every run. Publishes the ports on this host." \
			"services:" \
			"  ayana:" \
			"    ports:" \
			"      - \"$HTTP_PORT:80\""
		if [ "$TLS" = on ]; then
			printf '%s\n' "      - \"$HTTPS_PORT:443\"" "      - \"$HTTPS_PORT:443/udp\""
		fi
		printf '%s\n' "      - \"127.0.0.1:$API_PORT:9090\""
		if [ "$DASHBOARD" = yes ]; then
			printf '%s\n' "  dashboard:" \
				"    ports:" \
				"      - \"$dashboard_publish\""
		fi
	} >"$f"
	put_file "$f" "$DIR/docker-compose.override.yml" 0644
	ok "Published ports $DIR/docker-compose.override.yml"

	# docker-compose.yml joins Dokploy's network; outside Dokploy it has to exist first.
	if ! as_root docker network inspect dokploy-network >/dev/null 2>&1; then
		as_root docker network create dokploy-network >/dev/null
		ok "Created the Docker network dokploy-network"
	fi
}

install_docker() {
	step "Checking Docker"
	check_docker
	check_resources
	check_ports
	if [ "$FROM_DATA_DIR" = new ]; then
		warn "--data-dir only applies to the native mode; Docker keeps the data in the volume ayana_ayana-data."
	fi
	save_conf

	step "Installing system packages"
	ensure_commands curl git

	step "Getting the source"
	get_source

	step "Writing the settings"
	write_docker_files

	step "Building and starting the containers"
	info "docker compose up --build (the first build takes several minutes) ..."
	if [ "$DASHBOARD" = yes ]; then
		up_ok=0
		compose up -d --build && up_ok=1
	else
		up_ok=0
		compose up -d --build ayana && up_ok=1
		compose rm -s -f dashboard >/dev/null 2>&1 || true
	fi
	if [ "$up_ok" != 1 ]; then
		die "docker compose could not build or start Ayana." "Its message is above. Logs:  sudo docker compose -p ayana logs"
	fi
	if ! wait_http "http://127.0.0.1:$API_PORT/v1/auth/status" 90; then
		compose logs --tail 40 ayana >&2 || true
		die "The engine did not come up (127.0.0.1:$API_PORT does not answer)." "Its log is above."
	fi
	ok "The engine is running (container ayana-ayana-1)"
	if [ "$DASHBOARD" = yes ]; then
		if ! wait_http "http://$(local_url_host "$DASHBOARD_BIND"):$DASHBOARD_PORT/login" 90; then
			compose logs --tail 40 dashboard >&2 || true
			die "The dashboard did not come up on port $DASHBOARD_PORT." "Its log is above."
		fi
		ok "The dashboard is running (container ayana-dashboard-1)"
	fi

	summary
}

# ---------------------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------------------

summary() {
	CURRENT_STEP=summary
	host=$(url_host "$(server_address)")
	if [ "$DASHBOARD_BIND" = 0.0.0.0 ] || [ "$DASHBOARD_BIND" = :: ]; then
		dashboard_url=http://$host:$DASHBOARD_PORT
	else
		dashboard_url=http://$(url_host "$DASHBOARD_BIND"):$DASHBOARD_PORT
	fi
	visitors=http://$host
	if [ "$HTTP_PORT" != 80 ]; then visitors=$visitors:$HTTP_PORT; fi
	if [ "$TLS" = on ]; then
		visitors="$visitors and https://$host"
		if [ "$HTTPS_PORT" != 443 ]; then visitors=$visitors:$HTTPS_PORT; fi
	fi
	setup_needed=0
	if curl -fsS --max-time 5 "http://127.0.0.1:$API_PORT/v1/auth/status" 2>/dev/null | grep -q '"setup_needed":true'; then
		setup_needed=1
	fi
	if [ "$WAS_RUNNING" = 1 ]; then done_word=updated; else done_word=installed; fi

	printf '\n%sAyana is %s and running.%s\n\n' "$GREEN$BOLD" "$done_word" "$RESET"
	if [ "$DASHBOARD" = yes ]; then
		printf '  %-11s %s\n' Dashboard "$dashboard_url"
	fi
	printf '  %-11s %s\n' Visitors "$visitors"
	printf '  %-11s %s\n' API "http://127.0.0.1:$API_PORT (this server only)"
	printf '  %-11s %s\n' Version "$REF at $SHORT_COMMIT ($MODE mode)"
	if [ "$MODE" = native ]; then
		printf '  %-11s %s\n' Data "$DATA_DIR"
		printf '  %-11s %s\n' Settings "$CONF_DIR/ayana.env (yours: $CONF_DIR/local.env)"
	else
		printf '  %-11s %s\n' Data "Docker volume ayana_ayana-data"
		printf '  %-11s %s\n' Settings "$DIR/docker.env (yours: $DIR/local.env)"
	fi

	printf '\n%sNext steps%s\n' "$BOLD" "$RESET"
	n=1
	if [ "$DASHBOARD" = yes ] && [ "$setup_needed" = 1 ]; then
		printf '  %s. Open %s and create the first account.\n' "$n" "$dashboard_url"
		printf '     Do it now: until then, whoever opens the dashboard first can create it.\n'
		n=$((n + 1))
	elif [ "$DASHBOARD" = yes ]; then
		printf '  %s. Open %s and sign in.\n' "$n" "$dashboard_url"
		n=$((n + 1))
	fi
	if [ "$DASHBOARD" = yes ] && { [ "$DASHBOARD_BIND" = 127.0.0.1 ] || [ "$DASHBOARD_BIND" = ::1 ]; }; then
		printf '     From your own computer:  ssh -L %s:%s:%s you@%s\n' "$DASHBOARD_PORT" "$DASHBOARD_BIND" "$DASHBOARD_PORT" "$host"
		printf '     then open http://127.0.0.1:%s\n' "$DASHBOARD_PORT"
	fi
	printf '  %s. Point your domains (DNS A/AAAA records) at %s and add them as sites.\n' "$n" "$host"
	n=$((n + 1))
	if [ "$TLS" = off ]; then
		printf '  %s. For HTTPS with automatic certificates (ports 80 and 443 must reach this server):\n' "$n"
		printf '       curl -fsSL %s | sh -s -- --acme-email you@example.com\n' "$INSTALL_URL"
		n=$((n + 1))
	fi
	firewall_ports="$HTTP_PORT/tcp"
	if [ "$TLS" = on ]; then firewall_ports="$firewall_ports $HTTPS_PORT/tcp $HTTPS_PORT/udp"; fi
	if [ "$DASHBOARD" = yes ] && [ "$DASHBOARD_BIND" != 127.0.0.1 ]; then firewall_ports="$firewall_ports $DASHBOARD_PORT/tcp"; fi
	if have_root ufw && as_root ufw status 2>/dev/null | grep -q '^Status: active'; then
		printf '  %s. ufw is on; open the ports:\n' "$n"
		for p in $firewall_ports; do printf '       sudo ufw allow %s\n' "$p"; done
	elif have_root firewall-cmd && as_root firewall-cmd --state >/dev/null 2>&1; then
		printf '  %s. firewalld is on; open the ports:\n' "$n"
		for p in $firewall_ports; do printf '       sudo firewall-cmd --permanent --add-port=%s\n' "$p"; done
		printf '       sudo firewall-cmd --reload\n'
	fi

	printf '\n%sUseful commands%s\n' "$BOLD" "$RESET"
	if [ "$MODE" = native ]; then
		printf '  %-11s %s\n' Status "sudo systemctl status ayana ayana-dashboard"
		printf '  %-11s %s\n' Logs "sudo journalctl -u ayana -f"
	else
		printf '  %-11s %s\n' Status "sudo docker ps --filter label=com.docker.compose.project=ayana"
		printf '  %-11s %s\n' Logs "sudo docker logs -f ayana-ayana-1"
	fi
	printf '  %-11s %s\n' Update "curl -fsSL $INSTALL_URL | sh"
	printf '  %-11s %s\n' Uninstall "curl -fsSL $INSTALL_URL | sh -s -- --uninstall"
	printf '\n'
}

# ---------------------------------------------------------------------------------------
# Uninstall
# ---------------------------------------------------------------------------------------

uninstall() {
	if [ "$INSTALLED_BEFORE" = 0 ] && ! as_root test -f /etc/systemd/system/ayana.service && ! as_root test -d "$DIR"; then
		info "Ayana is not installed here (no $CONF_FILE, no ayana.service, no $DIR)."
		exit 0
	fi
	if [ "$PURGE" = 1 ]; then
		if [ "$MODE" = native ]; then
			gone="$DIR, $DATA_DIR (the database, certificates and the local CA), $CONF_DIR and the ayana user"
		else
			gone="$DIR, the Docker volume ayana_ayana-data (the database, certificates and the local CA) and $CONF_DIR"
		fi
		printf '\nThis deletes %s.\nIt cannot be undone.\n' "$gone"
		if ! ask_yes "Delete everything?"; then
			die "Nothing was removed."
		fi
	fi

	if [ "$MODE" = native ]; then
		step "Stopping and removing the services"
		for unit in ayana-dashboard ayana; do
			if as_root test -f "/etc/systemd/system/$unit.service"; then
				as_root systemctl disable -q --now "$unit.service" 2>/dev/null || true
				as_root rm -f "/etc/systemd/system/$unit.service"
				ok "Removed $unit.service"
			fi
		done
		as_root systemctl daemon-reload 2>/dev/null || true
		as_root rm -f /usr/local/bin/ayana /usr/local/bin/ayana-cli
		ok "Removed /usr/local/bin/ayana and ayana-cli"
	else
		step "Stopping and removing the containers"
		down_flags=''
		if [ "$PURGE" = 1 ]; then down_flags=-v; fi
		if have docker; then
			# shellcheck disable=SC2086
			if as_root test -f "$SRC/docker-compose.yml" && as_root test -f "$DIR/docker-compose.override.yml" && as_root test -f "$DIR/docker.env"; then
				compose down $down_flags || warn "docker compose down failed; check with: sudo docker ps"
			else
				as_root docker compose -p ayana down $down_flags || warn "docker compose down failed; check with: sudo docker ps"
			fi
			as_root docker image rm ayana:latest ayana-dashboard:latest >/dev/null 2>&1 || true
			ok "Removed the containers and images"
		else
			warn "Docker is not installed, so there are no containers to remove."
		fi
	fi

	step "Removing files"
	as_root rm -rf "$DIR"
	ok "Removed $DIR"
	if [ "$PURGE" = 1 ]; then
		if [ "$MODE" = native ]; then
			as_root rm -rf "$DATA_DIR"
			ok "Removed $DATA_DIR"
			if ! id ayana >/dev/null 2>&1; then
				:
			elif as_root userdel ayana 2>/dev/null; then
				ok "Removed the ayana user"
			else
				warn "Could not remove the ayana user; do it with: sudo userdel ayana"
			fi
		fi
		as_root rm -rf "$CONF_DIR"
		ok "Removed $CONF_DIR"
		printf '\n%sAyana is removed, data included.%s\n\n' "$GREEN$BOLD" "$RESET"
	else
		printf '\n%sAyana is removed.%s\n' "$GREEN$BOLD" "$RESET"
		if [ "$MODE" = native ]; then
			printf 'Kept the data in %s and the settings in %s;\n' "$DATA_DIR" "$CONF_DIR"
		else
			printf 'Kept the data in the Docker volume ayana_ayana-data and the settings in %s;\n' "$CONF_DIR"
		fi
		printf 'installing again picks them up. To delete them too:\n'
		printf '  curl -fsSL %s | sh -s -- --uninstall --purge\n\n' "$INSTALL_URL"
		if [ "$MODE" = docker ]; then
			printf 'The Docker network dokploy-network stays; other projects may use it.\n\n'
		fi
	fi
}

# ---------------------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------------------

main() {
	set -eu
	umask 022

	REPO_DEFAULT=https://github.com/YCR17/Ayana.git
	INSTALL_URL=https://raw.githubusercontent.com/YCR17/Ayana/main/install.sh
	CONF_DIR=/etc/ayana
	CONF_FILE=/etc/ayana/install.conf
	NODE_MAJOR=22
	NODE_MIN=22.14.0
	PNPM_FALLBACK=11.0.9
	STEP_N=0 CURRENT_STEP=starting DIED=0 TMP_DIR='' IS_ROOT=0

	setup_colors
	trap on_exit EXIT
	trap 'exit 130' INT
	trap 'exit 143' TERM

	parse_args "$@"
	printf '%sAyana installer%s  %shttps://github.com/YCR17/Ayana%s\n' "$BOLD" "$RESET" "$DIM" "$RESET"

	TMP_DIR=$(mktemp -d 2>/dev/null) || die "Could not create a temporary folder (mktemp -d failed)."
	check_system
	load_saved
	resolve_options

	if [ "$ACTION" = uninstall ]; then
		uninstall
		exit 0
	fi

	if [ -n "${SAVED_MODE-}" ] && [ "$SAVED_MODE" != "$MODE" ]; then
		die "Ayana is installed here in $SAVED_MODE mode; this run asks for $MODE." \
			"To switch, remove it first (its data stays):" \
			"  curl -fsSL $INSTALL_URL | sh -s -- --uninstall" \
			"The two modes keep their data apart, in $DATA_DIR and in a Docker volume."
	fi
	if [ "$INSTALLED_BEFORE" = 1 ]; then
		ok "Updating the install in $DIR ($MODE mode, settings from $CONF_FILE)"
	else
		ok "New install: $MODE mode in $DIR"
	fi

	WAS_RUNNING=0
	if [ "$MODE" = native ]; then
		if [ -x /usr/local/bin/ayana ]; then WAS_RUNNING=1; fi
		install_native
	else
		if have docker && [ -n "$(as_root docker ps -aq --filter label=com.docker.compose.project=ayana 2>/dev/null)" ]; then WAS_RUNNING=1; fi
		install_docker
	fi
}

main "$@"
