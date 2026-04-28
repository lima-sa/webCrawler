# Web Crawler — Документация

## Что это

Полноценный веб-краулер с настоящим автономным воспроизведением сайтов. Запускает реальный Chromium, перехватывает ВСЕ сетевые запросы браузера, сохраняет каждый ресурс (JS, CSS, шрифты, WebGL-текстуры, аудио, 3D-модели). После краулинга **переписывает все URL в CSS/JS файлах** на локальные пути — сохранённый сайт полностью работает через обычный Express-сервер без SW. Service Worker остаётся только резервным механизмом.

---

## Стек

- **Frontend**: React + Vite + TypeScript — тёмный терминальный UI (SCRAPE_TERM)
- **Backend**: Express 5 + TypeScript (Node.js)
- **Браузер**: Playwright + Chromium headless (Nix-путь в Replit)
- **Перехват ресурсов**: `page.on("response")` — захватывает ВСЕ сетевые ответы браузера
- **Оффлайн-воспроизведение**: Service Worker с точной картой всех URL → локальных файлов
- **Парсинг / перезапись HTML**: Cheerio + `page.evaluate()` на живом DOM
- **Хранение**: файловая система + персистентный индекс (`_sessions_index.json`)
- **Просмотр**: встроенный статический сервер `/api/viewer/site/:sessionId`

---

## Архитектура (13 фаз)

| Фаза | Что происходит |
|------|---------------|
| 1 | **Перехват** `page.on("response")` — слушаем все сетевые ответы ДО навигации |
| 2 | **Навигация**: `page.goto(url, { waitUntil: "domcontentloaded" })` |
| 3 | **Определение SPA**: `window.THREE`, `window.React`, `#__next`, `<canvas>` и др. |
| 4 | **Ожидание гидратации**: `networkidle` + `MutationObserver` DOM-settle |
| 5 | **Lazy-load прокрутка**: скролл страницы → тригер отложенных ресурсов |
| 6 | **Скриншот** — сохраняем визуальный снимок (в т.ч. WebGL) как референс |
| 7 | **Экстракция из живого DOM**: ссылки, Next.js/Nuxt роуты, изображения |
| 8 | **`page.content()`** — финальный rendered HTML (включая CSS-in-JS стили) |
| 9 | **BFS**: ссылки того же домена добавляются в очередь |
| 10 | **Перезапись HTML**: `<script src>`, `<link href>`, `<img>`, inline `url()` → локальные пути |
| 11 | **Инъекция guard-скрипта + SW**: изоляция iframe + регистрация SW как резерва |
| 12 | **Генерация `sw.js`** (резервный механизм): точная карта `originalUrl → localApiUrl` |
| 13 | **Перезапись CSS/JS файлов** на диске: все URL-литералы заменяются на локальные пути через единый regex-проход |

---

## Как работает оффлайн-воспроизведение

### Что перехватывается

`page.on("response")` захватывает абсолютно всё, что загружает браузер:
- JavaScript-бандлы (Three.js, React, анимации)
- CSS (включая CSS-in-JS, Astro-сборки) — сохраняются с расширением `.css`
- Шрифты (.woff2, .otf) — например, `Aeonik-Medium.woff2`
- WebGL-текстуры (.webp, .ktx2, .basis, .exr, .hdr, .dds)
- 3D-модели (.glb, .gltf, .bin)
- Аудио (.ogg, .mp3) — фоновая музыка 3D-сцен
- API-ответы (JSON, Vimeo oEmbed и т.д.)
- Ресурсы с других доменов (lusion.dev, googletagmanager.com, CDN)
- Файлы без расширения (напр. `/gtag/js?id=...`) получают расширение по `Content-Type` (`.js`, `.json` и т.д.)

### Как работает перезапись CSS/JS (фаза 13)

После того как все страницы обойдены и все ассеты сохранены:

1. Строится **единый regex** из всех ~100+ захваченных URL (sorted by length desc)
2. Каждый `.css` / `.js` / текстовый файл читается с диска
3. **Один regex-проход** заменяет все вхождения оригинальных URL на `/api/viewer/site/{id}/assets/...`
4. CSS дополнительно обрабатывается через `rewriteCssUrls()` — разрешает relative `url()` относительно оригинального URL CSS-файла
5. Результат записывается обратно на диск

После этого браузер делает `fetch("/api/viewer/site/{id}/assets/...")` напрямую — без Service Worker!

```typescript
// Пример: hoisted.CJiXW_YI.js ДО перезаписи
fetch("https://lusion.dev/assets/textures/LDR_RGB1_0.png")

// После перезаписи (фаза 13)
fetch("/api/viewer/site/abc-123/assets/lusion.dev/assets/textures/LDR_RGB1_0.png")
```

