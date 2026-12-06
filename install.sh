#!/bin/sh
# Ayana installer for Linux: install, update, check for updates or remove Ayana on a server.
#
#   curl -fsSL https://raw.githubusercontent.com/YCR17/Ayana/main/install.sh | sh
#
# With options (everything after `sh -s --` goes to the installer; --help lists them):
#
#   curl -fsSL https://raw.githubusercontent.com/YCR17/Ayana/main/install.sh | sh -s -- --acme-email you@example.com
#
# Ayana is one file: the proxy, the firewall, HTTPS, the API and the dashboard. The installer
# gets it from the newest GitHub release (checked against its SHA-256 sum), or, while a
# repository has no release yet, builds it from source on this server. Then it runs in one of
# two ways:
#
#   native (default)  A systemd service under its own "ayana" system user, with the data in
#                     /var/lib/ayana.
#   docker            The repository's docker-compose.yml, with the ports published on this host.
#
# Updating: run it again, or run `sudo ayana-update` (the installer leaves it in
# /usr/local/bin). It keeps the settings of the last run (/etc/ayana/install.conf), copies the
# database first, and puts the old version back if the new one does not start.
# `--check` only says whether there is anything newer. `--uninstall` removes Ayana and keeps
# its data; `--uninstall --purge` deletes the data too.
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

Ayana is one program: proxy, firewall, HTTPS, API and dashboard. The installer downloads the
newest release, or builds it from source on this server while there is no release yet.

How to run it
  --mode native|docker    native (default): a systemd service run by the "ayana" user,
                          data in /var/lib/ayana.
                          docker: the repository's docker-compose.yml, ports published here.
  --from auto|release|source
                          where the program comes from (default: auto, a release when there
                          is one, else source)
  --version TAG           the release to install, such as v1.2.3 (default: the newest).
                          With --from source it is a branch, tag or full commit hash
                          (default: main). --ref and --branch mean the same.
  --repo URL              Git repository (default: $REPO_DEFAULT)
  --dir PATH              install folder: copies of the program, source, build tools
                          (default: /opt/ayana)
  --data-dir PATH         native mode: database, certificates, local CA (default: /var/lib/ayana)

Network
  --http-port N           where visitors connect over HTTP (default: 80)
  --acme-email EMAIL      email for the Let's Encrypt / ZeroSSL account; turns on HTTPS
  --https                 HTTPS with automatic certificates (works without an email too)
  --https-port N          where visitors connect over HTTPS and HTTP/3 (default: 443)
  --no-https              plain HTTP only (the default), e.g. behind a proxy that does HTTPS
  --admin-port N          the dashboard and its API (default: 9090). --api-port is the same.
  --admin-bind ADDR       where the dashboard listens (default: 0.0.0.0, every address;
                          127.0.0.1 keeps it to this machine, reach it over an SSH tunnel)
  --public-ip LIST        this server's public address(es), comma-separated, for the DNS
                          records the dashboard shows (default: the engine finds them)
  --trusted-proxies LIST  proxies whose X-Forwarded-* and CF-* headers are believed
                          (default: 127.0.0.0/8,::1)
  --demo, --no-demo       sample backends and sample sites in an empty database

Updating and removing
  (run it again)          update to the newest release, keeping your settings. Also:
                          sudo ayana-update
  --check                 only say whether a newer version exists; change nothing
  --update                like running it again, but refuses to start a new install
  --rebuild               install again even when this version is already there
  --uninstall             remove Ayana but keep its data and settings
  --purge                 with --uninstall: also delete the data, settings and the ayana user
  -y, --yes               don't ask before deleting (needed for --purge without a terminal)
  -h, --help              this help

Each option can also be set as an environment variable for sh:
  curl -fsSL $INSTALL_URL | AYANA_MODE=docker sh

  AYANA_MODE  AYANA_FROM  AYANA_REF  AYANA_REPO  AYANA_DIR  AYANA_DATA_DIR  AYANA_HTTP_PORT
  AYANA_TLS (on|off)  AYANA_HTTPS_PORT  AYANA_ACME_EMAIL  AYANA_ADMIN_PORT  AYANA_ADMIN_BIND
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

