#!/usr/bin/env python3
"""Builds the VS Code extension and the Studio plugin from this repository.

    python tools/build.py              build both into dist/
    python tools/build.py extension    only the .vsix
    python tools/build.py plugin       only the .rbxm
    python tools/build.py prepare      only prepare the patched plugin source in build/

Options:
    --install            also copy the plugin into Roblox Studio's plugins folder
    --rojo PATH          the rojo program to build with (default: `rojo` on your PATH)
    --rojo-source DIR    an existing, untouched Rojo checkout of the right version,
                         instead of downloading one
    --out DIR            where build/ and dist/ go (default: this repository)
    --force              build even when Rojo changed a file this project replaces

Needs Python 3.8+. The plugin also needs git (to download Rojo) and rojo.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

import _common as c

ROOT = c.ROOT
EXTENSION_FILES = ["extension.js", "hub.js", "common.js"]
ROJO_REPOSITORY = "https://github.com/rojo-rbx/rojo"


def say(message):
    print(message, flush=True)


def fresh_dir(path):
    shutil.rmtree(path, ignore_errors=True)
    path.mkdir(parents=True, exist_ok=True)


# ----------------------------------------------------------------- extension

def build_extension(brand, out):
    stage = out / "build" / "extension"
    fresh_dir(stage)

    for name in EXTENSION_FILES:
        shutil.copyfile(ROOT / "extension" / name, stage / name)
    shutil.copyfile(ROOT / brand["icons"]["vscode"], stage / "icon.png")
    if (ROOT / "LICENSE").is_file():
        shutil.copyfile(ROOT / "LICENSE", stage / "LICENSE.txt")
    c.write_lf(stage / "brand.json", json.dumps(brand, indent="\t") + "\n")

    # package.json and the README are written for "AeroSync" / "aerosync".
    # Swap in the brand's name and id, then set the fields that have their own value.
    def rebrand(text):
        name = json.dumps(brand["name"])[1:-1]
        return text.replace("AeroSync", name).replace("aerosync", brand["id"])

    package = json.loads(rebrand(c.read_lf(ROOT / "extension" / "package.json")))
    package["name"] = brand["id"]
    package["displayName"] = brand["name"]
    package["publisher"] = brand["publisher"]
    package["description"] = brand["description"]
    package["version"] = brand["version"]
    package["icon"] = "icon.png"
    c.write_lf(stage / "package.json", json.dumps(package, indent="\t") + "\n")
    c.write_lf(stage / "README.md", rebrand(c.read_lf(ROOT / "extension" / "README.md")))

    manifest = """<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
	<Metadata>
		<Identity Language="en-US" Id="{id}" Version="{version}" Publisher="{publisher}" />
		<DisplayName>{name}</DisplayName>
		<Description xml:space="preserve">{description}</Description>
		<Tags></Tags>
		<Categories>Other</Categories>
		<GalleryFlags>Public</GalleryFlags>
		<Properties>
			<Property Id="Microsoft.VisualStudio.Code.Engine" Value="{engine}" />
			<Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
			<Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
			<Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
			<Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
		</Properties>
	</Metadata>
	<Installation>
		<InstallationTarget Id="Microsoft.VisualStudio.Code" />
	</Installation>
	<Dependencies />
	<Assets>
		<Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
		<Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
		<Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/icon.png" Addressable="true" />
	</Assets>
