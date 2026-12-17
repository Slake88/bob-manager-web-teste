import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import tarfile


MARKER = ".last_build_id"
NOJEKYLL = ".nojekyll"
ROLLBACK_MANIFEST = "web-teste-20261216-227cedc5.sha256"
ROLLBACK_HASH = "6899de3c6d6549baf910b4d256455e4f5e136e9c118d41efebc278d23f22b87b"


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
        and ".." not in name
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
             "manifest.json"} <= records.keys(), "Ficheiro essencial ausente do manifesto.")
    rollback = manifest.name == ROLLBACK_MANIFEST and checksum == ROLLBACK_HASH
    require(("manifest-teste.json" in records) == rollback,
            "Manifesto alternativo permitido apenas para o ponto de reversão aprovado.")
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


def expected_directories(files):
    return {"."} | {
        parent.as_posix()
        for name in files
        for parent in PurePosixPath(name).parents
    }


def validate_tar(archive, expected):
    require(0 < archive.stat().st_size < 10_000_000_000, "Dimensão do tar inválida.")
    records = {}
    directories = {}
    expected_dirs = expected_directories(expected)
    end = 0
    with archive.open("rb") as headers, tarfile.open(archive, "r:") as tar:
        for member in tar:
            name = member.name
            require(member.offset == end and member.offset_data == end + tarfile.BLOCKSIZE,
                    "O tar contém cabeçalhos adicionais.")
            headers.seek(end)
            header = headers.read(tarfile.BLOCKSIZE)
            require(header[257:265] == tarfile.GNU_MAGIC, "Cabeçalho fora do formato GNU tar.")
            raw, _, padding = header[:100].partition(b"\0")
            require(not any(padding) and raw.startswith(b"./"), "Cabeçalho sem prefixo ./ válido.")
            require(member.type in {tarfile.REGTYPE, tarfile.DIRTYPE} and not member.linkname,
                    f"Entrada que não é um ficheiro regular ou diretório no tar: {name}")
            is_dir = member.type == tarfile.DIRTYPE
            path = raw[2:].decode("ascii")
            if is_dir and path.endswith("/"):
                path = path[:-1]
            path = "." if raw == b"./" and is_dir else path
            require((path == "." and raw == b"./" or canonical(path))
                    and raw == (b"./" if path == "." else
                                ("./" + path + ("/" if is_dir else "")).encode("ascii")),
                    f"Caminho não canónico no tar: {name}")
            require(path not in records and path not in directories,
                    f"Caminho duplicado no tar: {path}")
            require((path == ".") == (end == 0), "Raiz ./ ausente ou fora da primeira entrada.")
            if path != ".":
                require(PurePosixPath(path).parent.as_posix() in directories,
                        f"Diretório pai ausente ou fora de ordem: {path}")
            if is_dir:
                require(path in expected_dirs, f"Diretório inesperado no tar: {path}")
                require(member.size == 0 and member.mode == 0o755,
                        f"Dimensão ou permissões de diretório inválidas: {path}")
                directories[path] = {"path": raw.decode("ascii"), "mode": "0755"}
            else:
                require(path in expected, f"Caminho inesperado no tar: {path}")
                require(member.mode == 0o644, f"Permissões de ficheiro inválidas: {path}")
                with tar.extractfile(member) as content:
                    actual = hashlib.file_digest(content, "sha256").hexdigest()
                require(actual == expected[path], f"SHA-256 divergente no tar: {path}")
                records[path] = {"path": path, "archivePath": raw.decode("ascii"),
                                 "mode": "0644", "bytes": member.size, "sha256": actual}
            end = member.offset_data + (
                (member.size + tarfile.BLOCKSIZE - 1) // tarfile.BLOCKSIZE
            ) * tarfile.BLOCKSIZE
    require(records.keys() == expected.keys(),
            "Ficheiros em falta no tar: " + ", ".join(sorted(expected.keys() - records.keys())))
    require(directories.keys() == expected_dirs,
            "Diretórios em falta no tar: " + ", ".join(sorted(expected_dirs - directories.keys())))
    with archive.open("rb") as stream:
        stream.seek(end)
        require(stream.read(2 * tarfile.BLOCKSIZE) == bytes(2 * tarfile.BLOCKSIZE),
                "Terminador do tar inválido.")
        require(all(not any(block) for block in iter(lambda: stream.read(65536), b"")),
                "O tar contém dados após o terminador.")
        stream.seek(0)
        archive_hash = hashlib.file_digest(stream, "sha256").hexdigest()
    return {"sha256": archive_hash, "bytes": archive.stat().st_size,
            "format": "gnu", "directories": [directories[name] for name in sorted(directories)],
            "files": [records[name] for name in sorted(records)]}


def package(site, archive, expected):
    require(site.is_dir() and not site.is_symlink(), "Diretório de publicação inválido.")
    site = site.resolve()
    require(not archive.resolve().is_relative_to(site), "O tar deve ficar fora da área de publicação.")
    for name, checksum in expected.items():
        require(digest(regular_bytes(site, name)) == checksum,
                f"SHA-256 divergente na preparação do tar: {name}")
    env = {**os.environ, "LC_ALL": "C"}
    env.pop("TAR_OPTIONS", None)
    version = subprocess.check_output(["tar", "--version"], env=env)
    require(version.startswith(b"tar (GNU tar) "), "É necessário GNU tar.")
    with archive.open("xb") as stream:
        subprocess.run(["tar", "--format=gnu", "--sort=name", "--mtime=@0",
                        "--owner=0", "--group=0", "--numeric-owner", "--mode=u=rwX,go=rX",
                        "--directory", str(site), "--create", "--file=-", "."],
                       check=True, stdout=stream, env=env)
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