### Что делает Service Worker (теперь резерв)

```javascript
// sw.js генерируется с точной картой всех перехваченных URL
const EXACT_MAP = {
  "https://lusion.co/_astro/about.CNa9RfUh.css": "/api/viewer/site/{id}/assets/...",
  "https://lusion.dev/assets/audios/cinematic_0.ogg": "/api/viewer/site/{id}/assets/...",
  "https://lusion.dev/assets/projects/oryzo_ai/home.webp": "/api/viewer/site/{id}/assets/...",
  // ... все 105 ресурсов
};

self.addEventListener('fetch', (event) => {
  // SW перехватывает ЛЮБОЙ fetch от страницы
  const local = EXACT_MAP[event.request.url];
  if (local) event.respondWith(fetch(local)); // отдаём локальный файл
  // иначе — пропускаем в сеть
});
```

### Поток воспроизведения

1. Открыть `/api/viewer/site/{sessionId}/index.html`
2. Браузер загружает HTML → статические ресурсы из локальных API-путей (перезаписаны)
3. SW регистрируется → страница автоматически перезагружается
4. Three.js инициализируется, делает `fetch("https://lusion.dev/assets/...")`
5. **SW перехватывает** → возвращает локальный файл из `/api/viewer/site/.../assets/lusion.dev/...`
6. WebGL-контекст создаётся → шейдеры компилируются → 3D-сцена **реально рендерится**

---

## Как запустить

### В среде Replit

Всё уже запущено. Откройте превью — увидите интерфейс краулера.

---

### На своём ноутбуке (Windows / macOS / Linux / WSL)

#### Требования

| Инструмент | Минимальная версия | Установка |
|---|---|---|
| Node.js | 20 LTS+ | https://nodejs.org |
| pnpm | 9+ | `npm i -g pnpm` |
| Git | любая | https://git-scm.com |

> **macOS**: требуется XCode CLI Tools — `xcode-select --install`

---

#### Шаг 1 — Скачать проект из Replit

**Вариант A: через Replit Shell**

В Shell Replit выполните:
```bash
cd /home/runner/workspace
zip -r /tmp/scrapeterm.zip . \
  --exclude "*/node_modules/*" \
  --exclude "*/.git/*" \
  --exclude "*/crawled-sites/*" \
  --exclude "*/.local/*"
```
Затем скачайте через **Files → /tmp/scrapeterm.zip → Download** и распакуйте.

**Вариант B: через GitHub**
```bash
git clone https://github.com/<your-username>/<repo>.git scrapeterm
cd scrapeterm
```

---

#### Шаг 2 — Установить зависимости

```bash
cd scrapeterm
pnpm install
```

---

#### Шаг 3 — Установить Chromium для Playwright

**macOS / Linux / WSL:**
```bash
pnpm --filter @workspace/api-server exec playwright install chromium
```

**Windows (PowerShell от Администратора):**
```powershell
pnpm --filter @workspace/api-server exec playwright install chromium
```

> Скачает ~170 MB Chromium. На Linux/WSL дополнительно:
> ```bash
> pnpm --filter @workspace/api-server exec playwright install-deps chromium
> ```

---

#### Шаг 4 — Запустить API-сервер

Откройте **первый терминал** в папке проекта:

**macOS / Linux / WSL:**
```bash
cd artifacts/api-server
pnpm run dev
```

**Windows — PowerShell:**
```powershell
cd artifacts\api-server
pnpm run dev
```

**Windows — CMD:**
```cmd
cd artifacts\api-server
pnpm run dev
```

Сервер запустится на `http://localhost:8080` (порт по умолчанию).

> Хотите другой порт? Задайте переменную перед командой:
> - PowerShell: `$env:PORT=9000; pnpm run dev`
> - CMD: `set PORT=9000 && pnpm run dev`
> - macOS/Linux: `PORT=9000 pnpm run dev`