</PackageManifest>
""".format(
        id=escape(brand["id"]),
        version=escape(brand["version"]),
        publisher=escape(brand["publisher"]),
        name=escape(brand["name"]),
        description=escape(brand["description"]),
        engine=escape(package["engines"]["vscode"]),
    )
    content_types = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension=".json" ContentType="application/json" />'
        '<Default Extension=".js" ContentType="application/javascript" />'
        '<Default Extension=".md" ContentType="text/markdown" />'
        '<Default Extension=".png" ContentType="image/png" />'
        '<Default Extension=".txt" ContentType="text/plain" />'
        '<Default Extension=".vsixmanifest" ContentType="text/xml" />'
        "</Types>\n"
    )

    dist = out / "dist"
    dist.mkdir(parents=True, exist_ok=True)
    vsix = dist / "{}-{}.vsix".format(brand["id"], brand["version"])
    with zipfile.ZipFile(vsix, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", content_types)
        archive.writestr("extension.vsixmanifest", manifest)
        for path in sorted(stage.iterdir()):
            archive.write(path, "extension/" + path.name)
    say("Extension: {}".format(vsix))
    return vsix


# ----------------------------------------------------------------- plugin

def get_rojo_source(brand, args):
    version = brand["rojoVersion"]
    if args.rojo_source:
        source = Path(args.rojo_source).resolve()
    else:
        source = ROOT / ".cache" / ("rojo-" + version)
        if not (source / "plugin.project.json").is_file():
            if shutil.which("git") is None:
                raise c.BuildError("git is needed to download Rojo. Install git, or pass --rojo-source with a Rojo checkout.")
            say("Downloading Rojo {} (once; it is kept in .cache/)...".format(version))
            shutil.rmtree(source, ignore_errors=True)
            source.parent.mkdir(parents=True, exist_ok=True)
            result = subprocess.run(
                ["git", "clone", "--quiet", "--depth", "1", "--branch", "v" + version,
                 "--recurse-submodules", "-c", "core.autocrlf=false",
                 ROJO_REPOSITORY, str(source)]
            )
            if result.returncode != 0:
                shutil.rmtree(source, ignore_errors=True)
                raise c.BuildError("Could not download Rojo {}. Is the version in brand.json a real Rojo release?".format(version))

    if not (source / "plugin.project.json").is_file() or not (source / "plugin" / "src").is_dir():
        raise c.BuildError("{} does not look like a Rojo checkout.".format(source))
    found = c.read_lf(source / "plugin" / "Version.txt").strip()
    if found != version:
        raise c.BuildError("brand.json asks for Rojo {} but {} is Rojo {}.".format(version, source, found))
    if not any((source / "plugin" / "Packages" / "Roact").glob("*")):
        raise c.BuildError("{} is missing its submodules (plugin/Packages is empty). Run: git submodule update --init --recursive".format(source))
    return source


def lua_string(value):
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n") + '"'


def brand_lua(brand):
    studio = brand["icons"]["studio"]
    return (
        "-- Generated from brand.json by tools/build.py. Do not edit this file:\n"
        "-- change brand.json and build again.\n"
        "return {\n"
        "\tname = %s,\n"
        "\tkey = %s,\n"
        "\tversion = %s,\n"
        "\thubPort = %d,\n"
        "\taccentColor = %s,\n"
        "\ticons = {\n"
        "\t\tmark = %s,\n"
        "\t\tconnected = %s,\n"
        "\t\twarning = %s,\n"
        "\t},\n"
        "}\n"
    ) % (
        lua_string(brand["name"]), lua_string(c.brand_key(brand["name"])), lua_string(brand["version"]),
        brand["hubPort"], lua_string(brand["accentColor"].upper()),
        lua_string(studio["mark"]), lua_string(studio["connected"]), lua_string(studio["warning"]),
    )


def prepare_plugin(brand, args, out):
    """Copies Rojo's plugin, then lays this project's files and edits over it."""
    source = get_rojo_source(brand, args)
    work = out / "build" / "plugin-src"
    original = out / "build" / "plugin-orig"
    ignore = shutil.ignore_patterns(".git", ".github", "node_modules")

    fresh_dir(work)
    fresh_dir(original)
    shutil.copyfile(source / "plugin.project.json", work / "plugin.project.json")
    shutil.copytree(source / "plugin", work / "plugin", ignore=ignore)
    # An untouched copy of the sources, so make_edits.py can see what changed.
    shutil.copytree(source / "plugin" / "src", original / "plugin" / "src", ignore=ignore)

    # 1. Files this project replaces whole. Stop if Rojo changed them underneath us.
    upstream = c.load_upstream()
    for rel, expected in sorted(upstream.get("replaced", {}).items()):
        target = work / rel
        if not target.is_file():
            raise c.BuildError("Rojo {} no longer has {}, which this project replaces.".format(brand["rojoVersion"], rel))
        if c.sha256_lf(target) != expected and not args.force:
            raise c.BuildError(
                "Rojo changed {} since this project last replaced it.\n"
                "Compare Rojo's new version with plugin/files/{} and bring over what matters,\n"
                "then run tools/make_edits.py to record the new version. (--force builds anyway.)"
                .format(rel, rel[len("plugin/"):])
            )

    # 2. Whole files: plugin/files/** goes over Rojo's plugin/**.
    for path in sorted(c.OVERLAY_DIR.rglob("*")):
        if path.is_file():
            c.write_lf(work / "plugin" / path.relative_to(c.OVERLAY_DIR), c.read_lf(path))

    # 3. Small edits to Rojo's own files.
    edits = c.parse_edits(c.read_lf(c.EDITS_FILE))
    by_file = {}
    for edit in edits:
        by_file.setdefault(edit["file"], []).append(edit)
    for rel, file_edits in sorted(by_file.items()):
        target = work / rel
        if not target.is_file():
            raise c.BuildError("edits.txt changes {}, but Rojo {} has no such file.".format(rel, brand["rojoVersion"]))
        c.write_lf(target, c.apply_edits_to_text(c.read_lf(target), file_edits, rel))

    # 4. The brand, as a module the plugin reads.
    c.write_lf(work / c.GENERATED_BRAND, brand_lua(brand))

    # So `rojo` resolves here whichever toolchain manager is in use.
    tools = '[tools]\nrojo = "rojo-rbx/rojo@{}"\n'.format(brand["rojoVersion"])
    c.write_lf(work / "aftman.toml", tools)
    c.write_lf(work / "rokit.toml", tools)

    say("Plugin source prepared in {} ({} edits, Rojo {}).".format(work, len(edits), brand["rojoVersion"]))
    return work


def studio_plugins_folder():
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA")
        return Path(base) / "Roblox" / "Plugins" if base else None
    if sys.platform == "darwin":
        return Path.home() / "Documents" / "Roblox" / "Plugins"
    return None


def build_plugin(brand, args, out):
    work = prepare_plugin(brand, args, out)

    rojo = args.rojo or os.environ.get("ROJO") or shutil.which("rojo")
    if not rojo:
        raise c.BuildError("Could not find `rojo`. Install it (aftman or rokit), or pass --rojo with its path.")

    dist = out / "dist"
    dist.mkdir(parents=True, exist_ok=True)
    plugin = dist / (c.brand_key(brand["name"]) + ".rbxm")
    result = subprocess.run([str(rojo), "build", "plugin.project.json", "--output", str(plugin.resolve())], cwd=str(work))
    if result.returncode != 0 or not plugin.is_file():
        raise c.BuildError("rojo could not build the plugin (see its message above).")
    say("Plugin: {}".format(plugin))

    if args.install:
        folder = studio_plugins_folder()
        if folder is None:
            raise c.BuildError("Don't know where Roblox Studio keeps plugins on this system. Copy {} there yourself.".format(plugin))
        folder.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(plugin, folder / plugin.name)
        say("Installed into {}. Restart Roblox Studio to load it.".format(folder))
    return plugin


# ----------------------------------------------------------------- main

def main():
    parser = argparse.ArgumentParser(description="Build the VS Code extension and the Studio plugin.")
    parser.add_argument("what", nargs="?", default="all", choices=["all", "extension", "plugin", "prepare"])
    parser.add_argument("--install", action="store_true")
    parser.add_argument("--rojo")
    parser.add_argument("--rojo-source")
    parser.add_argument("--out")
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()

    try:
        brand = c.load_brand()
        out = Path(args.out).resolve() if args.out else ROOT
        say("{} {} (Rojo {})".format(brand["name"], brand["version"], brand["rojoVersion"]))
        if args.what in ("all", "extension"):
            vsix = build_extension(brand, out)
            if args.install:
                say("Install the extension in VS Code: Extensions panel > ... > Install from VSIX > {}".format(vsix))
        if args.what == "prepare":
            prepare_plugin(brand, args, out)
        if args.what in ("all", "plugin"):
            build_plugin(brand, args, out)
    except c.BuildError as error:
        print("\nBuild stopped: {}".format(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
