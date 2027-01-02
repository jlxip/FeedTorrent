#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
vendor=lib/backends/libtorrent/vendor/libtorrent
case "$(uname -s)" in
  # The macOS shell's builtin pwd -P can keep the caller's casing, unlike CMake.
  Darwin) root=$(CDPATH= cd -- "$root" && /bin/pwd -P); windows=0 ;;
  MINGW*|MSYS*) root=$(cygpath -am "$root"); windows=1 ;;
  *) windows=0 ;;
esac
source="$root/$vendor"
revision=87b77c039e98200e0e7625ddc5bdc55b44c7f2c1
build="$root/.tools/libtorrent-build"
ready="$root/.tools/native/.ready"
case "${1:-}" in ''|--verify-source|--ensure) ;; *) echo 'Unexpected native-deps argument' >&2; exit 1;; esac
if [ ! -e "$source/.git" ]; then git -C "$root" submodule update --init "$vendor"; fi
test "$(git -C "$source" rev-parse HEAD)" = "$revision" || { echo 'Unexpected libtorrent revision' >&2; exit 1; }
git -C "$source" diff --exit-code HEAD
if [ ! -e "$source/deps/try_signal/.git" ]; then git -C "$source" submodule update --init deps/try_signal; fi
rtc="$source/deps/libdatachannel"
if [ ! -e "$rtc/.git" ]; then git -C "$source" submodule update --init deps/libdatachannel; fi
for dependency in libjuice plog usrsctp; do
  if [ ! -e "$rtc/deps/$dependency/.git" ]; then git -C "$rtc" submodule update --init "deps/$dependency"; fi
done
for dependency in deps/libdatachannel deps/libdatachannel/deps/libjuice deps/libdatachannel/deps/plog deps/libdatachannel/deps/usrsctp; do
  case "$dependency" in deps/libdatachannel) expected=$(git -C "$source" rev-parse HEAD:deps/libdatachannel);; *) expected=$(git -C "$rtc" rev-parse "HEAD:deps/$(basename "$dependency")");; esac
  test "$(git -C "$source/$dependency" rev-parse HEAD)" = "$expected" || { echo "Unexpected source revision: $dependency" >&2; exit 1; }
  git -C "$source/$dependency" diff --exit-code HEAD
done
[ "${1:-}" != --verify-source ] || exit 0
# Resolve a requested TLS prefix before deciding whether the SDK is reusable.
# No version policy is imposed on distribution libraries with backported fixes.
tls_include= tls_ssl= tls_crypto=
if [ "$(uname -s)" = Darwin ]; then
  : "${OPENSSL_ROOT_DIR:=$(brew --prefix openssl@3)}"
fi
if [ "$(uname -s)" = OpenBSD ]; then
  : "${OPENSSL_ROOT_DIR:=/usr/local}"