> **Сессии сохраняются** в `%USERPROFILE%\crawled-sites\` (Windows) или `~/crawled-sites/` (macOS/Linux).

---

#### Шаг 5 — Запустить веб-интерфейс

Откройте **второй терминал** в папке проекта:

**macOS / Linux / WSL:**
```bash
cd artifacts/crawler-ui
pnpm run dev
```

**Windows — PowerShell:**
```powershell
cd artifacts\crawler-ui
pnpm run dev
```

**Windows — CMD:**
```cmd
cd artifacts\crawler-ui
pnpm run dev
```

Откройте браузер: **http://localhost:5173**

> Если нужен другой порт UI:
> - PowerShell: `$env:PORT=4000; pnpm run dev`
> - CMD: `set PORT=4000 && pnpm run dev`

---

#### Шаг 6 — Открыть сохранённые сайты

После краулинга интерфейс покажет ссылку вида:

```
http://localhost:5173/api/viewer/site/<session-id>
```

Просто нажмите **OPEN** в интерфейсе — ссылка видна сразу после старта краулинга.

Или напрямую через curl / PowerShell:

**macOS / Linux / WSL:**
```bash
# Список сессий
curl http://localhost:8080/api/crawler/sessions

# Запустить краулинг
curl -X POST http://localhost:8080/api/crawler/start \
  -H "Content-Type: application/json" \
  -d '{"url": "https://lusion.co", "depth": 2}'
```

**Windows — PowerShell:**
```powershell
# Список сессий
Invoke-RestMethod http://localhost:8080/api/crawler/sessions

# Запустить краулинг
Invoke-RestMethod -Method POST http://localhost:8080/api/crawler/start `
  -ContentType "application/json" `
  -Body '{"url": "https://lusion.co", "depth": 2}'
```

---

#### Переменные окружения

| Переменная | Дефолт | Описание |
|---|---|---|
| `PORT` | `8080` (api) / `5173` (ui) | Порт сервиса |
| `API_PORT` | `8080` | Порт api-server (для Vite proxy на UI) |
| `CRAWLED_SITES_DIR` | `~/crawled-sites` | Папка для сохранения сессий |
| `PLAYWRIGHT_BROWSERS_PATH` | авто | Кастомный путь к Chromium |

---

#### Структура файлов

```
scrapeterm/
├── artifacts/
│   ├── api-server/            # Express-бэкенд (порт 8080)
│   │   ├── src/
│   │   │   ├── lib/crawler.ts     # Движок краулера (Playwright)
│   │   │   └── routes/crawler.ts  # REST API + viewer
│   │   └── .env.example           # Шаблон переменных окружения
│   └── crawler-ui/            # React+Vite фронтенд (порт 5173)
│       └── .env.example           # Шаблон переменных окружения
├── pnpm-workspace.yaml        # Монорепо-конфигурация
└── inf.md                     # Эта документация
```

---

#### Troubleshooting

**`Error: No usable sandbox`** (Linux / WSL):
```bash
sudo sysctl -w kernel.unprivileged_userns_clone=1
```
(уже прописан `--no-sandbox` в коде, это резервный вариант)

**Chromium не найден:**
```bash
# macOS/Linux
ls ~/.cache/ms-playwright/
pnpm --filter @workspace/api-server exec playwright install chromium

# Windows (PowerShell)
dir $env:LOCALAPPDATA\ms-playwright
pnpm --filter @workspace/api-server exec playwright install chromium
```

**Порт занят:**
- PowerShell: `$env:PORT=8081; pnpm run dev`
- CMD: `set PORT=8081 && pnpm run dev`
- macOS/Linux: `PORT=8081 pnpm run dev`

**Windows: `'pnpm' is not recognized`:**
```powershell
npm install -g pnpm
# Перезапустить PowerShell
```

**Windows: ошибка запуска Playwright / Chromium:**  
Убедитесь, что запускаете PowerShell **не от Администратора** — Chromium sandbox конфликтует с правами администратора.

**WSL2 — браузер невидим:** Это ожидаемо, краулинг работает в headless-режиме.

---

## Как пользоваться

### 1. Запуск краулинга

1. Вставьте URL в поле **Target URL** (например `https://lusion.co`)
2. Выберите глубину **Depth** (1–5)
3. Нажмите **START**

### 2. Наблюдение в реальном времени

- Живой лог: видны все фазы, кол-во перехваченных ресурсов, генерация SW
- Ключевые события: `SPA detected`, `WebGL/3D detected`, `105 assets intercepted`, `sw.js generated`

### 3. Просмотр результатов

- **PAGES CRAWLED → Open** — открыть сохранённую страницу (SW запустит Three.js локально)
- **SCREENSHOTS** — галерея скриншотов из Playwright (референс реального рендера)

---

## Что сохраняется

