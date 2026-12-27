#!/bin/bash
set -eu
exec node "$(dirname "$0")/verify_scripts.mjs" "$@"
