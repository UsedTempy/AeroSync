"""Shared by build.py and make_edits.py. Standard library only."""
import difflib
import hashlib
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN_DIR = ROOT / "plugin"
OVERLAY_DIR = PLUGIN_DIR / "files"  # mirrors Rojo's own plugin/ folder
EDITS_FILE = PLUGIN_DIR / "edits.txt"
UPSTREAM_FILE = PLUGIN_DIR / "upstream.json"
GENERATED_BRAND = "plugin/src/Brand.lua"  # written by the build, never stored


class BuildError(Exception):
    pass


# ----------------------------------------------------------------- brand

def load_brand():
    brand = json.loads((ROOT / "brand.json").read_text(encoding="utf-8"))
    problems = []

    def need(condition, message):
        if not condition:
            problems.append(message)

    studio = brand.get("icons", {}).get("studio", {})
    need(isinstance(brand.get("name"), str) and brand["name"].strip(), "name: must not be empty")
    need(re.fullmatch(r"[a-z0-9][a-z0-9-]*", str(brand.get("id", ""))), "id: lowercase letters, digits and dashes only")
    need(re.fullmatch(r"[a-z0-9][a-z0-9-]*", str(brand.get("publisher", ""))), "publisher: lowercase letters, digits and dashes only")
    need(re.fullmatch(r"\d+\.\d+\.\d+", str(brand.get("version", ""))), "version: must look like 1.2.3")
    need(re.fullmatch(r"[0-9A-Fa-f]{6}", str(brand.get("accentColor", ""))), "accentColor: six hex digits, like 2F7BFF")
    need(isinstance(brand.get("hubPort"), int) and 1024 <= brand["hubPort"] <= 65535, "hubPort: a number from 1024 to 65535")
    need(re.fullmatch(r"\d+\.\d+\.\d+", str(brand.get("rojoVersion", ""))), "rojoVersion: must look like 7.7.1")
    for key in ("mark", "connected", "warning"):
        need(re.fullmatch(r"rbxassetid://\d+", str(studio.get(key, ""))), "icons.studio.%s: must look like rbxassetid://123" % key)
    icon = brand.get("icons", {}).get("vscode")
    need(isinstance(icon, str) and (ROOT / icon).is_file(), "icons.vscode: file not found")

    if problems:
        raise BuildError("brand.json has problems:\n  - " + "\n  - ".join(problems))
    return brand


def brand_key(name):
    """The name with everything but letters and digits removed. Used inside the
    Studio plugin for setting keys, action ids and the saved-project value."""
    key = re.sub(r"[^A-Za-z0-9]", "", name)
    if not key:
        key = "Sync"
    if key[0].isdigit():
        key = "X" + key
    return key


# ----------------------------------------------------------------- files

def read_lf(path):
    return Path(path).read_text(encoding="utf-8").replace("\r\n", "\n")


def write_lf(path, text):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


def sha256_lf(path):
    return hashlib.sha256(read_lf(path).encode("utf-8")).hexdigest()


def load_upstream():
    if UPSTREAM_FILE.is_file():
        return json.loads(UPSTREAM_FILE.read_text(encoding="utf-8"))
    return {"rojoVersion": None, "replaced": {}}


# ----------------------------------------------------------------- edits
#
# plugin/edits.txt lists small changes to Rojo's own plugin files as
# "find this block of lines, put this block in its place". Format:
#
#   @@@ FILE plugin/src/Settings.lua
#   @@@ FIND            (or "@@@ FIND 3" when the block must appear 3 times)
#   ...lines exactly as they are in Rojo...
#   @@@ REPLACE
#   ...lines to put there instead...
#   @@@ END
#
# Anything outside a FIND/REPLACE block is a comment.

def parse_edits(text):
    edits = []
    current_file = None
    current = None
    mode = None
    for number, line in enumerate(text.replace("\r\n", "\n").split("\n"), 1):
        if line.startswith("@@@ FILE "):
            current_file = line[len("@@@ FILE "):].strip()
            continue
        if line.startswith("@@@ FIND"):
            if current_file is None:
                raise BuildError("edits.txt line %d: FIND before any FILE" % number)
            rest = line[len("@@@ FIND"):].strip()
            current = {"file": current_file, "count": int(rest) if rest else 1, "find": [], "replace": [], "line": number}
            mode = "find"
            continue
        if line == "@@@ REPLACE" and current is not None:
            mode = "replace"
            continue
        if line == "@@@ END" and current is not None:
            if not current["find"]:
                raise BuildError("edits.txt line %d: empty FIND block" % current["line"])
            edits.append(current)
            current = None
            mode = None
            continue
        if mode == "find":
            current["find"].append(line)
        elif mode == "replace":
            current["replace"].append(line)
    if current is not None:
        raise BuildError("edits.txt line %d: block is missing @@@ END" % current["line"])
    return edits


def _block(lines):
    return "".join(line + "\n" for line in lines)


def apply_edits_to_text(text, edits, file_label):
    for edit in edits:
        find = _block(edit["find"])
        found = text.count(find)
        if found != edit["count"]:
            raise BuildError(
                "Could not apply an edit to %s (edits.txt line %d).\n"
                "The FIND block should appear %d time(s) in Rojo's file but appears %d time(s).\n"
                "Rojo probably changed this part. Open the file in the Rojo source, find the new\n"
                "version of these lines, and update the block in plugin/edits.txt:\n\n%s"
                % (file_label, edit.get("line", 0), edit["count"], found, find)
            )
        text = text.replace(find, _block(edit["replace"]))
    return text


def format_edits(edits_by_file, header):
    out = [header.rstrip("\n"), ""]
    for file_name in sorted(edits_by_file):
        out.append("@@@ FILE " + file_name)
        for edit in edits_by_file[file_name]:
            out.append("@@@ FIND" if edit["count"] == 1 else "@@@ FIND %d" % edit["count"])
            out.extend(edit["find"])
            out.append("@@@ REPLACE")
            out.extend(edit["replace"])
            out.append("@@@ END")
            out.append("")
    return "\n".join(out).rstrip("\n") + "\n"


def make_edits_for_file(original, modified, file_label):
    """Works out FIND/REPLACE blocks that turn `original` into `modified`.
    Adds lines of context around each change until every block is unique."""
    a = original.split("\n")
    b = modified.split("\n")
    if a and a[-1] == "":
        a.pop()
    if b and b[-1] == "":
        b.pop()
    matcher = difflib.SequenceMatcher(None, a, b, autojunk=False)
    for context in range(1, 16):
        edits = []
        for group in matcher.get_grouped_opcodes(context):
            i1, i2 = group[0][1], group[-1][2]
            j1, j2 = group[0][3], group[-1][4]
            edits.append({"count": 1, "find": a[i1:i2], "replace": b[j1:j2], "line": 0})
        if all(edit["find"] for edit in edits):
            try:
                if apply_edits_to_text(_block(a), edits, file_label) == _block(b):
                    return edits
            except BuildError:
                pass
    raise BuildError("Could not describe the changes to %s as find/replace blocks." % file_label)
