#!/bin/bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo 'Uso: update-delta-inventory.sh ARCHIVO.numbers AAAA-MM-DD VOLUMEN_RAILWAY' >&2
  exit 2
fi

source_file=$1
as_of=$2
volume=$3
railway_cli=${RAILWAY_CLI:-railway}
script_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -f "$work/delta-catalog.json" "$work/verified.json"; rmdir "$work"' EXIT

project=8578e1b1-85cd-43bb-902e-3ecdf62dc015
environment=a07f9b1a-6573-4a3a-abc4-5f3a33d22ce5
service=4c92df1f-b925-4e22-899b-862e091d5fa6
files=("$railway_cli" volume --project "$project" --environment "$environment" --service "$service" files --volume "$volume")

python3 "$script_dir/import-delta-inventory.py" "$source_file" "$work/delta-catalog.json" --as-of "$as_of"
digest="$(shasum -a 256 "$work/delta-catalog.json")"
digest=${digest%% *}
archive="/delta-catalog-$as_of-${digest:0:12}.json"
active=/delta-catalog.json

# Preserve a dated copy. Repeating the update replaces only a byte-identical archive.
"${files[@]}" upload "$work/delta-catalog.json" "$archive" --overwrite
"${files[@]}" upload "$work/delta-catalog.json" "$active" --overwrite
"${files[@]}" download "$active" "$work/verified.json"
if ! cmp -s "$work/delta-catalog.json" "$work/verified.json"; then
  echo 'El archivo activo no coincide con la copia validada.' >&2
  exit 1
fi
echo "Inventario activo verificado. Corte: $as_of."