fi
if [ -n "${OPENSSL_ROOT_DIR:-}" ]; then
  OPENSSL_ROOT_DIR=$(CDPATH= cd -- "$OPENSSL_ROOT_DIR" && pwd -P)
  if [ "$windows" = 1 ]; then OPENSSL_ROOT_DIR=$(cygpath -am "$OPENSSL_ROOT_DIR"); fi
  tls_include="$OPENSSL_ROOT_DIR/include"
  tls_lib="$OPENSSL_ROOT_DIR/lib"
  if [ "$(uname -s)" = OpenBSD ] && [ -d "$tls_include/eopenssl35" ]; then
    tls_include="$tls_include/eopenssl35"
    tls_lib="$tls_lib/eopenssl35"
  elif [ "$windows" = 0 ]; then
    for candidate in "$OPENSSL_ROOT_DIR/lib" "$OPENSSL_ROOT_DIR/lib64" "$OPENSSL_ROOT_DIR"/lib/*-linux-gnu; do
      if [ -s "$candidate/libssl.a" ] && [ -s "$candidate/libcrypto.a" ]; then
        tls_lib="$candidate"
        break
      fi
    done
  fi
  if [ "$windows" = 1 ]; then extension=lib; else extension=a; fi
  tls_ssl="$tls_lib/libssl.$extension"
  tls_crypto="$tls_lib/libcrypto.$extension"
  for input in "$tls_include/openssl/opensslv.h" "$tls_ssl" "$tls_crypto"; do
    test -s "$input" || { echo "Missing selected OpenSSL input: $input" >&2; exit 1; }
  done
fi
# A restored stamp may be newer than the checkout but refer to another source tree.
if [ -f "$build/CMakeCache.txt" ]; then
  tls_matches=1
  if [ -n "$tls_include" ]; then
    for pair in "OPENSSL_INCLUDE_DIR=$tls_include" "OPENSSL_SSL_LIBRARY=$tls_ssl" "OPENSSL_CRYPTO_LIBRARY=$tls_crypto"; do
      key=${pair%%=*}; value=${pair#*=}
      cached=$(sed -n "s/^$key:[^=]*=//p" "$build/CMakeCache.txt")
      if [ "$cached" != "$value" ]; then tls_matches=0; fi
    done
  fi
  if [ "$tls_matches" = 0 ] || ! grep -Fqx "CMAKE_HOME_DIRECTORY:INTERNAL=$source" "$build/CMakeCache.txt" ||
     { [ -f "$ready" ] && ! grep -Fqx "$revision" "$ready"; }; then
    rm -rf "$build"
  elif [ "${1:-}" = --ensure ] && [ -f "$ready" ]; then
    exit 0
  fi
fi
rm -f "$ready"
jobs=${NATIVE_JOBS:-6}
if [ "$(uname -s)" = OpenBSD ]; then jobs=${NATIVE_JOBS:-2}; fi
set -- cmake -S "$source" \
  -B "$build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CXX_STANDARD=17 -DCMAKE_INSTALL_PREFIX="$root/.tools/native" \
  -DCMAKE_INSTALL_LIBDIR=lib -DBUILD_SHARED_LIBS=OFF -Dwebtorrent=ON \
  -Di2p=OFF -Dbuild_tests=OFF -Dbuild_examples=OFF -Dbuild_tools=OFF \
  -Dpython-bindings=OFF
# Every distributable carries OpenSSL, including OpenBSD. LibreSSL rejects
# modern DTLS supported_versions offers; never fall back to the base library.
set -- "$@" -DOPENSSL_USE_STATIC_LIBS=TRUE
if [ "$windows" = 1 ]; then
  : "${OPENSSL_ROOT_DIR:?Set OPENSSL_ROOT_DIR to the static MSVC build}"
  : "${BOOST_ROOT:?Set BOOST_ROOT to the Boost headers}"
  BOOST_ROOT=$(cygpath -am "$BOOST_ROOT")
  test -s "$BOOST_ROOT/boost/version.hpp" || { echo "Missing Boost headers: $BOOST_ROOT" >&2; exit 1; }
  set -- "$@" -Dstatic_runtime=ON -DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded \
    -DOPENSSL_MSVC_STATIC_RT=ON \
    "-DBoost_INCLUDE_DIR=$BOOST_ROOT" -DBoost_NO_BOOST_CMAKE=ON \
    -DCMAKE_POLICY_DEFAULT_CMP0167=OLD -DCMAKE_POLICY_VERSION_MINIMUM=3.5
fi
if [ "$(uname -s)" = OpenBSD ]; then
  if grep -q LIBRESSL_VERSION_NUMBER "$tls_include/openssl/opensslv.h"; then
    echo 'FeedTorrent requires OpenSSL for DTLS; LibreSSL is not supported.' >&2
    exit 1
  fi
  printf '#include <openssl/opensslv.h>\n#if !defined(OPENSSL_VERSION_MAJOR) || OPENSSL_VERSION_MAJOR < 3\n#error OpenSSL 3 or newer is required\n#endif\n' |
    cc -E -x c -I "$tls_include" - >/dev/null
fi
# Honor explicit paths everywhere; Homebrew discovery is specific to macOS.
if [ "$(uname -s)" = Darwin ]; then
  : "${BOOST_ROOT:=$(brew --prefix boost)}"
  set -- "$@" "-DCMAKE_OSX_DEPLOYMENT_TARGET=${MACOSX_DEPLOYMENT_TARGET:-15.0}"
fi
if [ -n "${OPENSSL_ROOT_DIR:-}" ]; then set -- "$@" "-DOPENSSL_ROOT_DIR=$OPENSSL_ROOT_DIR"; fi
if [ -n "$tls_include" ]; then
  set -- "$@" "-DOPENSSL_INCLUDE_DIR=$tls_include" \
    "-DOPENSSL_SSL_LIBRARY=$tls_ssl" "-DOPENSSL_CRYPTO_LIBRARY=$tls_crypto"
fi
if [ -n "${BOOST_ROOT:-}" ]; then set -- "$@" "-DBoost_ROOT=$BOOST_ROOT"; fi
set -- "$@" "-DCMAKE_PROJECT_libtorrent_INCLUDE=$root/dev/cmake/native.cmake"
"$@"
cmake --build "$build" -j "$jobs"
cmake --install "$build"
printf '%s\n' "$revision" > "$ready"
