"""Is this a complete PDF? The Python twin of worker/src/pdfcheck.ts (pdfIntegrity), for the
pipeline scripts that store or read PDFs (ingest_sample.py, extract_text.py, repair_truncated.py).

Why: Wayback Machine captures of ePrint PDFs were sometimes cut off at crawl time at a round size
(1 MiB in 2019-2025 crawls, 5 MiB in some 2025 crawls). A cut-off file still starts with %PDF-,
so a header check accepts it, but it lacks the end of the file: `startxref` and `%%EOF`.
"""

import os
import re

MIB = 1024 * 1024
# Sizes at which captures were seen cut off; a file of exactly one of these sizes is suspect.
ROUND_SIZES = (1 * MIB, 2 * MIB, 5 * MIB, 10 * MIB)
_TAIL = 2048


def problem_bytes(head, tail, size):
    """head: the first bytes, tail: the last <= 2 KiB, size: the file's length.
    Returns a short reason the file is not a complete PDF, or None."""
    if size < 32 or not head.startswith(b"%PDF-"):
        return "no %PDF- header"
    t = tail.decode("latin-1")
    if "%%EOF" not in t:
        cut = f" (exactly {size // MIB} MiB: a capture cut off at crawl time)" if size in ROUND_SIZES else ""
        return f"truncated: no %%EOF end-of-file marker{cut}"
    m = None
    for m in re.finditer(r"startxref\s+(\d+)\s+%%EOF", t):
        pass
    if not m:
        return "truncated: no startxref before %%EOF"
    if int(m.group(1)) >= size:
        return "truncated: xref offset past the end of the file"
    return None


def problem(path):
    """Reason the PDF file at `path` is not complete, or None."""
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        head = f.read(8)
        f.seek(max(0, size - _TAIL))
        tail = f.read()
    return problem_bytes(head, tail, size)


def problem_data(data):
    return problem_bytes(data[:8], data[-_TAIL:], len(data))