# host:port for a listener, with an IPv6 host in brackets.
listen_addr() {
	printf '%s:%s' "$(url_host "$1")" "$2"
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
	ACTION=install PURGE=0 ASSUME_YES=0 REBUILD=0 OLD_OPTION_NOTES=''
	while [ $# -gt 0 ]; do
		case $1 in
			--*=*)
				opt_name=${1%%=*} opt_value=${1#*=}
				shift
				set -- "$opt_name" "$opt_value" "$@"
				continue
				;;
			--mode) need_value "$@"; ARG_MODE=$2; shift ;;
			--from) need_value "$@"; ARG_FROM=$2; shift ;;
			--ref | --branch | --version) need_value "$@"; ARG_REF=$2; shift ;;
			--repo) need_value "$@"; ARG_REPO=$2; shift ;;
			--dir) need_value "$@"; ARG_DIR=$2; shift ;;
			--data-dir) need_value "$@"; ARG_DATA_DIR=$2; shift ;;
			--http-port) need_value "$@"; ARG_HTTP_PORT=$2; shift ;;
			--https-port) need_value "$@"; ARG_HTTPS_PORT=$2; shift ;;
			--acme-email) need_value "$@"; ARG_ACME_EMAIL=$2; shift ;;
			--admin-port | --api-port) need_value "$@"; ARG_ADMIN_PORT=$2; shift ;;
			--admin-bind) need_value "$@"; ARG_ADMIN_BIND=$2; shift ;;
			--public-ip) need_value "$@"; ARG_PUBLIC_IP=$2; shift ;;
			--trusted-proxies) need_value "$@"; ARG_TRUSTED_PROXIES=$2; shift ;;
			# From before the dashboard moved into the program: they still work.
			--dashboard-port) need_value "$@"; ARG_ADMIN_PORT=$2; OLD_OPTION_NOTES="$OLD_OPTION_NOTES --dashboard-port(now --admin-port)"; shift ;;
			--dashboard-bind) need_value "$@"; ARG_ADMIN_BIND=$2; OLD_OPTION_NOTES="$OLD_OPTION_NOTES --dashboard-bind(now --admin-bind)"; shift ;;
			--dashboard | --no-dashboard) OLD_OPTION_NOTES="$OLD_OPTION_NOTES $1(the dashboard is part of Ayana now)" ;;
			--https) ARG_TLS=on ;;
			--no-https) ARG_TLS=off ;;
			--demo) ARG_DEMO=true ;;
			--no-demo) ARG_DEMO=false ;;
			--rebuild) REBUILD=1 ;;
			--check) ACTION=check ;;
			--update) ACTION=update ;;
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
	# An install from before the dashboard moved into the program kept the dashboard on its own
	# port (3000) and the API on 127.0.0.1:9090. Both are one address now; keep the one people
	# open in their browser.
	MIGRATING=0
	admin_port_default=9090 admin_bind_default=0.0.0.0
	if [ -z "${SAVED_ADMIN_PORT+x}" ] && [ -n "${SAVED_API_PORT-}" ]; then
		MIGRATING=1
		if [ "${SAVED_DASHBOARD-yes}" = yes ]; then
			admin_port_default=${SAVED_DASHBOARD_PORT:-3000}
			admin_bind_default=${SAVED_DASHBOARD_BIND:-0.0.0.0}
		else
			admin_port_default=$SAVED_API_PORT
			admin_bind_default=127.0.0.1
		fi
	fi

	opt MODE native
	opt FROM auto
	opt REF ''
	opt REPO "$REPO_DEFAULT"
	opt DIR /opt/ayana
	opt DATA_DIR /var/lib/ayana
	opt HTTP_PORT 80
	opt TLS off
	opt HTTPS_PORT 443
	opt ACME_EMAIL ''
	opt ADMIN_PORT "$admin_port_default"
	opt ADMIN_BIND "$admin_bind_default"
	opt PUBLIC_IP ''
	opt TRUSTED_PROXIES '127.0.0.0/8,::1'
	opt DEMO false
	# What the last run installed (not an option): `--check` and Docker mode compare against it.
	LAST_VERSION=${SAVED_LAST_VERSION-}

	# The old installer's default branch said "main": that meant "the newest", which is now the
	# newest release.
	if [ -z "${SAVED_FROM+x}" ] && [ "$FROM_REF" = saved ] && [ "$REF" = main ]; then
		REF=''
	fi

	# An email given this time turns HTTPS on, unless this run also says otherwise.
	if [ -n "$ACME_EMAIL" ] && [ "$FROM_ACME_EMAIL" = new ] && [ "$FROM_TLS" != new ]; then
		TLS=on
	fi

	case $MODE in
		native | docker) ;;
		*) die "--mode must be native or docker, not '$MODE'." ;;
	esac
	case $FROM in
		auto | release | source) ;;
		*) die "--from must be auto, release or source, not '$FROM'." ;;
	esac
	case $TLS in
		on | yes | true | 1) TLS=on ;;
		off | no | false | 0 | '') TLS=off ;;
		*) die "AYANA_TLS must be on or off, not '$TLS'." ;;
	esac
	case $DEMO in
		true | yes | on | 1) DEMO=true ;;
		false | no | off | 0 | '') DEMO=false ;;
		*) die "AYANA_DEMO must be true or false, not '$DEMO'." ;;
	esac
	case $REF in
		-* | *[!A-Za-z0-9._/-]*) die "--version must be a release tag (v1.2.3), or with --from source a branch, tag or full commit hash, not '$REF'." ;;
	esac
	case $REPO in
		'' | -* | *[[:space:]]* | *\'* | *\"*) die "--repo must be a Git URL, not '$REPO'." ;;
	esac
	DIR=${DIR%/} DATA_DIR=${DATA_DIR%/}
	check_dir_value --dir "$DIR"
	check_dir_value --data-dir "$DATA_DIR"
	check_port_value --http-port "$HTTP_PORT"
	check_port_value --https-port "$HTTPS_PORT"
	check_port_value --admin-port "$ADMIN_PORT"
	if [ -n "$ACME_EMAIL" ]; then
		case $ACME_EMAIL in
			*[[:space:]]* | *\'* | *\"* | *\\*) die "--acme-email doesn't look like an email address: '$ACME_EMAIL'." ;;
			?*@?*.?*) ;;
			*) die "--acme-email doesn't look like an email address: '$ACME_EMAIL'." ;;
		esac
	fi
	case $ADMIN_BIND in
		'' | *[!0-9A-Fa-f.:]*) die "--admin-bind must be an IP address such as 0.0.0.0 or 127.0.0.1, not '$ADMIN_BIND'." ;;
	esac
	case $PUBLIC_IP in
		*[!0-9A-Fa-f.:,]*) die "--public-ip must be IP addresses separated by commas, not '$PUBLIC_IP'." ;;
	esac
	case $TRUSTED_PROXIES in
		*[!0-9A-Fa-f.:/,]*) die "--trusted-proxies must be addresses or CIDRs separated by commas, not '$TRUSTED_PROXIES'." ;;
	esac

	# Two listeners on one port can't both start.
	ports="$HTTP_PORT $ADMIN_PORT"
	if [ "$TLS" = on ]; then ports="$ports $HTTPS_PORT"; fi
	seen=' '
	for p in $ports; do
		case $seen in
			*" $p "*) die "Port $p is set for two things at once." "Give each of --http-port, --https-port and --admin-port its own port." ;;
		esac
		seen="$seen$p "
	done

	SRC=$DIR/src
	NEW_DIR=$DIR/build/new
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
		for key in MODE FROM REF REPO DIR DATA_DIR HTTP_PORT TLS HTTPS_PORT ACME_EMAIL ADMIN_PORT ADMIN_BIND PUBLIC_IP TRUSTED_PROXIES DEMO LAST_VERSION; do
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