```
~/crawled-sites/
├── _sessions_index.json              # Персистентный индекс (переживает рестарты)
└── <session-id>/
    ├── index.html                    # HTML с перезаписанными статическими URL + SW-регистрацией
    ├── sw.js                         # Service Worker: 105+ ресурсов в карте offline-кеша
    ├── assets/
    │   ├── lusion.co/
    │   │   ├── _astro/               # JS/CSS бандлы Astro
    │   │   └── assets/
    │   │       ├── fonts/            # Шрифты (Aeonik-Medium.woff2, ...)
    │   │       └── images/           # Иконки, текстуры
    │   └── lusion.dev/
    │       └── assets/
    │           ├── projects/         # WebP-текстуры карт глубины для 3D
    │           └── audios/           # Аудио для 3D-сцен (.ogg)
    ├── screenshots/
    │   └── index.jpg                 # Скриншот реального рендера из Playwright
    └── links.json                    # BFS-индекс с метаданными
```

---

## Изоляция SPA-роутера (техническое решение)

### Проблема

Lusion.co использует Astro с клиентским роутером. Когда сайт открывается по нашему viewer-пути (`/api/viewer/site/{id}/`) вместо оригинального домена, Astro не находит роут и делает:

```javascript
// В hoisted.js (minified):
console.error("route not found for path: " + this.path),
window.location.href = window.location.origin  // редирект на http://localhost/
```

Это уводило iframe с сохранённого сайта, создавая бесконечную петлю перезагрузки.

### Решение: Патч JS-бандла на лету

При отдаче `hoisted.js` сервер заменяет редирект на no-op **без перезаписи файла**:

```typescript
// crawler.ts — функция patchJs()
src = src.replace(
  /window\.location\.href\s*=\s*window\.location\.origin/g,
  "void 0"  // no-op: роутер логирует ошибку, но не навигирует
);
```

Результат: Astro `console.error` срабатывает (не критично), но `window.location.href =` удалён → сайт остаётся на месте и Three.js запускается нормально.

### Дополнительная защита (guard script в HTML)

В `<head>` (до всех скриптов сайта) инжектируется охранный скрипт:

```javascript
// Блокируем history.pushState/replaceState за пределы viewer-пути
history.pushState = function(st,ti,url) {
  if (isViewerPath(url)) _origPush(st,ti,url);  // только viewer-пути
};
// Перехватываем fetch — возвращаем 200 {} вместо 401/403
window.fetch = function(input, init) {
  return _origFetch(input, init).then(resp =>
    (resp.status === 401 || resp.status === 403)
      ? new Response('{}', { status: 200 })
      : resp
  );
};
```

---

## Демонстрация (собеседование)

### Сценарий:

1. **START** на `https://lusion.co`
2. Лог показывает: `WebGL/3D detected` → `105 assets intercepted` → `sw.js (23KB, 105 assets)`
3. **PAGES CRAWLED → Open** — открывается сохранённая страница
4. **Первая загрузка**: статические ресурсы из локального кеша, SW устанавливается
5. **Автоматическая перезагрузка** (SW берёт управление)
6. **Three.js запускается**: загружает текстуры → **SW перехватывает** → отдаёт с диска
7. **WebGL сцена рендерится** — мышь работает, анимации работают

### Ключевые тезисы:

| Тезис | Техническая суть |
|-------|-----------------|
| "Перехват на уровне браузера" | `page.on("response")` — не парсим HTML, слушаем реальные сетевые ответы |
| "Service Worker = оффлайн-прокси" | SW перехватывает fetch(), возвращает локальные файлы |
| "Two-pass URL rewriting" | Статические ресурсы в HTML → локальные пути; динамические fetch() → через SW |
| "Кросс-доменные ресурсы" | lusion.dev, CDN и т.д. — SW перехватывает по точному URL |
| "JS-патч на лету" | `hoisted.js` модифицируется при отдаче — редиректы Astro-роутера заменяются на `void 0` |
| "CDN_PATH rewrite" | Условное `hostname=="lusion.co"&&CDN_PATH="https://lusion.dev"` заменяется безусловным `CDN_PATH="/api/viewer/site/id/assets/lusion.dev"` — Three.js видит локальный путь всегда |
| "Guard script" | В `<head>` до всех скриптов — fetch/XHR/Image прокси перехватывает оставшиеся кросс-доменные запросы к lusion.dev, vimeocdn.com и т.д. |
| "BFS с глубиной" | Очередь URL + visited Set + ограничение depth |
| "Персистентные сессии" | `_sessions_index.json` → History не теряется при рестарте сервера |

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
| GET | `/api/viewer/site/:id/{*path}` | Конкретный файл (HTML, CSS, sw.js, скриншот) |

```bash
# Запуск через curl
curl -X POST http://localhost:8080/api/crawler/start \
  -H "Content-Type: application/json" \
  -d '{"url": "https://lusion.co", "depth": 2}'
```
