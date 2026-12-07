#!/usr/bin/env python3
"""
SatContact — скрипт обновления TLE (data/tle.txt).

Источники по приоритету (решение владельца 07.12.2026):
  1. Space-Track.org — главный: все спутники списка NORAD_IDS одним запросом.
  2. McCants inttles (https://mmccants.org/tles/inttles.zip) — для спутников, которых
     Space-Track не публикует (военные геостационары: USA 155, SICRAL 1B, SICRAL 2).
     Это ежедневный пересчёт наблюдений любителей «на сегодня» с допущением, что
     спутник держат на точке. Регистрация и ключ не нужны.
  3. N2YO.com — низший: только если у спутника нет набора ни в Space-Track, ни в
     McCants, ни в прежнем data/tle.txt. Для военных геостационаров N2YO пересылает
     непересчитанный набор McCants classfd, по которому расчёт уводит спутник с точки.

Сбой источника не выбрасывает спутник из файла: остаётся прежний набор из data/tle.txt.

Учётные данные из переменных окружения:
  SPACETRACK_USER, SPACETRACK_PASS — вход Space-Track (обязательны)
  N2YO_API_KEY — ключ N2YO (необязателен: без него шаг 3 пропускается)
Необязательно:
  MCCANTS_INTTLES_URL — другой адрес архива McCants (для проверки поведения при сбое)

Использование:
  python scripts/update_tle.py

Выход:
  data/tle.txt — две строки на спутник, по возрастанию номера NORAD, окончания строк LF.
Код возврата: 0 — всё получено; 1 — файл записан, но Space-Track не ответил
(остались прежние наборы); 2 — нет учётных данных или нечего записывать.
"""

import io
import os
import sys
import zipfile
from pathlib import Path
from typing import Dict, Optional, Tuple

try:
    import requests
except ImportError:
    print("Ошибка: требуется библиотека requests. Установите: pip install requests", file=sys.stderr)
    sys.exit(2)

Tle = Tuple[str, str]

# Список NORAD ID спутников, TLE которых нужно собирать.
# При добавлении/удалении — правьте только этот список: источник скрипт выберет сам.
NORAD_IDS = [
    20253, 20776, 22787, 23467, 23967,
    25544, 25967, 26635, 27168, 27607,
    28117, 28899, 30794, 32294, 34810,
    35943, 36582, 38098, 39034, 39215,
    40296, 40614, 40931, 43678, 43700,
    43803, 44453, 44909, 45254, 52145,
    57172, 59112, 67291,
]

SPACETRACK_LOGIN_URL = "https://www.space-track.org/ajaxauth/login"
SPACETRACK_TLE_URL = (
    "https://www.space-track.org/basicspacedata/query/class/gp/"
    "NORAD_CAT_ID/{ids}/orderby/NORAD_CAT_ID%20asc/format/tle/emptyresult/show"
)
MCCANTS_INTTLES_URL = "https://mmccants.org/tles/inttles.zip"
N2YO_TLE_URL = "https://api.n2yo.com/rest/v1/satellite/tle/{norad_id}"

USER_AGENT = "SatContact-TLE-Updater/2.0"

# Alpha-5: номера 100000+ в TLE пишутся буквой и четырьмя цифрами (A0057 = 100057);
# букв I и O в наборе нет.
ALPHA5_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ"


def warn(message: str) -> None:
    """Предупреждение в журнал; в GitHub Actions — ещё и пометка на странице запуска."""
    print(f"Предупреждение: {message}", file=sys.stderr)
    if os.environ.get("GITHUB_ACTIONS") == "true":
        print(f"::warning::{message}")


def parse_catalog_number(field: str) -> Optional[int]:
    """Номер NORAD из поля TLE (5 знаков): цифры или Alpha-5. None — не номер."""
    field = field.strip()
    if not field:
        return None
    if field.isdigit():
        return int(field)
    head, tail = field[0].upper(), field[1:]
    if len(field) == 5 and head in ALPHA5_LETTERS and tail.isdigit():
        return (ALPHA5_LETTERS.index(head) + 10) * 10000 + int(tail)
    return None


def tle_checksum_ok(line: str) -> bool:
    """Контрольная сумма строки TLE: сумма цифр и минусов (за 1) по модулю 10."""
    if len(line) < 69 or not line[68].isdigit():
        return False
    total = 0
    for ch in line[:68]:
        if ch.isdigit():
            total += int(ch)
        elif ch == "-":
            total += 1
    return total % 10 == int(line[68])


def parse_tle_text(text: str) -> Dict[int, Tle]:
    """
    Достаёт из текста пары строк TLE. Годится и для двухстрочного формата, и для
    трёхстрочного (с именем перед парой), и для любых окончаний строк.
    Пара берётся, только если номера в обеих строках совпадают и суммы верны.
    """
    result: Dict[int, Tle] = {}
    lines = [ln.rstrip() for ln in text.splitlines()]
    i = 0
    while i + 1 < len(lines):
        line1, line2 = lines[i], lines[i + 1]
        if line1.startswith("1 ") and line2.startswith("2 "):
            n1 = parse_catalog_number(line1[2:7])
            n2 = parse_catalog_number(line2[2:7])
            if n1 is not None and n1 == n2 and tle_checksum_ok(line1) and tle_checksum_ok(line2):
                result[n1] = (line1, line2)
            i += 2
        else:
            i += 1
    return result