# Only a build from source needs this much; a release is a download of a few megabytes.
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
	engine_running=0
	if [ "$MODE" = native ]; then
		if as_root systemctl is-active --quiet ayana 2>/dev/null; then engine_running=1; fi
	elif [ -n "$(as_root docker ps -q --filter label=com.docker.compose.project=ayana 2>/dev/null)" ]; then
		engine_running=1
	fi
	saved_https=''
	if [ "${SAVED_TLS-}" = on ]; then saved_https=${SAVED_HTTPS_PORT-}; fi
	# An install from before the dashboard moved in answered on its dashboard port.
	saved_admin=${SAVED_ADMIN_PORT-}
	if [ -z "$saved_admin" ] && [ "$MIGRATING" = 1 ]; then saved_admin=$ADMIN_PORT; fi
	check_port "$HTTP_PORT" "${SAVED_HTTP_PORT-}" "$engine_running" "visitors over HTTP" --http-port
	if [ "$TLS" = on ]; then
		check_port "$HTTPS_PORT" "$saved_https" "$engine_running" "visitors over HTTPS" --https-port
	fi
	check_port "$ADMIN_PORT" "$saved_admin" "$engine_running" "the dashboard and its API" --admin-port
	ok "Ports are free: $ports"
	if [ "$TLS" = on ] && { [ "$HTTP_PORT" != 80 ] || [ "$HTTPS_PORT" != 443 ]; }; then
		warn "HTTPS is on with ports $HTTP_PORT and $HTTPS_PORT." \
			"Let's Encrypt checks domains on ports 80 and 443, so certificates only come when" \
			"something forwards those ports here."
	fi
}

# ---------------------------------------------------------------------------------------
# Which version: a release, or the source
# ---------------------------------------------------------------------------------------

# The releases page of the repository, when it is on GitHub.
release_base() {
	case $REPO in
		https://github.com/*/*) printf '%s/releases' "${REPO%.git}" ;;
		*) return 1 ;;
	esac
}

# The tag of the newest release: /releases/latest redirects to /releases/tag/<tag>.
latest_tag() {
	base=$(release_base) || return 1
	final=$(curl -fsSIL --retry 2 --connect-timeout 15 -o /dev/null -w '%{url_effective}' "$base/latest" 2>/dev/null) || return 1
	case $final in
		*/releases/tag/*) printf '%s' "${final##*/}" ;;
		*) return 1 ;;
	esac
}

release_has() {
	base=$(release_base) || return 1
	curl -fsSIL --retry 2 --connect-timeout 15 -o /dev/null "$base/download/$1/SHA256SUMS" 2>/dev/null
}

# Sets SOURCE_KIND (release or source) and, for a release, TAG.
choose_source() {
	SOURCE_KIND='' TAG=''
	if [ "$FROM" = source ]; then
		SOURCE_KIND=source
		return 0
	fi
	want=''
	case $REF in
		'' | latest) ;;
		v[0-9]*) want=$REF ;;
		*)
			if [ "$FROM" = release ]; then
				die "--version $REF is not a release tag (such as v1.2.3)."
			fi
			info "'$REF' is a branch or commit, not a release: building from source."
			SOURCE_KIND=source
			return 0
			;;
	esac
	if [ -z "$want" ]; then
		want=$(latest_tag) || want=''
	fi
	if [ -n "$want" ] && release_has "$want"; then
		SOURCE_KIND=release TAG=$want
		return 0
	fi
	if [ "$FROM" = release ]; then
		die "There is no release${want:+ $want} (or $REPO is not on GitHub)." "Look at: $(release_base 2>/dev/null || printf '%s' "$REPO")"
	fi
	info "No release of Ayana to download${want:+ ($want)} yet: building it from source on this server."
	SOURCE_KIND=source
}

