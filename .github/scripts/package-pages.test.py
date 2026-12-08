import io
from pathlib import Path
import runpy
import tarfile
import tempfile
import unittest


guard = runpy.run_path(str(Path(__file__).with_name("package-pages.py")))
validate_tar = guard["validate_tar"]
digest = guard["digest"]


class FinalTarTest(unittest.TestCase):
    approved = {"CNAME": b"teste.bobmanager.blueonblack.pt\n",
                "index.html": b"index", ".nojekyll": b""}
    expected = {name: digest(data) for name, data in approved.items()}

    def reject(self, change, reason):
        with tempfile.TemporaryDirectory(prefix="bob-pages-tar-") as directory:
            path = Path(directory) / "artifact.tar"
            records = [(tarfile.TarInfo(name), data) for name, data in self.approved.items()]
            with tarfile.open(path, "x", format=tarfile.USTAR_FORMAT) as tar:
                for member, data in change(records):
                    member.size = len(data)
                    tar.addfile(member, io.BytesIO(data))
            with self.assertRaisesRegex(ValueError, reason):
                validate_tar(path, self.expected)

    def test_unexpected_file(self):
        self.reject(lambda rows: rows + [(tarfile.TarInfo("extra.txt"), b"extra")], "inesperado")

    def test_missing_nojekyll(self):
        self.reject(lambda rows: [row for row in rows if row[0].name != ".nojekyll"], r"em falta.*\.nojekyll")

    def test_nonempty_nojekyll(self):
        self.reject(lambda rows: [(m, b"x" if m.name == ".nojekyll" else data) for m, data in rows],
                    r"SHA-256 divergente.*\.nojekyll")

    def test_last_build_id(self):
        self.reject(lambda rows: rows + [(tarfile.TarInfo(".last_build_id"), b"id")], "inesperado")

    def test_modified_bytes_same_size(self):
        self.reject(lambda rows: [(m, b"Index" if m.name == "index.html" else data) for m, data in rows],
                    "SHA-256 divergente")

    def test_duplicate(self):
        self.reject(lambda rows: rows + [rows[1]], "duplicado")

    def test_noncanonical(self):
        self.reject(lambda rows: rows + [(tarfile.TarInfo("assets/../index.html"), b"index")], "não canónico")

    def test_symbolic_link(self):
        member = tarfile.TarInfo("alias")
        member.type = tarfile.SYMTYPE
        member.linkname = "index.html"
        self.reject(lambda rows: rows + [(member, b"")], "não é um ficheiro regular")

    def test_hard_link(self):
        member = tarfile.TarInfo("alias")
        member.type = tarfile.LNKTYPE
        member.linkname = "index.html"
        self.reject(lambda rows: rows + [(member, b"")], "não é um ficheiro regular")

    def test_git_infrastructure(self):
        self.reject(lambda rows: rows + [(tarfile.TarInfo(".git/config"), b"example")], "não canónico")


if __name__ == "__main__":
    unittest.main(verbosity=2)
