from pathlib import Path
import tomllib
import unittest


class FormattingTests(unittest.TestCase):
    def test_all_python_lines_respect_configured_limit(self):
        root = Path(__file__).resolve().parents[1]
        config = tomllib.loads((root / "pyproject.toml").read_text())
        limit = config["tool"]["ruff"]["line-length"]
        self.assertEqual(limit, 100)
        for directory in ("accounting", "tests"):
            for path in sorted((root / directory).rglob("*.py")):
                for number, line in enumerate(path.read_text().splitlines(), 1):
                    with self.subTest(path=path.relative_to(root), line=number):
                        self.assertLessEqual(len(line), limit)