def fetch_spacetrack(session: requests.Session, user: str, password: str) -> Optional[Dict[int, Tle]]:
    """Вход и один запрос по всему списку. None — источник не ответил."""
    try:
        login_resp = session.post(
            SPACETRACK_LOGIN_URL,
            data={"identity": user, "password": password},
            timeout=30,
        )
        login_resp.raise_for_status()
    except requests.RequestException as e:
        warn(f"Space-Track: ошибка входа: {type(e).__name__}")
        return None

    # При ошибке входа Space-Track отвечает 200 и текстом с сообщением
    if "Login Failed" in login_resp.text or login_resp.status_code != 200:
        warn("Space-Track: неверный логин или пароль")
        return None

    url = SPACETRACK_TLE_URL.format(ids="%2C".join(str(n) for n in NORAD_IDS))
    try:
        tle_resp = session.get(url, timeout=60)
        tle_resp.raise_for_status()
    except requests.RequestException as e:
        warn(f"Space-Track: ошибка загрузки TLE: {type(e).__name__}")
        return None

    found = parse_tle_text(tle_resp.text)
    if not found:
        warn("Space-Track: в ответе нет ни одного набора TLE")
        return None
    return found


def fetch_mccants(session: requests.Session) -> Optional[Dict[int, Tle]]:
    """Скачивает архив inttles.zip и разбирает наборы. None — источник не ответил."""
    url = os.environ.get("MCCANTS_INTTLES_URL") or MCCANTS_INTTLES_URL
    try:
        resp = session.get(url, timeout=60)
        resp.raise_for_status()
        with zipfile.ZipFile(io.BytesIO(resp.content)) as archive:
            names = [n for n in archive.namelist() if n.lower().endswith((".tle", ".txt"))]
            if not names:
                warn("McCants: в архиве нет файла с TLE")
                return None
            text = archive.read(names[0]).decode("ascii", errors="replace")
    except requests.RequestException as e:
        warn(f"McCants: ошибка загрузки: {type(e).__name__}")
        return None
    except (zipfile.BadZipFile, KeyError, OSError) as e:
        warn(f"McCants: архив не читается: {type(e).__name__}")
        return None

    found = parse_tle_text(text)
    if not found:
        warn("McCants: в архиве нет ни одного набора TLE")
        return None
    return found


def fetch_n2yo(norad_id: int, api_key: str, session: requests.Session) -> Optional[Tle]:
    """Набор одного спутника с N2YO. None — не получен."""
    url = N2YO_TLE_URL.format(norad_id=norad_id)
    try:
        resp = session.get(url, params={"apiKey": api_key}, timeout=30)
        resp.raise_for_status()
        tle_str = resp.json().get("tle")
    except requests.RequestException as e:
        # Текст исключения не печатаем: в нём адрес запроса с ключом
        warn(f"N2YO: ошибка загрузки NORAD {norad_id}: {type(e).__name__}")
        return None
    except (ValueError, AttributeError):
        warn(f"N2YO: неверный ответ для NORAD {norad_id}")
        return None
    if not tle_str or not isinstance(tle_str, str):
        warn(f"N2YO: пустое поле tle для NORAD {norad_id}")
        return None
    return parse_tle_text(tle_str).get(norad_id)


def read_previous(path: Path) -> Dict[int, Tle]:
    """Прежние наборы из data/tle.txt (их оставляем при сбое источника)."""
    try:
        return parse_tle_text(path.read_text(encoding="utf-8", errors="replace"))
    except OSError:
        return {}


def main() -> int:
    user = os.environ.get("SPACETRACK_USER")
    password = os.environ.get("SPACETRACK_PASS")
    if not user or not password:
        print(
            "Ошибка: задайте переменные окружения SPACETRACK_USER и SPACETRACK_PASS",
            file=sys.stderr,
        )
        return 2

    repo_root = Path(__file__).resolve().parent.parent
    output_path = repo_root / "data" / "tle.txt"
    output_path.parent.mkdir(parents=True, exist_ok=True)
    previous = read_previous(output_path)

    session = requests.Session()
    session.headers.update({"User-Agent": USER_AGENT})

    spacetrack = fetch_spacetrack(session, user, password)
    mccants = fetch_mccants(session)
    n2yo_key = os.environ.get("N2YO_API_KEY")

    result: Dict[int, Tle] = {}
    sources: Dict[str, list] = {"Space-Track": [], "McCants": [], "прежний набор": [], "N2YO": []}
    missing = []

    for norad_id in NORAD_IDS:
        if spacetrack and norad_id in spacetrack:
            result[norad_id] = spacetrack[norad_id]
            sources["Space-Track"].append(norad_id)
        elif mccants and norad_id in mccants:
            result[norad_id] = mccants[norad_id]
            sources["McCants"].append(norad_id)
        elif norad_id in previous:
            result[norad_id] = previous[norad_id]
            sources["прежний набор"].append(norad_id)
        else:
            tle = fetch_n2yo(norad_id, n2yo_key, session) if n2yo_key else None
            if tle:
                result[norad_id] = tle
                sources["N2YO"].append(norad_id)
            else:
                missing.append(norad_id)

    for name, ids in sources.items():
        if ids:
            print(f"{name}: {len(ids)} — {', '.join(str(n) for n in ids)}")
    if sources["прежний набор"]:
        warn("оставлен прежний набор для NORAD " + ", ".join(str(n) for n in sources["прежний набор"]))
    if missing:
        warn("нет набора ни в одном источнике для NORAD " + ", ".join(str(n) for n in missing))

    if not result:
        print("Ошибка: не получено ни одного набора, файл не изменён", file=sys.stderr)
        return 2

    content = "".join(f"{l1}\n{l2}\n" for _, (l1, l2) in sorted(result.items()))
    output_path.write_bytes(content.encode("ascii"))
    print(f"TLE сохранён: {output_path} — {len(result)} из {len(NORAD_IDS)} спутников")

    return 0 if spacetrack else 1


if __name__ == "__main__":
    sys.exit(main())
