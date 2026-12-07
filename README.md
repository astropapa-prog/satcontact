# satcontact
SatContact — менеджер частот и AR-трекер спутников (PWA)

## Источники данных
Орбитальные данные (TLE) в `data/tle.txt` собирает `scripts/update_tle.py` (GitHub Actions, четыре раза в сутки):
- [Space-Track.org](https://www.space-track.org/) — основной источник;
- каталог наблюдателей-любителей Майка Маккантса, [mmccants.org](https://mmccants.org/tles/) (`inttles`) —
  для спутников, которых Space-Track не публикует;
- [N2YO.com](https://www.n2yo.com/) — запасной.
