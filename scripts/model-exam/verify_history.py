"""Audit the frozen exam against local public Git histories without checking anything out."""

import argparse
import json
import re
import subprocess
from pathlib import Path

# Public GitHub pins for phren main, Amper engine and Koob v0.1.4.
TIPS = {
    "alaarab/phren": "92d4569324f287bcb7a4ed793c1b21cd66d26033",
    "alaarab/amper": "76f727ce48e6330c2f14248e60477be3dee301c1",
    "alaarab/koob": "3d01d111f74780fa7a6c881adfc472da7dd12769",
}


def added_lines(diff):
    for line in diff.splitlines():
        if line.startswith("@@ "):
            number = int(re.search(r"\+(\d+)", line)[1])
        elif line.startswith("+") and not line.startswith("+++ "):
            yield number, line[1:].strip()
            number += 1


def verify(row, directory):
    def git(*args):
        return subprocess.check_output(["git", "--no-lazy-fetch", "-C", directory, *args],
                                       text=True, encoding="utf-8")

    sha, parent, path = row["commit"], row["parent"], row["path"]
    if not all(re.fullmatch("[0-9a-f]{40}", ref) for ref in (sha, parent)):
        raise ValueError("Expected full commit IDs")
    git("merge-base", "--is-ancestor", sha, TIPS[row["repo"]])
    if git("rev-parse", sha + "^").strip() != parent:
        raise ValueError("Wrong parent")
    start = row["beforeLine"]
    if start:
        lines = git("show", parent + ":" + path).splitlines()
        excerpt = row["before"].split("\n")
        if lines[start - 1:start - 1 + len(excerpt)] != excerpt:
            raise ValueError("Parent excerpt differs")
    elif row["before"] != "(new file)" or git("ls-tree", parent, "--", path):
        raise ValueError("File already present")
    diff = git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U0", parent, sha, "--", path)
    line = row["task"].splitlines()[-1].replace("___", row["reference"])
    if dict(added_lines(diff)).get(row["line"]) != line:
        raise ValueError("Completion does not reconstruct the added line")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for repo in TIPS:
        parser.add_argument("--" + repo.split("/")[1], type=Path, required=True)
    dirs = vars(parser.parse_args())
    rows = json.loads(Path(__file__).with_name("coding.json").read_text(encoding="utf-8"))
    for row in rows:
        try:
            verify(row, dirs[row["repo"].split("/")[1]])
        except (ValueError, subprocess.CalledProcessError) as exc:
            raise SystemExit(f"{row['id']}: {exc}") from exc
    print(f"Verified {len(rows)} edits from {len({r['commit'] for r in rows})} public commits.")


if __name__ == "__main__":
    main()
