"""UTF-16 offset helpers and common utilities for layers-py."""

from __future__ import annotations

import hashlib
import os
from typing import List, Set

IGNORED_DIRS: Set[str] = {
    "node_modules",
    "dist",
    "build",
    ".git",
    ".layers",
    "coverage",
    ".next",
    ".worktrees",
    "vendor",
    "testdata",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".tox",
    ".eggs",
    ".gradle",
}


def short_sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:8]


def full_sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def utf16_len(s: str) -> int:
    if s.isascii():
        return len(s)
    # BMP characters (<= U+FFFF) are 1 UTF-16 code unit; astral chars are 2
    extra = sum(1 for ch in s if ord(ch) > 0xFFFF)
    return len(s) + extra


class SourceMap:
    """Fast bidirectional mapping between (lineno, utf8_col), Python str index, and JS UTF-16 offset."""

    def __init__(self, text: str) -> None:
        self.text = text
        self.lines: List[str] = text.splitlines(keepends=True)
        if not self.lines:
            self.lines = [""]
        self.is_bmp: bool = text.isascii() or all(ord(ch) <= 0xFFFF for ch in text)

        self.line_py_starts: List[int] = [0] * (len(self.lines) + 1)
        self.line_utf16_starts: List[int] = [0] * (len(self.lines) + 1)
        py_acc = 0
        u16_acc = 0
        for i, line in enumerate(self.lines):
            self.line_py_starts[i] = py_acc
            self.line_utf16_starts[i] = u16_acc
            py_acc += len(line)
            u16_acc += len(line) if self.is_bmp else utf16_len(line)
        self.line_py_starts[len(self.lines)] = py_acc
        self.line_utf16_starts[len(self.lines)] = u16_acc

    def pos_to_py(self, lineno: int, utf8_col: int) -> int:
        """Convert 1-indexed lineno and UTF-8 byte column offset to Python str index."""
        if lineno < 1:
            return 0
        if lineno > len(self.lines):
            return len(self.text)
        line = self.lines[lineno - 1]
        if utf8_col <= 0:
            return self.line_py_starts[lineno - 1]
        if line.isascii():
            return self.line_py_starts[lineno - 1] + min(utf8_col, len(line))
        raw = line.encode("utf-8")
        prefix = raw[:utf8_col].decode("utf-8", errors="ignore")
        return self.line_py_starts[lineno - 1] + len(prefix)

    def py_to_utf16(self, py_idx: int) -> int:
        if py_idx <= 0:
            return 0
        if py_idx >= len(self.text):
            return self.line_utf16_starts[len(self.lines)]
        if self.is_bmp:
            return py_idx
        return utf16_len(self.text[:py_idx])

    def utf16_to_py(self, u16_idx: int) -> int:
        if u16_idx <= 0:
            return 0
        if self.is_bmp:
            return min(u16_idx, len(self.text))
        if u16_idx >= self.line_utf16_starts[len(self.lines)]:
            return len(self.text)
        # Binary search line
        lo, hi = 0, len(self.lines) - 1
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if self.line_utf16_starts[mid] <= u16_idx:
                lo = mid
            else:
                hi = mid - 1
        rem = u16_idx - self.line_utf16_starts[lo]
        line = self.lines[lo]
        acc = 0
        for j, ch in enumerate(line):
            if acc >= rem:
                return self.line_py_starts[lo] + j
            acc += 2 if ord(ch) > 0xFFFF else 1
        return self.line_py_starts[lo] + len(line)

    def pos_to_utf16(self, lineno: int, utf8_col: int) -> int:
        return self.py_to_utf16(self.pos_to_py(lineno, utf8_col))

    def line_end_py(self, lineno: int) -> int:
        """Return Python str index at the end of 1-indexed lineno (excluding trailing newline)."""
        if lineno < 1:
            return 0
        if lineno > len(self.lines):
            return len(self.text)
        line = self.lines[lineno - 1]
        trimmed = line.rstrip("\r\n")
        return self.line_py_starts[lineno - 1] + len(trimmed)

    def line_start_py(self, lineno: int) -> int:
        if lineno < 1:
            return 0
        if lineno > len(self.lines):
            return len(self.text)
        return self.line_py_starts[lineno - 1]


def to_posix_rel(root_dir: str, abs_path: str) -> str:
    rel = os.path.relpath(abs_path, root_dir)
    return rel.replace(os.sep, "/")


def is_test_file(rel_path: str) -> bool:
    base = os.path.basename(rel_path)
    if base.startswith("test_") and base.endswith(".py"):
        return True
    if base.endswith("_test.py"):
        return True
    if base == "conftest.py":
        return True
    parts = rel_path.split("/")
    if any(p in ("tests", "test") for p in parts[:-1]) and base.endswith(".py"):
        # Inside tests/ directory, helper files like __init__.py aren't test files,
        # but test_*.py / *_test.py are already matched above.
        return base.startswith("test") or base.endswith("_test.py")
    return False
