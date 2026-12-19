#!/usr/bin/env python3
"""Единый проверятор Контура А (EDD) для проекта intonation-coach."""
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent
REQUIRED_DOCS = ["Сейчас.md", "Принято.md", "Замысел.md", "pasport_idei.md"]


def main() -> int:
    missing = [name for name in REQUIRED_DOCS if not (ROOT / name).exists()]
    if missing:
        print(f"СТОП: отсутствуют обязательные файлы EDD: {', '.join(missing)}")
        return 1

    if "--edd-only" in sys.argv:
        print("OK (edd-only): базовые файлы EDD на месте")
        return 0

    # Проверка синтаксиса всех JS-файлов (включая браузерные app.js и pitch-worklet.js)
    js_files = sorted(
        list((ROOT / "public").rglob("*.js")) + list((ROOT / "server").rglob("*.js"))
    )
    for js_file in js_files:
        syn = subprocess.run(["node", "--check", str(js_file)], cwd=ROOT, text=True)
        if syn.returncode != 0:
            print(f"СТОП: синтаксическая ошибка в {js_file.relative_to(ROOT)}")
            return syn.returncode

    proc = subprocess.run(
        ["node", "--test", "tests/edd/pitch_and_probe.test.js"],
        cwd=ROOT,
        text=True,
    )
    if proc.returncode != 0:
        print("СТОП: экзамены EDD не прошли")
        return proc.returncode

    print("OK: все экзамены Контура А зелёные")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