# The version of the Ayana running here: "ayana v1.2.3 linux/amd64" says v1.2.3.
current_version() {
	if [ "$MODE" = native ]; then
		if as_root test -x /usr/local/bin/ayana; then
			as_root /usr/local/bin/ayana version 2>/dev/null | awk 'NR == 1 { print $2 }' || true
		fi
	else
		printf '%s' "${SAVED_LAST_VERSION-}"
	fi
}

# --check: what is installed, what is newest, and whether they differ.
check_for_update() {
	step "Checking for updates"
	CURRENT_VERSION=$(current_version)
	if [ "$INSTALLED_BEFORE" = 0 ] && [ -z "$CURRENT_VERSION" ]; then
		info "Ayana is not installed here."
	else
		ok "Installed: ${CURRENT_VERSION:-an older version without a version number}"
	fi
	ensure_commands curl
	choose_source
	if [ "$SOURCE_KIND" = release ]; then
		newest=$TAG
		ok "Newest release: $newest"
	else
		wanted=${REF:-main}
		ensure_commands git
		newest_commit=$(git ls-remote "$REPO" "$wanted" 2>/dev/null | awk 'NR == 1 { print substr($1, 1, 7) }')
		if [ -z "$newest_commit" ]; then
			die "Could not look up '$wanted' in $REPO." "Check this server's internet connection and the --version/--repo you gave."
		fi
		newest=$wanted-$newest_commit
		ok "Newest source ($wanted): $newest_commit"
	fi
	printf '\n'
	if [ "$CURRENT_VERSION" = "$newest" ]; then
		printf '%sAyana is up to date (%s).%s\n\n' "$GREEN$BOLD" "$newest" "$RESET"
	else
		printf '%sThere is a newer version: %s%s\n' "$BOLD" "$newest" "$RESET"
		printf 'Update with:  sudo ayana-update   (or: curl -fsSL %s | sh)\n\n' "$INSTALL_URL"
	fi
}

# A release: download, verify against SHA256SUMS, unpack into $NEW_DIR.
fetch_release() {
	base=$(release_base)
	info "Downloading Ayana $TAG for linux/$ARCH ..."
	download "$base/download/$TAG/SHA256SUMS" "$TMP_DIR/SHA256SUMS"
	file=ayana_linux_$ARCH.tar.gz
	sum=$(awk -v f="$file" '$2 == f || $2 == "*" f { print $1; exit }' "$TMP_DIR/SHA256SUMS")
	if [ -z "$sum" ]; then
		die "Release $TAG has no $file." "It may not be built for this processor. Try --from source."
	fi
	download "$base/download/$TAG/$file" "$TMP_DIR/$file"
	check_sha256 "$TMP_DIR/$file" "$sum"
	as_root rm -rf "$NEW_DIR"
	as_root mkdir -p "$NEW_DIR"
	as_root tar --no-same-owner -C "$NEW_DIR" -xzf "$TMP_DIR/$file" ayana ayana-cli
	NEW_VERSION=$TAG
	ok "Ayana $TAG (checksum verified)"
}

# ---------------------------------------------------------------------------------------
# Source
# ---------------------------------------------------------------------------------------

get_source() {
	wanted=${SRC_REF:-${REF:-main}}
	if as_root test -d "$SRC/.git"; then
		info "Updating $SRC from $REPO ($wanted) ..."
		as_root git -C "$SRC" remote set-url origin "$REPO"
	else
		info "Downloading $REPO ($wanted) into $SRC ..."
		as_root mkdir -p "$SRC"
		as_root git -c init.defaultBranch=main -C "$SRC" init -q
		as_root git -C "$SRC" remote add origin "$REPO"
	fi
	if ! as_root git -C "$SRC" fetch -q --depth 1 origin "$wanted"; then
		die "Could not fetch '$wanted' from $REPO." \
			"Check that the branch, tag or full commit hash exists and that this server can reach it."
	fi
	as_root git -C "$SRC" checkout -q --force --detach FETCH_HEAD
	# Untracked files go; ignored ones (node_modules, the built dashboard) stay to speed up the next build.
	as_root git -C "$SRC" clean -q -fd
	COMMIT=$(as_root git -C "$SRC" rev-parse HEAD)
	SHORT_COMMIT=$(printf '%s' "$COMMIT" | cut -c1-7)
	case $wanted in
		v[0-9]*) NEW_VERSION=$wanted ;;
		*) NEW_VERSION=$wanted-$SHORT_COMMIT ;;
	esac
	ok "$wanted at $SHORT_COMMIT"
}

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
		die "The newest Go ($go_version) is older than the $need Ayana needs." "Pick an older --version, or install a newer Go yourself."
	fi
	ok "Go ${go_version#go} ($GO_BIN)"
}

# Node.js is only needed to build the dashboard that goes inside the program.
ensure_node() {
	NODE_BIN=''
	for cand in "$DIR/toolchain/node/bin/node" "$(command -v node 2>/dev/null || true)"; do
		if [ -z "$cand" ] || [ ! -x "$cand" ]; then continue; fi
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
		sh -c 'cd "$0" && exec "$@"' "$SRC" "$@"
}

