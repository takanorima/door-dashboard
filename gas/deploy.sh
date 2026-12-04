#!/bin/sh
# Apps Script を更新する（URL は変えない）。要：clasp login 済み、gas/.clasp.json と gas/.deploy-id（どちらも gitignore）
# 新しいデプロイは作らない。既存のデプロイ（.deploy-id）に新しいバージョンを載せる
set -eu
cd "$(dirname "$0")"
id=$(cat .deploy-id)
clasp push -f
clasp deploy -i "$id" -d "$(git rev-parse --short HEAD)"
curl -sfL "https://script.google.com/macros/s/$id/exec?api=list" | head -c 80; echo
