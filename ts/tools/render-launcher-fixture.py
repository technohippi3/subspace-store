#!/usr/bin/python3
"""Compatibility launcher for the TypeScript launcher-fixture renderer."""
import os
from pathlib import Path
import shutil
import subprocess
import sys


def main():
    node = os.environ.get("SUBSPACE_PINNED_NODE") or shutil.which("node")
    if node is None:
        raise SystemExit("node executable required for render-launcher-fixture.py compatibility")
    script = Path(__file__).resolve().with_suffix(".ts")
    raise SystemExit(subprocess.run([node, str(script), *sys.argv[1:]], check=False).returncode)


if __name__ == "__main__":
    main()