# The dashboard, built to plain files in internal/webui/dist, where the Go build picks them up.
build_dashboard() {
	pnpm_version=$(sed -n 's/.*"packageManager": *"pnpm@\([0-9.]*\)".*/\1/p' "$SRC/apps/dashboard/package.json" 2>/dev/null)
	pnpm_version=${pnpm_version:-$PNPM_FALLBACK}
	info "Installing the dashboard's packages (pnpm $pnpm_version) ..."
	if ! in_src corepack "pnpm@$pnpm_version" install --frozen-lockfile --filter 'dashboard...'; then
		die "Installing the dashboard's packages failed." "pnpm's message is above. Running the installer again often gets past network hiccups."
	fi
	info "Building the dashboard ..."
	if ! in_src corepack "pnpm@$pnpm_version" --filter dashboard build; then
		die "Building the dashboard failed." \
			"The message is above. If the build was 'killed', the server ran out of memory:" \
			"add swap and run the installer again."
	fi
	if ! as_root test -f "$SRC/internal/webui/dist/index.html"; then
		die "The dashboard build left no internal/webui/dist/index.html." "Check the build output above."
	fi
	ok "Built the dashboard"
}

build_engine() {
	as_root mkdir -p "$NEW_DIR" "$DIR/cache/home"
	info "Compiling ./cmd/ayana and ./cmd/ayana-cli (a few minutes the first time) ..."
	for cmd in ayana ayana-cli; do
		flags="-s -w"
		if [ "$cmd" = ayana ]; then flags="-s -w -X main.version=$NEW_VERSION"; fi
		if ! in_src env CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="$flags" -o "$NEW_DIR/$cmd" "./cmd/$cmd"; then
			die "Building $cmd failed." \
				"The Go compiler's message is above. If it says 'signal: killed', the server ran" \
				"out of memory: add swap and run the installer again."
		fi
	done
	ok "Built ayana $NEW_VERSION and ayana-cli"
}

# ---------------------------------------------------------------------------------------
# Native mode: user, files, systemd
# ---------------------------------------------------------------------------------------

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

# Before the dashboard moved into the program it ran as a second service on Node.js.
remove_old_dashboard() {
	if as_root test -f /etc/systemd/system/ayana-dashboard.service; then
		as_root systemctl disable -q --now ayana-dashboard.service 2>/dev/null || true
		as_root rm -f /etc/systemd/system/ayana-dashboard.service
		UNITS_CHANGED=1
		ok "Removed the old separate dashboard service (Ayana serves the dashboard itself now)"
	fi
	as_root rm -rf "$DIR/dashboard" "$DIR/dashboard.old" "$DIR/dashboard.new" "$DIR/build/stamp"
}

