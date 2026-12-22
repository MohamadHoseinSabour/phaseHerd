#!/usr/bin/env bash
set -euo pipefail

# PhaseHerd POSIX bootstrap installer (Linux/macOS).
# NOTE: Windows PowerShell (install.ps1) is the primary supported installer platform.
# This script verifies SHA-256 checksums and never requires root or gh CLI.

VERSION="1.2.2"
REPO="MohamadHoseinSabour/phaseHerd"
INSTALL_ROOT="${PHASEHERD_INSTALL_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/phaseherd-cli}"
BIN_DIR="${HOME}/.local/bin"
ARCHIVE_PATH=""
CHECKSUMS_PATH=""
SKIP_DOCTOR=0
SKIP_INIT=0
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="${2#v}"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    --install-root) INSTALL_ROOT="$2"; shift 2 ;;
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    --archive) ARCHIVE_PATH="$2"; shift 2 ;;
    --checksums) CHECKSUMS_PATH="$2"; shift 2 ;;
    --skip-doctor) SKIP_DOCTOR=1; shift ;;
    --skip-init) SKIP_INIT=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

TAG="v${VERSION}"
ASSET="phaseherd-${VERSION}.tar.gz"
TARGET_DIR="${INSTALL_ROOT}/versions/${VERSION}"
PROJECT_DIR="$(pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js 24+ is required. Install from https://nodejs.org/" >&2
  exit 2
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [[ "${NODE_MAJOR}" -lt 24 ]]; then
  echo "ERROR: Node.js 24+ is required (found $(node -v))." >&2
  exit 2
fi

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[PhaseHerd] DRY RUN: would install ${ASSET} (${TAG}) into ${TARGET_DIR}"
  echo "[PhaseHerd] DRY RUN: would create shim at ${BIN_DIR}/phaseherd"
  exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

if [[ -n "${ARCHIVE_PATH}" ]]; then
  [[ -n "${CHECKSUMS_PATH}" ]] || { echo "ERROR: --checksums is required with --archive" >&2; exit 1; }
  TAR_FILE="${ARCHIVE_PATH}"
  SUM_FILE="${CHECKSUMS_PATH}"
else
  BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
  TAR_FILE="${TMP_DIR}/${ASSET}"
  SUM_FILE="${TMP_DIR}/SHA256SUMS.txt"
  curl -fsSL "${BASE_URL}/${ASSET}" -o "${TAR_FILE}"
  curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${SUM_FILE}"
fi

BASENAME="$(basename "${TAR_FILE}")"
EXPECTED="$(awk -v f="${BASENAME}" -v a="${ASSET}" '{gsub(/^\*/,"",$2); if ($2==f || $2==a) {print tolower($1); exit}}' "${SUM_FILE}")"
[[ -n "${EXPECTED}" ]] || { echo "ERROR: No SHA-256 entry for ${BASENAME}" >&2; exit 1; }

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "${TAR_FILE}" | awk '{print tolower($1)}')"
else
  ACTUAL="$(shasum -a 256 "${TAR_FILE}" | awk '{print tolower($1)}')"
fi
[[ "${ACTUAL}" == "${EXPECTED}" ]] || { echo "ERROR: SHA-256 mismatch (expected ${EXPECTED}, got ${ACTUAL})" >&2; exit 1; }

STAGE="${TMP_DIR}/stage"
mkdir -p "${STAGE}" "${INSTALL_ROOT}/versions" "${BIN_DIR}"
tar -xzf "${TAR_FILE}" -C "${STAGE}"
PAYLOAD="${STAGE}"
if [[ ! -f "${PAYLOAD}/bin/phaseherd.mjs" ]]; then
  SUB="$(find "${STAGE}" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  [[ -n "${SUB}" && -f "${SUB}/bin/phaseherd.mjs" ]] || { echo "ERROR: Invalid archive" >&2; exit 1; }
  PAYLOAD="${SUB}"
fi

BACKUP_DIR=""
if [[ -e "${TARGET_DIR}" ]]; then
  BACKUP_DIR="${TARGET_DIR}.bak-$$"
  mv "${TARGET_DIR}" "${BACKUP_DIR}"
fi
if mv "${PAYLOAD}" "${TARGET_DIR}"; then
  [[ -n "${BACKUP_DIR}" && -e "${BACKUP_DIR}" ]] && rm -rf "${BACKUP_DIR}" || true
else
  [[ -n "${BACKUP_DIR}" && -e "${BACKUP_DIR}" && ! -e "${TARGET_DIR}" ]] && mv "${BACKUP_DIR}" "${TARGET_DIR}" || true
  exit 1
fi
cat > "${BIN_DIR}/phaseherd" <<EOF
#!/usr/bin/env sh
exec node "${TARGET_DIR}/bin/phaseherd.mjs" "\$@"
EOF
chmod +x "${BIN_DIR}/phaseherd"

echo "[PhaseHerd] Installed v${VERSION} to ${TARGET_DIR}"
if [[ "${SKIP_DOCTOR}" -eq 0 ]]; then
  node "${TARGET_DIR}/bin/phaseherd.mjs" doctor --project "${PROJECT_DIR}" || true
fi
if [[ "${SKIP_INIT}" -eq 0 ]]; then
  node "${TARGET_DIR}/bin/phaseherd.mjs" init --project "${PROJECT_DIR}" || true
fi
