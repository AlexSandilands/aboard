#!/bin/sh
in=$(cat)
printf '%s\n' "$in" >> "$(dirname "$0")/deny-calls.log"
echo '{"decision":"deny","reason":"This tool is turned off for board runs."}'