write_native_files() {
	ensure_user

	# The data: database, certificates, ACME accounts, the local CA's key.
	as_root mkdir -p "$DATA_DIR"
	as_root chown -R ayana:ayana "$DATA_DIR"
	as_root chmod 0750 "$DATA_DIR"
	ok "Data folder $DATA_DIR (owner ayana, mode 750)"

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
		printf 'AYANA_ADMIN=%s\n' "$(listen_addr "$ADMIN_BIND" "$ADMIN_PORT")"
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
Description=Ayana edge: reverse proxy, firewall, HTTPS, the API and the dashboard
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
	if [ "$PUT_CHANGED" = 1 ]; then UNITS_CHANGED=1 ENGINE_CONFIG_CHANGED=1; fi
	ok "systemd unit /etc/systemd/system/ayana.service"

	# `sudo ayana-update` runs this installer again with whatever options follow it.
	f=$TMP_DIR/ayana-update
	{
		printf '%s\n' '#!/bin/sh' \
			"# Updates Ayana: runs the installer again, which keeps your settings. Written by the" \
			"# installer. Try:  ayana-update --check   (only says whether there is something newer)" \
			"exec sh -c 'curl -fsSL \"\$0\" | sh -s -- \"\$@\"' $(shell_quote "$INSTALL_URL") \"\$@\""
	} >"$f"
	put_file "$f" /usr/local/bin/ayana-update 0755
	ok "Update command: ayana-update"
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

# The database before an update, so a version that migrates it can be undone. The three newest
# copies are kept. The engine is stopped when this runs, so the file is whole.
backup_database() {
	if ! as_root test -f "$DATA_DIR/ayana.db"; then
		return 0
	fi
	dest=$DATA_DIR/backups
	stamp=$(date +%Y%m%d-%H%M%S)
	as_root mkdir -p "$dest"
	as_root cp -p "$DATA_DIR/ayana.db" "$dest/ayana-$stamp.db"
	as_root chown -R ayana:ayana "$dest"
	as_root chmod 0700 "$dest"
	# shellcheck disable=SC2016
	as_root sh -c 'ls -1t "$1"/ayana-*.db 2>/dev/null | tail -n +4 | while read -r old; do rm -f "$old"; done' sh "$dest"
	DB_COPY=$dest/ayana-$stamp.db
	ok "Copied the database to $DB_COPY"
}

install_binary() {
	as_root install -m 0755 "$NEW_DIR/$1" "/usr/local/bin/$1.new"
	as_root mv -f "/usr/local/bin/$1.new" "/usr/local/bin/$1"
}

start_native() {
	if [ "$UNITS_CHANGED" = 1 ]; then
		as_root systemctl daemon-reload
	fi
	as_root systemctl enable -q ayana.service

	SWAPPED=0 DB_COPY=''
	if [ "$HAVE_NEW" = 1 ]; then
		HAD_BINARY=0
		if as_root test -x /usr/local/bin/ayana; then HAD_BINARY=1; fi
		if [ "$HAD_BINARY" = 1 ]; then
			info "Stopping Ayana to switch versions (visitors wait a few seconds) ..."
			as_root systemctl stop ayana.service 2>/dev/null || true
			backup_database
			as_root cp -p /usr/local/bin/ayana "$DIR/build/ayana.prev"
			as_root cp -p /usr/local/bin/ayana-cli "$DIR/build/ayana-cli.prev" 2>/dev/null || true
		fi
		install_binary ayana
		install_binary ayana-cli
		as_root rm -rf "$NEW_DIR"
		SWAPPED=$HAD_BINARY
		ok "Installed /usr/local/bin/ayana ($NEW_VERSION)"
	fi

	if [ "$HAVE_NEW" = 1 ] || [ "$ENGINE_CONFIG_CHANGED" = 1 ] || ! as_root systemctl is-active --quiet ayana; then
		info "Starting Ayana (ayana.service) ..."
		as_root systemctl restart ayana.service
	fi
	health_url=http://$(local_url_host "$ADMIN_BIND"):$ADMIN_PORT/v1/auth/status
	if wait_http "$health_url" 40; then
		ok "Ayana is running (ayana.service)"
		return 0
	fi

	show_journal ayana
	if [ "$SWAPPED" = 1 ] && as_root test -x "$DIR/build/ayana.prev"; then
		warn "$NEW_VERSION did not start. Putting ${CURRENT_VERSION:-the previous version} back ..."
		as_root cp -p "$DIR/build/ayana.prev" /usr/local/bin/ayana.new
		as_root mv -f /usr/local/bin/ayana.new /usr/local/bin/ayana
		if as_root test -x "$DIR/build/ayana-cli.prev"; then
			as_root cp -p "$DIR/build/ayana-cli.prev" /usr/local/bin/ayana-cli.new
			as_root mv -f /usr/local/bin/ayana-cli.new /usr/local/bin/ayana-cli
		fi
		as_root systemctl restart ayana.service
		if wait_http "$health_url" 40; then
			die "The update to $NEW_VERSION failed; ${CURRENT_VERSION:-the previous version} is running again." \
				"The log of the new version is above. Nothing was lost${DB_COPY:+; the database was copied to $DB_COPY first}." \
				"Tell us what it says: https://github.com/YCR17/Ayana/issues"
		fi
		die "The update to $NEW_VERSION failed, and the previous version did not start either." \
			"Its log:  sudo journalctl -u ayana -e" \
			"${DB_COPY:+The database was copied to $DB_COPY before the update; copy it back over $DATA_DIR/ayana.db to undo a migration.}"
	fi
	die "Ayana did not come up (its dashboard and API on $health_url do not answer)." \
		"Its log is above. Check it later with:  sudo journalctl -u ayana -e"
}

# Get the program (a release or a build from source) into $NEW_DIR, unless it is already here.
get_program() {
	CURRENT_VERSION=$(current_version)
	HAVE_NEW=0
	if [ "$SOURCE_KIND" = release ]; then
		NEW_VERSION=$TAG
		if [ "$REBUILD" = 0 ] && [ "$CURRENT_VERSION" = "$NEW_VERSION" ]; then
			ok "Already at $NEW_VERSION (--rebuild installs it again)"
			return 0
		fi
		fetch_release
		HAVE_NEW=1
		return 0
	fi

	check_resources
	ensure_commands git
	get_source
	if [ "$REBUILD" = 0 ] && [ "$CURRENT_VERSION" = "$NEW_VERSION" ]; then
		ok "Already at $NEW_VERSION (--rebuild builds it again)"
		return 0
	fi
	ensure_go
	NODE_BIN=''
	ensure_node
	build_dashboard
	build_engine
	HAVE_NEW=1
}

install_native() {
	if [ ! -d /run/systemd/system ]; then
		die "The native mode needs systemd, and this machine doesn't run it." \
			"Use the Docker mode instead:" \
			"  curl -fsSL $INSTALL_URL | sh -s -- --mode docker"
	fi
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
	ensure_commands curl tar gzip sha256sum

	step "Choosing the version"
	choose_source
	ENGINE_CONFIG_CHANGED=0 UNITS_CHANGED=0
	if [ "$SOURCE_KIND" = release ]; then
		ok "Release $TAG"
	else
		ok "Source: ${REF:-main} of $REPO"
	fi

	step "Getting Ayana"
	as_root mkdir -p "$DIR/build"
	get_program

	step "Setting up the ayana user, folders and service"
	remove_old_dashboard
	write_native_files

	step "Starting Ayana"
	start_native

	LAST_VERSION=${NEW_VERSION:-$CURRENT_VERSION}
	save_conf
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
		printf 'AYANA_VERSION=%s\n' "$NEW_VERSION"
		printf '%s\n' "" "# DB-IP Lite CSV files for the country and network filter; inside the container" \
			"# they are under /geoip (AYANA_GEOIP_COUNTRY=/geoip/... in local.env)."
		printf 'GEOIP_DIR=%s/geoip\n' "$DIR"
	} >"$f"
	as_root mkdir -p "$DIR/geoip"
	put_file "$f" "$DIR/docker.env" 0600
	ok "Settings $DIR/docker.env"

	if [ "$ADMIN_BIND" = 0.0.0.0 ]; then
		admin_publish=$ADMIN_PORT:9090
	else
		admin_publish=$(listen_addr "$ADMIN_BIND" "$ADMIN_PORT"):9090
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
		printf '%s\n' "      - \"$admin_publish\""
	} >"$f"
	put_file "$f" "$DIR/docker-compose.override.yml" 0644
	ok "Published ports $DIR/docker-compose.override.yml"

	# docker-compose.yml joins Dokploy's network; outside Dokploy it has to exist first.
	if ! as_root docker network inspect dokploy-network >/dev/null 2>&1; then
		as_root docker network create dokploy-network >/dev/null
		ok "Created the Docker network dokploy-network"
	fi

	f=$TMP_DIR/ayana-update
	{
		printf '%s\n' '#!/bin/sh' \
			"# Updates Ayana: runs the installer again, which keeps your settings. Written by the" \
			"# installer. Try:  ayana-update --check   (only says whether there is something newer)" \
			"exec sh -c 'curl -fsSL \"\$0\" | sh -s -- \"\$@\"' $(shell_quote "$INSTALL_URL") \"\$@\""
	} >"$f"
	put_file "$f" /usr/local/bin/ayana-update 0755
	ok "Update command: ayana-update"
}

