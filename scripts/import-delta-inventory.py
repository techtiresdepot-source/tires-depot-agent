"""Convert a Delta Numbers inventory snapshot into the private bot catalog."""

import argparse
import json
import math
from datetime import date
from pathlib import Path
from tempfile import NamedTemporaryFile

from numbers_parser import Document


def inventory_rows(document):
    for sheet in document.sheets:
        for table in sheet.tables:
            rows = iter(table.rows(values_only=True))
            header = tuple(str(cell).strip().lower() for cell in next(rows, ()))
            if header == ("inventory", "on hand", "sales price"):
                yield rows


def parse_snapshot(source, as_of):
    matching_tables = list(inventory_rows(Document(source)))
    if len(matching_tables) != 1:
        raise ValueError("Expected one table with Inventory, On Hand, and Sales Price")
    items = []
    seen = set()
    for index, (label, quantity, price) in enumerate(matching_tables[0], start=2):
        if label is None and quantity is None and price is None:
            continue
        sku, separator, description = str(label).partition(" (")
        sku, description = sku.strip(), description.removesuffix(")").strip()
        if not separator or not sku or not description or sku.casefold() in seen:
            raise ValueError(f"Row {index}: malformed or duplicate SKU")
        seen.add(sku.casefold())
        items.append({
            "sku": sku,
            "description": description,
            "stock": int(quantity) if isinstance(quantity, (int, float))
            and math.isfinite(quantity) and quantity >= 0 and quantity % 1 == 0 else None,
            "price": price if isinstance(price, (int, float))
            and math.isfinite(price) and price > 0 else None,
        })
    if not items:
        raise ValueError("The inventory contains no products")
    return {"asOf": as_of.isoformat(), "items": items}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--as-of", type=date.fromisoformat, required=True)
    args = parser.parse_args()
    snapshot = parse_snapshot(args.source, args.as_of)
    with NamedTemporaryFile(dir=args.output.parent, encoding="utf-8", mode="w", delete=False) as file:
        temporary = Path(file.name)
        json.dump(snapshot, file, ensure_ascii=False)
        file.write("\n")
    temporary.replace(args.output)
    items = snapshot["items"]
    incomplete = sum(item["stock"] is None or item["price"] is None for item in items)
    print(f"{len(items)} products imported; {incomplete} missing a usable stock or price.")


if __name__ == "__main__":
    main()
