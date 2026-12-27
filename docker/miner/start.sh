#!/bin/sh
# Starts the optional miner (profile `miner`, docs/MINERS.md#mine-on-this-computer). hooXpu is Foztor's program, not part of xelDash:
# it is downloaded from its own release page on the first start, checked against the SHA-256 in docker-compose.yml, and kept on the
# miner's volume. Done here and not in an image build, so a failed download never stops the rest of xelDash from starting.
set -eu

fail() {
  echo "miner: $1" >&2
  sleep 30 # Docker starts the container again at once; do not fill the log or hammer the download.
  exit 1
}

address="${MINER_ADDRESS:-}"
worker="${MINER_WORKER:-xeldash-cpu}"
threads="${MINER_THREADS:-}"

case "$(uname -m)" in x86_64) ;; *) fail "hooXpu needs a 64-bit Intel or AMD processor; this is $(uname -m)." ;; esac
grep -qw avx2 /proc/cpuinfo || fail "hooXpu needs a processor with AVX2, and this one does not have it."
case "$address" in
  "") fail "No wallet address. Set XELDASH_MINER_ADDRESS (or XELIS_DEFAULT_ADDRESS) in .env." ;;
  xel:*[!a-z0-9]*) fail "XELDASH_MINER_ADDRESS is not a XELIS address." ;;
  xel:?*) ;;
  *) fail "The miner needs a mainnet address (xel:...)." ;;
esac
case "$worker" in *[!A-Za-z0-9_-]*) fail "XELDASH_MINER_WORKER may only have letters, digits, - and _." ;; esac
case "$threads" in *[!0-9]* | 0*) fail "XELDASH_MINER_THREADS must be a whole number above 0, or empty." ;; esac

dir="/miner/hooXpu-$HOOXPU_VERSION"
if [ ! -f "$dir/.complete" ]; then
  url="https://github.com/MattF42/hooXpu-releases/releases/download/v$HOOXPU_VERSION/hooXpu-$HOOXPU_VERSION.tar.gz"
  echo "miner: downloading hooXpu $HOOXPU_VERSION"
  rm -rf /miner/hooXpu-* /miner/download.tar.gz
  curl -fsSL --retry 3 -m 900 -o /miner/download.tar.gz "$url" || fail "Could not download $url"
  echo "$HOOXPU_SHA256  /miner/download.tar.gz" | sha256sum -c - >/dev/null 2>&1 \
    || { rm -f /miner/download.tar.gz; fail "The hooXpu download does not match its checksum, so it was not used."; }
  mkdir "$dir"
  tar -xzf /miner/download.tar.gz -C "$dir" --strip-components=1 --no-same-owner || fail "Could not unpack hooXpu."
  chmod +x "$dir/hooXpu"
  rm -f /miner/download.tar.gz
  touch "$dir/.complete"
fi

cd "$dir"
# Its own wallets.conf is not used: that holds the author's wallets, a public backup pool, and remote control from the network.
set -- --disable-gpu --xel --no-tui --no-color --no-benchmark -o stratum+tcp://stratum:3333 -u "$address.$worker" -p x
if [ -n "$threads" ]; then set -- "$@" -t "$threads"; fi
exec ./hooXpu "$@"