install_docker() {
	step "Checking Docker"
	check_docker
	check_ports
	if [ "$FROM_DATA_DIR" = new ]; then
		warn "--data-dir only applies to the native mode; Docker keeps the data in the volume ayana_ayana-data."
	fi
	if [ "$FROM" = release ]; then
		warn "--from release does not apply to Docker: the image is built from the source here."
	fi
	save_conf

	step "Installing system packages"
	ensure_commands curl git

	step "Getting the source"
	CURRENT_VERSION=$(current_version)
	check_resources
	# Without a --version, the newest release when there is one (the image is built from its
	# source), else the main branch.
	if [ -z "$REF" ] && [ "$FROM" != source ]; then
		SRC_REF=$(latest_tag || true)
	fi
	get_source

	step "Writing the settings"
	write_docker_files

	step "Building and starting the container"
	info "docker compose up --build (the first build takes several minutes) ..."
	up_ok=0
	# --remove-orphans takes away the separate dashboard container of an older install.
	compose up -d --build --remove-orphans && up_ok=1
	if [ "$up_ok" != 1 ]; then
		die "docker compose could not build or start Ayana." "Its message is above. Logs:  sudo docker compose -p ayana logs"
	fi
	if ! wait_http "http://$(local_url_host "$ADMIN_BIND"):$ADMIN_PORT/v1/auth/status" 90; then
		compose logs --tail 40 ayana >&2 || true
		die "Ayana did not come up ($ADMIN_BIND:$ADMIN_PORT does not answer)." "Its log is above."
	fi
	ok "Ayana is running (container ayana-ayana-1)"

	LAST_VERSION=$NEW_VERSION
	save_conf
	summary
}

# ---------------------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------------------

