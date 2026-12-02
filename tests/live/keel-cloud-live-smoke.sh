#!/usr/bin/env bash
set -euo pipefail

# Read-only live acceptance checks for managed Keel Hubs. This script never
# starts/stops a VM, changes Firestore, or changes Hub registration settings.
# It requires explicit resource and hostname inputs so it cannot silently
# inspect an unrelated project.

PROJECT_ID="${KEEL_LIVE_PROJECT_ID:-}"
ZONE="${KEEL_LIVE_ZONE:-us-central1-a}"
FIRST_INSTANCE="${KEEL_LIVE_FIRST_INSTANCE:-}"
FIRST_HOST="${KEEL_LIVE_FIRST_HOST:-}"
SECOND_INSTANCE="${KEEL_LIVE_SECOND_INSTANCE:-}"
SECOND_HOST="${KEEL_LIVE_SECOND_HOST:-}"
EXPECTED_VERSION="${KEEL_LIVE_VERSION:-0.128.0}"

die() {
  echo "live smoke failed: $*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

[[ -n "$PROJECT_ID" ]] || die "set KEEL_LIVE_PROJECT_ID explicitly"
[[ -n "$FIRST_INSTANCE" ]] || die "set KEEL_LIVE_FIRST_INSTANCE explicitly"
[[ -n "$FIRST_HOST" ]] || die "set KEEL_LIVE_FIRST_HOST explicitly"
[[ -n "$SECOND_INSTANCE" ]] || die "set KEEL_LIVE_SECOND_INSTANCE explicitly"
[[ -n "$SECOND_HOST" ]] || die "set KEEL_LIVE_SECOND_HOST explicitly"

for command in curl gcloud jq openssl timeout getent; do
  require_command "$command"
done

check_health() {
  local host="$1"
  local body
  body="$(curl --fail --silent --show-error --max-time 20 "https://${host}/health")" || die "HTTPS health request failed for ${host}"
  jq -e --arg public_url "https://${host}" --arg version "$EXPECTED_VERSION" '
    .service == "pi-device-hub" and
    .status == "ok" and
    .version == $version and
    .publicUrl == $public_url and
    .allowRegistration == false
  ' <<<"$body" >/dev/null || die "unexpected health contract for ${host}: ${body}"
  echo "health ok: ${host} (${EXPECTED_VERSION}, registration closed)"
}

check_certificate() {
  local host="$1"
  local certificate
  certificate="$(printf '\n' | openssl s_client -connect "${host}:443" -servername "$host" 2>/dev/null | openssl x509 -noout -subject -ext subjectAltName 2>/dev/null)" || die "TLS certificate could not be read for ${host}"
  grep -Fq "DNS:${host}" <<<"$certificate" || die "TLS certificate SAN does not contain ${host}: ${certificate}"
  echo "certificate ok: ${host}"
}

check_public_ports() {
  local host="$1"
  local ip
  ip="$(getent ahostsv4 "$host" | awk 'NR == 1 {print $1}')"
  [[ -n "$ip" ]] || die "could not resolve ${host}"
  for port in 80 443; do
    timeout 5 bash -c "</dev/tcp/${ip}/${port}" 2>/dev/null || die "expected public port ${port} is not reachable at ${host} (${ip})"
  done
  for port in 22 8790; do
    if timeout 5 bash -c "</dev/tcp/${ip}/${port}" 2>/dev/null; then
      die "restricted port ${port} is publicly reachable at ${host} (${ip})"
    fi
  done
  echo "network boundary ok: ${host} (${ip}; only 80/443 reachable)"
}

check_instance() {
  local instance="$1"
  local payload
  payload="$(gcloud compute instances describe "$instance" --project="$PROJECT_ID" --zone="$ZONE" --format=json)" || die "could not inspect ${instance}"
  jq -e '
    .status == "RUNNING" and
    .labels["keel-cloud-managed"] == "true" and
    (.labels["keel-cloud-workspace"] | type == "string" and length > 0) and
    (.labels["keel-cloud-hub"] | type == "string" and length > 0) and
    ([.networkInterfaces[]?.networkIP] | length == 1)
  ' <<<"$payload" >/dev/null || die "managed-instance identity/state check failed for ${instance}"
  echo "instance identity ok: ${instance}"
}

check_guest() {
  local instance="$1"
  local result
  result="$(gcloud compute ssh "$instance" --project="$PROJECT_ID" --zone="$ZONE" --tunnel-through-iap --command='
    set -euo pipefail
    id keel >/dev/null
    [[ "$(loginctl show-user keel -p Linger --value)" == "yes" ]]
    [[ "$(findmnt -no TARGET /var/lib/keel-hub)" == "/var/lib/keel-hub" ]]
    status="$(sudo -u keel env HOME=/var/lib/keel-hub XDG_RUNTIME_DIR="/run/user/$(id -u keel)" /usr/bin/keel hub status --json)"
    jq -e ".installed == true and .running == true and .health.service == \"pi-device-hub\" and .health.status == \"ok\" and .allowRegistration == false and .dataDir == \"/var/lib/keel-hub\"" <<<"$status" >/dev/null
    printf "%s" "$status"
  ')" || die "guest service check failed for ${instance}"
  echo "guest service ok: ${instance}"
  jq -e --arg version "$EXPECTED_VERSION" '.health.version == $version' <<<"$result" >/dev/null || die "guest version mismatch for ${instance}"
}

check_firewall() {
  local https ssh
  https="$(gcloud compute firewall-rules describe keel-cloud-https --project="$PROJECT_ID" --format=json)" || die "missing HTTPS firewall rule"
  ssh="$(gcloud compute firewall-rules describe keel-cloud-iap-ssh --project="$PROJECT_ID" --format=json)" || die "missing IAP SSH firewall rule"
  jq -e '(.direction == "INGRESS") and (([.allowed[]? | select(.IPProtocol == "tcp") | .ports[]?] | sort) == (["80", "443"] | sort))' <<<"$https" >/dev/null || die "HTTPS firewall rule is broader than tcp/80,443"
  jq -e '(.direction == "INGRESS") and (.sourceRanges == ["35.235.240.0/20"]) and (([.allowed[]? | select(.IPProtocol == "tcp") | .ports[]?]) == ["22"])' <<<"$ssh" >/dev/null || die "SSH firewall rule is not restricted to IAP"
  echo "firewall boundary ok"
}

check_health "$FIRST_HOST"
check_health "$SECOND_HOST"
check_certificate "$FIRST_HOST"
check_certificate "$SECOND_HOST"
check_public_ports "$FIRST_HOST"
check_public_ports "$SECOND_HOST"
check_instance "$FIRST_INSTANCE"
check_instance "$SECOND_INSTANCE"
check_guest "$FIRST_INSTANCE"
check_guest "$SECOND_INSTANCE"
check_firewall
echo "Keel Cloud live smoke passed"
