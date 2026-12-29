#!/usr/bin/env python3
"""Read the shared service catalog from shell installers."""
import json
import pathlib
import sys

rows = json.loads(pathlib.Path(__file__).with_name("services.json").read_text())
value = next(row for row in rows if row["id"] == sys.argv[1])[sys.argv[2]]
print("\n".join(value) if isinstance(value, list) else value)
