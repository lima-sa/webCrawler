# Web Crawler — Документация

## Что это

Полноценный веб-краулер с настоящей браузерной эмуляцией. Запускает реальный Chromium headless, полностью выполняет JavaScript (React/Vue/Nuxt/Next.js, Three.js, WebGL), ждёт стабилизации DOM, захватывает **скриншот отрендеренной страницы** (включая WebGL/3D-контент), сохраняет все ресурсы (JS/CSS/шрифты/текстуры/WebAssembly) и встраивает снимок прямо в сохранённый HTML — так WebGL-сцена видна сразу, без запуска JS.

---

## Стек

- **Frontend**: React + Vite + TypeScript — тёмный терминальный UI (SCRAPE_TERM)
- **Backend**: Express 5 + TypeScript (Node.js)
- **Браузер**: Playwright + Chromium headless (Nix-путь в Replit)
- **Перехват ресурсов**: `page.on("response")` — захватывает ВСЕ сетевые ответы браузера
- **Парсинг / перезапись HTML**: Cheerio + `page.evaluate()` на живом DOM
- **Хранение**: файловая система + сессионный индекс (`_sessions_index.json`, персистентный)
- **Просмотр**: встроенный статический сервер `/api/viewer/site/:sessionId`

---

## Архитектура краулера (11 фаз)

Каждая страница проходит через детерминированный конвейер:

| Фаза | Что происходит |
|------|---------------|
| 1 | **Перехват ресурсов** `page.on("response")` — записываем все JS/CSS/шрифты/текстуры |
| 2 | **Навигация**: `page.goto(url, { waitUntil: "domcontentloaded" })` |
| 3 | **Определение SPA**: `window.THREE`, `window.React`, `#__next`, `#__nuxt`, `<canvas>` |
| 4 | **Ожидание гидратации**: `networkidle` + `MutationObserver` DOM-settle (до 12s) |
| 5 | **Lazy-load прокрутка**: имитация скролла → тригер отложенного контента |
| 6 | **Скриншот** (`page.screenshot()`) — захватывает WebGL-пиксели из GPU-буфера |
| 7 | **Экстракция из живого DOM** (`page.evaluate()`): ссылки, Next.js/Nuxt роуты |
| 8 | **`page.content()`** — финальный rendered HTML (включая `<style>` от CSS-in-JS) |
| 9 | **BFS**: ссылки того же домена добавляются в очередь (с учётом Next.js-роутов) |
| 10 | **Перезапись URL** → абсолютные API-пути `/api/viewer/site/{id}/assets/…` |
| 11 | **Инъекция скриншот-оверлея** — в `<body>` вставляется поверх-экран с реальным рендером |

**Ключевое отличие**: в итоговом HTML скриншот показывается **поверх всей страницы** — пользователь сразу видит WebGL/3D, без запуска JS. Кнопка «TRY LIVE JS VERSION» убирает оверлей, открывая сохранённые ресурсы.

---

## Как запустить

### В среде Replit

Всё уже запущено. Откройте превью — увидите интерфейс краулера.

### На своём компьютере

```bash
pnpm install
cd artifacts/api-server && pnpm exec playwright install chromium
# Терминал 1:
cd artifacts/api-server && pnpm run dev
# Терминал 2:
cd artifacts/crawler-ui && pnpm run dev
```

---

## Как пользоваться

### 1. Запуск краулинга

1. Вставьте URL в поле **Target URL** (например `https://lusion.co`)
2. Выберите глубину **Depth** (1–5)
3. Нажмите **START**

### 2. Наблюдение в реальном времени

- Живой лог в терминальном стиле (автопрокрутка)
- Видны ключевые фазы: SPA-детекция, WebGL-детекция, скриншот, перехват N ресурсов

### 3. Просмотр результатов

- **PAGES CRAWLED** — таблица со статусом, глубиной, кол-вом ссылок, ресурсов + кнопка открытия
- **SCREENSHOTS** — галерея скриншотов отрендеренных страниц
- **Кнопка Open** → сохранённая страница открывается с **screenshot overlay** поверх

---

## Что сохраняется