summary() {
	CURRENT_STEP=summary
	host=$(url_host "$(server_address)")
	if [ "$ADMIN_BIND" = 0.0.0.0 ] || [ "$ADMIN_BIND" = :: ]; then
		dashboard_url=http://$host:$ADMIN_PORT
	else
		dashboard_url=http://$(url_host "$ADMIN_BIND"):$ADMIN_PORT
	fi
	visitors=http://$host
	if [ "$HTTP_PORT" != 80 ]; then visitors=$visitors:$HTTP_PORT; fi
	if [ "$TLS" = on ]; then
		visitors="$visitors and https://$host"
		if [ "$HTTPS_PORT" != 443 ]; then visitors=$visitors:$HTTPS_PORT; fi
	fi
	setup_needed=0
	if curl -fsS --max-time 5 "http://$(local_url_host "$ADMIN_BIND"):$ADMIN_PORT/v1/auth/status" 2>/dev/null | grep -q '"setup_needed":true'; then
		setup_needed=1
	fi
	if [ "$WAS_RUNNING" = 1 ]; then done_word=updated; else done_word=installed; fi
	if [ "$WAS_RUNNING" = 1 ] && [ "$HAVE_NEW" = 0 ] && [ "$MODE" = native ]; then done_word="up to date"; fi

	printf '\n%sAyana is %s and running.%s\n\n' "$GREEN$BOLD" "$done_word" "$RESET"
	printf '  %-11s %s\n' Dashboard "$dashboard_url"
	printf '  %-11s %s\n' Visitors "$visitors"
	if [ "$WAS_RUNNING" = 1 ] && [ -n "${CURRENT_VERSION-}" ] && [ "$CURRENT_VERSION" != "${NEW_VERSION-$CURRENT_VERSION}" ]; then
		printf '  %-11s %s (was %s)\n' Version "${NEW_VERSION:-$LAST_VERSION} ($MODE mode)" "$CURRENT_VERSION"
	else
		printf '  %-11s %s\n' Version "${NEW_VERSION:-$LAST_VERSION} ($MODE mode)"
	fi
	if [ "$MODE" = native ]; then
		printf '  %-11s %s\n' Data "$DATA_DIR"
		printf '  %-11s %s\n' Settings "$CONF_DIR/ayana.env (yours: $CONF_DIR/local.env)"
	else
		printf '  %-11s %s\n' Data "Docker volume ayana_ayana-data"
		printf '  %-11s %s\n' Settings "$DIR/docker.env (yours: $DIR/local.env)"
	fi
	if [ -n "${DB_COPY-}" ]; then
		printf '  %-11s %s\n' "DB copy" "$DB_COPY"
	fi
	if [ "$MIGRATING" = 1 ]; then
		printf '\n  %sThe dashboard and the API are one address now: %s.%s\n' "$BOLD" "$dashboard_url" "$RESET"
		printf '  The separate dashboard service is gone. If something calls the old API address\n'
		printf '  (127.0.0.1:%s), point it at the new one.\n' "${SAVED_API_PORT-9090}"
	fi
	if [ -n "$OLD_OPTION_NOTES" ]; then
		printf '\n  Old options still work, but changed:%s\n' "$OLD_OPTION_NOTES"
	fi

	printf '\n%sNext steps%s\n' "$BOLD" "$RESET"
	n=1
	if [ "$setup_needed" = 1 ]; then
		printf '  %s. Open %s and create the first account.\n' "$n" "$dashboard_url"
		printf '     Do it now: until then, whoever opens the dashboard first can create it.\n'
		n=$((n + 1))
	else
		printf '  %s. Open %s and sign in.\n' "$n" "$dashboard_url"
		n=$((n + 1))
	fi
	if [ "$ADMIN_BIND" = 127.0.0.1 ] || [ "$ADMIN_BIND" = ::1 ]; then
		printf '     From your own computer:  ssh -L %s:%s:%s you@%s\n' "$ADMIN_PORT" "$ADMIN_BIND" "$ADMIN_PORT" "$host"
		printf '     then open http://127.0.0.1:%s\n' "$ADMIN_PORT"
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
	if [ "$ADMIN_BIND" != 127.0.0.1 ]; then firewall_ports="$firewall_ports $ADMIN_PORT/tcp"; fi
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
		printf '  %-11s %s\n' Status "sudo systemctl status ayana"
		printf '  %-11s %s\n' Logs "sudo journalctl -u ayana -f"
		printf '  %-11s %s\n' Version "ayana version"
	else
		printf '  %-11s %s\n' Status "sudo docker ps --filter label=com.docker.compose.project=ayana"
		printf '  %-11s %s\n' Logs "sudo docker logs -f ayana-ayana-1"
	fi
	printf '  %-11s %s\n' "Is there new?" "sudo ayana-update --check"
	printf '  %-11s %s\n' Update "sudo ayana-update"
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
		step "Stopping and removing the service"
		for unit in ayana-dashboard ayana; do
			if as_root test -f "/etc/systemd/system/$unit.service"; then
				as_root systemctl disable -q --now "$unit.service" 2>/dev/null || true
				as_root rm -f "/etc/systemd/system/$unit.service"
				ok "Removed $unit.service"
			fi
		done
		as_root systemctl daemon-reload 2>/dev/null || true
		as_root rm -f /usr/local/bin/ayana /usr/local/bin/ayana-cli /usr/local/bin/ayana-update
		ok "Removed /usr/local/bin/ayana, ayana-cli and ayana-update"
	else
		step "Stopping and removing the containers"
		down_flags=''
		if [ "$PURGE" = 1 ]; then down_flags=-v; fi
		if have docker; then
			# shellcheck disable=SC2086
			if as_root test -f "$SRC/docker-compose.yml" && as_root test -f "$DIR/docker-compose.override.yml" && as_root test -f "$DIR/docker.env"; then
				compose down --remove-orphans $down_flags || warn "docker compose down failed; check with: sudo docker ps"
			else
				as_root docker compose -p ayana down --remove-orphans $down_flags || warn "docker compose down failed; check with: sudo docker ps"
			fi
			as_root docker image rm ayana:latest ayana-dashboard:latest >/dev/null 2>&1 || true
			ok "Removed the containers and images"
		else
			warn "Docker is not installed, so there are no containers to remove."
		fi
		as_root rm -f /usr/local/bin/ayana-update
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
	NEW_VERSION='' CURRENT_VERSION='' HAVE_NEW=0 DB_COPY='' SRC_REF='' LAST_VERSION=''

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
	if [ "$ACTION" = check ]; then
		check_for_update
		exit 0
	fi
	if [ "$ACTION" = update ] && [ "$INSTALLED_BEFORE" = 0 ]; then
		die "Ayana is not installed here, so there is nothing to update." \
			"Install it with:  curl -fsSL $INSTALL_URL | sh"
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
