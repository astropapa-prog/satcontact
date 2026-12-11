# Локальные библиотеки (для PWA / офлайн)

Скачайте и положите сюда файлы:

## lib/

| Файл | URL |
|------|-----|
| **satellite.min.js** | https://cdn.jsdelivr.net/npm/satellite.js@6/dist/satellite.min.js |
| **d3.min.js** | https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js |
| **topojson.min.js** | https://cdn.jsdelivr.net/npm/topojson-client@3/dist/topojson-client.min.js |
| **leaflet.js** | https://unpkg.com/leaflet@1.9.4/dist/leaflet.js |
| **leaflet.css** | https://unpkg.com/leaflet@1.9.4/dist/leaflet.css |

Leaflet 1.9.4 (карта модуля 2: плитки, жесты, уровни) — лицензия BSD-2-Clause, текст в `leaflet-LICENSE.txt`.
Файлы — из пакета `leaflet@1.9.4` (реестр npm), байт в байт; суммы сверены с хешами проекта
(ветка `v1` репозитория Leaflet, `docs/_config.yml`):
`leaflet.js` — sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=,
`leaflet.css` — sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=.
Картинки из стилей Leaflet (`images/…`) не нужны: значки слоёв и маркеров карта не использует.

## data/

| Файл | URL |
|------|-----|
| **countries-50m.json** | https://cdn.jsdelivr.net/npm/world-atlas@2/countries-50m.json |
