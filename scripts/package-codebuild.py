#!/usr/bin/env python3
"""Package tracked working-tree files and CodeBuild configuration for verification."""
import subprocess
import sys
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parent.parent
names = subprocess.check_output(["git", "ls-files", "-z"], cwd=root).decode().split("\0")
names.extend(["buildspec.yml", "scripts/setup-codebuild.sh", "scripts/package-codebuild.py"])
output = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/chatsim-codebuild.zip")
with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
    for name in sorted(set(names)):
        if not name:
            continue
        path = root / name
        if not path.is_file() or any(part.startswith(".env") and part != ".env.example" for part in path.parts):
            continue
        archive.write(path, name)
print(output)
