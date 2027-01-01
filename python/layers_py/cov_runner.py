#!/usr/bin/env python3
"""Zero-dependency Python line-coverage runner for a single test file.

Usage:
    cov_runner.py <rootDir> <testFileAbs> <outJsonPath> [--pytest]

Executes the test file under sys.settrace (recording only lines inside rootDir)
and writes { "rel/path.py": [line1, line2, ...] } to outJsonPath.
"""

from __future__ import annotations

import json
import os
import sys
import unittest
from typing import Any, Dict, Set


def main() -> None:
    if len(sys.argv) < 4:
        sys.exit(2)

    root_dir = os.path.realpath(os.path.abspath(sys.argv[1]))
    test_file = os.path.realpath(os.path.abspath(sys.argv[2]))
    out_path = sys.argv[3]
    use_pytest = "--pytest" in sys.argv[4:]

    # Ensure root_dir and root_dir/src are on sys.path
    src_dir = os.path.join(root_dir, "src")
    if os.path.isdir(src_dir) and src_dir not in sys.path:
        sys.path.insert(0, src_dir)
    if root_dir not in sys.path:
        sys.path.insert(0, root_dir)

    root_prefix = root_dir + os.sep
    executed: Dict[str, Set[int]] = {}
    filename_cache: Dict[str, str] = {}

    def tracer(frame: Any, event: str, arg: Any) -> Any:
        if event == "line":
            fn = frame.f_code.co_filename
            rel = filename_cache.get(fn)
            if rel is None:
                real = os.path.realpath(fn) if os.path.isabs(fn) else ""
                if real.startswith(root_prefix) and real != test_file:
                    rel = os.path.relpath(real, root_dir).replace(os.sep, "/")
                else:
                    rel = ""
                filename_cache[fn] = rel
            if rel:
                s = executed.get(rel)
                if s is None:
                    s = set()
                    executed[rel] = s
                s.add(frame.f_lineno)
        return tracer

    sys.settrace(tracer)
    try:
        if use_pytest:
            try:
                import pytest  # type: ignore

                pytest.main(["-q", "--no-header", test_file])
            except Exception:
                use_pytest = False

        if not use_pytest:
            import importlib.util

            spec = importlib.util.spec_from_file_location("_layers_cov_mod", test_file)
            if spec and spec.loader:
                mod = importlib.util.module_from_spec(spec)
                try:
                    spec.loader.exec_module(mod)
                except Exception:
                    mod = None
                if mod is not None:
                    loader = unittest.TestLoader()
                    suite = loader.loadTestsFromModule(mod)
                    if suite.countTestCases() > 0:
                        with open(os.devnull, "w") as devnull:
                            runner = unittest.TextTestRunner(verbosity=0, stream=devnull)
                            runner.run(suite)
                    else:
                        # Fallback for plain pytest-style `def test_*()` functions when pytest isn't installed
                        for attr_name in dir(mod):
                            if attr_name.startswith("test_"):
                                fn = getattr(mod, attr_name)
                                if callable(fn):
                                    try:
                                        fn()
                                    except Exception:
                                        pass
    finally:
        sys.settrace(None)

    serializable = {k: sorted(v) for k, v in executed.items() if v}
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(serializable, f)


if __name__ == "__main__":
    main()
