"""Build the self-contained NoteZ vault plugin with Python 3."""

import base64
import hashlib
import io
from pathlib import Path
import re
import shutil
import tarfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent
URL = "https://registry.npmjs.org/harper.js/-/harper.js-3.2.0.tgz"
DIGEST = "TDsvGAavw1G0tDNzAkzDkv2Q/Z0kRSXgA4cJepdiiqJ9AJH2dr68D40W7W5uKiskZES/u3mjfgIdOEXVZCdhtA=="


def build():
    with urlopen(URL, timeout=120) as response:
        package = response.read()
    if hashlib.sha512(package).digest() != base64.b64decode(DIGEST):
        raise ValueError("Harper package checksum mismatch")
    with tarfile.open(fileobj=io.BytesIO(package), mode="r:gz") as archive:
        loader = archive.extractfile("package/dist/binaryInlined.js").read()
        engine = re.search(rb'"(data:application/wasm;base64,[A-Za-z0-9+/=]+)"', loader)
        if not engine:
            raise ValueError("Missing inlined WebAssembly module")
        glue = archive.extractfile("package/dist/BinaryModule-DMhzYB6c.js").read()

    output = ROOT / "dist" / "english-proofreader"
    shutil.copytree(ROOT / "src", output, dirs_exist_ok=True)
    (output / "harper.js").write_bytes(glue)
    (output / "engine.txt").write_bytes(engine[1])
    print(output)


if __name__ == "__main__":
    build()
