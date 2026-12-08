import argparse
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import tarfile


MARKER = ".last_build_id"
NOJEKYLL = ".nojekyll"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def canonical(name):
    parts = name.split("/")
    return (
        re.fullmatch(r"[A-Za-z0-9._/-]+", name)
        and PurePosixPath(name).as_posix() == name
        and all(part and part != "_site" for part in parts)
        and (name in {MARKER, NOJEKYLL} or all(not p.startswith(".") for p in parts))
    )


def approved_files(manifest, checksum):
    data = manifest.read_bytes()
    require(digest(data) == checksum, "SHA-256 do manifesto aprovado divergente.")
    records = {}
    seen = set()
    for line in data.decode("utf-8").splitlines():
        match = re.fullmatch(r"([a-f0-9]{64})  ([A-Za-z0-9._/-]+)", line)
        require(match, "Linha inválida no manifesto.")
        expected, name = match.groups()
        require(canonical(name) and name != NOJEKYLL, "Caminho reservado ou não canónico.")
        require(name.casefold() not in seen, "Caminho duplicado no manifesto.")
        seen.add(name.casefold())
        records[name] = expected
    require({"CNAME", "index.html", "main.dart.js", "flutter_bootstrap.js",
             "manifest-teste.json"} <= records.keys(), "Ficheiro essencial ausente do manifesto.")
    records.pop(MARKER, None)
    records[NOJEKYLL] = digest(b"")
    return records


def regular_bytes(root, name):
    path = root
    parts = name.split("/")
    for index, part in enumerate(parts):
        path /= part
        info = path.lstat()
        if index < len(parts) - 1:
            require(stat.S_ISDIR(info.st_mode) and not path.is_symlink(),
                    f"Diretório simbólico ou inválido: {name}")
        else:
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
                    f"Ficheiro não regular ou ligado: {name}")
    return path.read_bytes()


def validate_tar(archive, expected):
    require(0 < archive.stat().st_size < 10_000_000_000, "Dimensão do tar inválida.")
    records = {}
    end = 0
    with tarfile.open(archive, "r:") as tar:
        for member in tar:
            name = member.name
            require(member.type == tarfile.REGTYPE and not member.linkname,
                    f"Entrada que não é um ficheiro regular no tar: {name}")
            require(member.offset == end and member.offset_data == end + tarfile.BLOCKSIZE,
                    "O tar contém cabeçalhos adicionais.")
            require(canonical(name), f"Caminho não canónico no tar: {name}")
            require(name not in records, f"Caminho duplicado no tar: {name}")
            require(name in expected, f"Caminho inesperado no tar: {name}")
            with tar.extractfile(member) as content:
                actual = hashlib.file_digest(content, "sha256").hexdigest()
            require(actual == expected[name], f"SHA-256 divergente no tar: {name}")
            records[name] = {"path": name, "bytes": member.size, "sha256": actual}
            end = member.offset_data + (
                (member.size + tarfile.BLOCKSIZE - 1) // tarfile.BLOCKSIZE
            ) * tarfile.BLOCKSIZE
    require(records.keys() == expected.keys(),
            "Ficheiros em falta no tar: " + ", ".join(sorted(expected.keys() - records.keys())))
    with archive.open("rb") as stream:
        stream.seek(end)
        require(stream.read(2 * tarfile.BLOCKSIZE) == bytes(2 * tarfile.BLOCKSIZE),
                "Terminador do tar inválido.")
        require(all(not any(block) for block in iter(lambda: stream.read(65536), b"")),
                "O tar contém dados após o terminador.")
        stream.seek(0)
        archive_hash = hashlib.file_digest(stream, "sha256").hexdigest()
    return {"sha256": archive_hash, "bytes": archive.stat().st_size,
            "files": [records[name] for name in sorted(records)]}


def package(site, archive, expected):
    require(site.is_dir() and not site.is_symlink(), "Diretório de publicação inválido.")
    with tarfile.open(archive, "x", format=tarfile.USTAR_FORMAT) as tar:
        for name, checksum in sorted(expected.items()):
            data = regular_bytes(site, name)
            require(digest(data) == checksum, f"SHA-256 divergente na preparação do tar: {name}")
            member = tarfile.TarInfo(name)
            member.mode = 0o644
            member.size = len(data)
            tar.addfile(member, io.BytesIO(data))
    return validate_tar(archive, expected)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--site", type=Path, default=Path("_site"))
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--manifest", type=Path)
    parser.add_argument("--sha256")
    args = parser.parse_args()
    if args.manifest is None:
        name = os.environ.get("MANIFEST_NAME", "")
        require(re.fullmatch(r"web-teste-[A-Za-z0-9_-]+\.sha256", name), "Nome de manifesto inválido.")
        args.manifest = Path(".github/release-manifests") / name
    checksum = args.sha256 or os.environ.get("MANIFEST_SHA256")
    print(json.dumps(package(args.site, args.archive, approved_files(args.manifest, checksum))))


if __name__ == "__main__":
    main()