```
~/crawled-sites/
├── _sessions_index.json          # Персистентный индекс всех сессий (переживает рестарт)
└── <session-id>/
    ├── index.html                # HTML с инжектированным скриншот-оверлеем
    ├── assets/                   # Все перехваченные ресурсы
    │   └── lusion.co/
    │       └── _astro/           # JS/CSS/шрифты/WebGL-текстуры...
    ├── screenshots/
    │   └── index.jpg             # Скриншот реального рендера (WebGL включён)
    └── links.json                # BFS-индекс: url, depth, links, assetsDownloaded
```

**Почему assets используют абсолютные API-пути:**
HTML содержит `href="/api/viewer/site/{id}/assets/..."` — это гарантирует корректную загрузку через встроенный сервер, независимо от вложенности страницы.

---

## Особенности работы с WebGL/SPA

### Почему WebGL нельзя "сохранить" обычным способом

WebGL рендерит в `<canvas>` — это пиксели в GPU-буфере, а не HTML. Cheerio, jsdom или любой парсер не видит 3D-контент. `canvas.toDataURL()` возвращает пустое изображение для WebGL без `preserveDrawingBuffer`.

### Наше решение: Playwright screenshot

`page.screenshot()` делает снимок всего экрана браузера напрямую из GPU (composited frame) — **это единственный надёжный способ захватить WebGL-рендер**. Полученный JPEG встраивается в сохранённую страницу как overlay.

### Перехват ресурсов вместо скачивания по URL

`page.on("response")` перехватывает ВСЕ сетевые запросы браузера:
- JavaScript-бандлы (React, Three.js, анимации)
- CSS (включая CSS-in-JS)
- WebGL-текстуры, WASM, 3D-модели (.glb/.gltf)
- Шрифты, иконки

Это работает даже для ресурсов, которые браузер запрашивает из JS через XHR/fetch.

---

## Демонстрация (собеседование)

### Сценарий демо:

1. **Открыть** — вставить `https://lusion.co`, нажать START
2. **Показать лог** в реальном времени:
   - `SPA/canvas detected` — автоматическое определение
   - `WebGL/3D detected` — подтверждение 3D-сцены
   - `104 assets captured` — все ресурсы перехвачены
   - `Injected screenshot overlay` — скриншот WebGL встроен
3. **SCREENSHOTS** — показать скриншот реальной Three.js сцены
4. **PAGES CRAWLED → Open** — открыть сохранённую страницу с screenshot overlay
5. **"TRY LIVE JS VERSION"** — убрать оверлей, посмотреть загрузку сохранённого JS/CSS

### Ключевые тезисы для защиты:

| Тезис | Техническая суть |
|-------|-----------------|
| "Настоящий браузер" | Playwright Chromium — полный V8, GPU WebGL, реальные сетевые запросы |
| "Перехват на уровне браузера" | `page.on("response")` — не парсим HTML, слушаем сеть |
| "WebGL захватывается через скриншот" | `page.screenshot()` → composited GPU frame |
| "Ждём stabilization" | `networkidle` + `MutationObserver` → DOM не меняется 600ms |
| "BFS с глубиной" | Очередь URL + `visited` Set + ограничение depth |
| "Сессии персистентны" | `_sessions_index.json` → History не теряется при рестарте |

---

## API Reference

| Метод | Путь | Описание |
|-------|------|----------|
| POST | `/api/crawler/start` | Запустить краулинг (`{ url, depth }`) |
| POST | `/api/crawler/stop/:id` | Остановить сессию |
| GET | `/api/crawler/sessions` | Список всех сессий |
| GET | `/api/crawler/sessions/:id` | Детали + лог сессии |
| GET | `/api/crawler/sessions/:id/links` | BFS-индекс страниц |
| GET | `/api/viewer/site/:id` | Открыть сохранённый сайт |
| GET | `/api/viewer/site/:id/{*path}` | Конкретный файл (HTML, CSS, скриншот) |

```bash
# Запуск через curl
curl -X POST http://localhost:8080/api/crawler/start \
  -H "Content-Type: application/json" \
  -d '{"url": "https://lusion.co", "depth": 2}'
```
