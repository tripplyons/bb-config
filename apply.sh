#!/bin/sh
# Apply the config in this repo to the local bb install.
set -eu
cd "$(dirname "$0")"

# ACP custom agents. Set these before plugins load, because a custom agent and
# a plugin cannot register the same provider id.
agents=$(python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1])), separators=(",", ":")))' provider-acp/custom-agents.json)
bb plugin config provider-acp set customAgents "$agents"

# Plugins: install missing ones, match enabled state, rebuild and reload
# local ones whose build changed, and update git, npm, and catalog ones
./scripts/plugins.py apply

# General, experiment, UI, keyboard and custom-instruction settings
./scripts/settings.py apply

# App theme
theme_dir=$(bb theme dir)
for t in theme/*/; do
  name=$(basename "$t")
  mkdir -p "$theme_dir/$name"
  cp "$t"* "$theme_dir/$name/"
done
bb theme set tripp

# User skills
skills_dir="$(dirname "$theme_dir")/skills"
mkdir -p "$skills_dir"
if [ -d "$skills_dir/bb-maxxing" ] && [ -f bb-plugin-bots/skills/bots/SKILL.md ]; then
  backup=$(mktemp -d "$(dirname "$skills_dir")/retired-skills.XXXXXX")
  mv "$skills_dir/bb-maxxing" "$backup/"
  printf 'Saved the old bb-maxxing skill in %s\n' "$backup"
fi
for s in skills/*/; do
  [ -d "$s" ] || continue
  name=$(basename "$s")
  rm -rf "$skills_dir/$name"
  cp -R "${s%/}" "$skills_dir/$name"
done
