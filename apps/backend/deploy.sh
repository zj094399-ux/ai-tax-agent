#!/bin/sh
set -eu

printf '%s\n' 'DIRECT_PRODUCTION_DEPLOY_DISABLED: use the approved Production Release workflow.' >&2
exit 1
