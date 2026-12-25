"""A type checker catches a level or category the schema does not name.

tests/typing_check.py marks each line that must fail with `type: ignore`;
the checkers here fail on an ignore that is not needed, so the run passes
only if exactly those lines fail.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).parent
ROOT = HERE.parent
CHECK = HERE / "typing_check.py"


def test_mypy() -> None:
    api = pytest.importorskip("mypy.api")
    out, err, status = api.run(
        [
            "--strict",
            "--warn-unused-ignores",
            "--no-incremental",
            "--cache-dir",
            os.devnull,
            str(ROOT / "src" / "statoss"),
            str(CHECK),
        ]
    )
    assert status == 0, out + err


def test_pyright() -> None:
    """Runs where pyright is installed: `uv run --with pyright pytest`."""
    pytest.importorskip("pyright")
    pyright = shutil.which("pyright", path=str(Path(sys.executable).parent))
    if pyright is None:
        pytest.skip("pyright is not on the path")
    run = subprocess.run(
        [pyright, str(ROOT / "src" / "statoss"), str(CHECK)],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    assert run.returncode == 0, run.stdout + run.stderr
