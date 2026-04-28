# Web Crawler — Документация

## Что это

Полноценный веб-краулер с полноценной эмуляцией браузера. Запускает настоящий Chromium headless, полностью выполняет JavaScript (включая SPA-фреймворки, Three.js, WebGL), ждёт стабилизации DOM, затем сохраняет уже отрендеренный HTML, изображения, CSS и скриншоты. Обходит сайт по BFS с ограничением глубины.

---

## Стек

- **Frontend**: React + Vite + TypeScript — тёмный терминальный UI (SCRAPE_TERM)
- **Backend**: Express 5 + TypeScript (Node.js)
- **Браузер**: Playwright + Chromium headless — полное выполнение JS/SPA
- **Парсинг**: Cheerio + `page.evaluate()` на живом DOM после рендера
- **Хранение**: файловая система (HTML + CSS + images + screenshots + links.json)
- **Просмотр**: встроенный статический сервер `/api/viewer/site/:sessionId`

---

## Архитектура краулера (10 фаз)

Каждая страница проходит через конвейер:

| Фаза | Что происходит |
|------|---------------|
| 1 | Навигация: `page.goto(url, { waitUntil: "domcontentloaded" })` |
| 2 | Определение типа сайта: React/Three.js/WebGL/Canvas |
| 3 | Ожидание гидратации SPA: `networkidle` + `MutationObserver` (DOM стабилизация) |
| 4 | Прокрутка страницы — тригер lazy-load контента |
| 5 | Экстракция из живого DOM: `page.evaluate()` — ссылки, картинки, CSS |
| 6 | Скриншот отрендеренной страницы (JPEG) |
| 7 | `page.content()` — финальный rendered HTML |
| 8 | BFS: ссылки того же домена добавляются в очередь |
| 9 | Скачивание изображений + CSS файлов локально |
| 10 | Переписывание HTML: ссылки → локальные файлы |

**Для SPA/Three.js/Canvas** автоматически применяется расширенное ожидание (3 сек + DOM settle).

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
2. Выберите глубину **Depth** (по умолчанию 5)
3. Нажмите **START**

### 2. Наблюдение в реальном времени

- Живой лог в терминальном стиле (автопрокрутка)
- Счётчики страниц / изображений / ссылок обновляются на лету
- Видно каждую фазу: навигация, гидратация, экстракция, скачивание

### 3. Просмотр результатов

- **PAGES CRAWLED** — таблица со статусом, глубиной, кол-вом ссылок + кнопка открытия
- **SCREENSHOTS** — галерея скриншотов отрендеренных страниц (кликабельны)
- **OPEN SAVED SITE** — открыть в браузере через встроенный сервер

---

## Что сохраняется

```
~/crawled-sites/<session-id>/
├── index.html           # Главная страница (rendered DOM)
├── about.html           # Другие страницы
├── images/              # Все скачанные изображения
│   └── img_abc123.jpg
├── css/                 # Скачанные CSS-файлы
│   └── css_abc123.css
├── screenshots/         # Скриншоты каждой страницы
│   └── index.jpg
└── links.json           # Полный BFS-индекс с метаданными
```

**links.json:**
```json
{
  "sessionId": "...",
  "baseUrl": "https://lusion.co",
  "crawledAt": "2026-04-28T...",
  "pages": [
    {
      "url": "https://lusion.co",
      "localPath": "index.html",
      "screenshotPath": "screenshots/index.jpg",
      "depth": 0,
      "links": ["https://lusion.co/about", ...],
      "images": ["https://lusion.co/hero.jpg", ...],
      "status": "success",
      "error": null
    }
  ]
}
```

---

## Особенности работы с SPA

- **Полное JS-выполнение**: JS, React/Vue/Angular-компоненты рендерятся в браузере
- **Определение SPA**: проверяем `window.THREE`, `window.React`, `document.querySelector("canvas")`, `#__next`, `#__nuxt` и др.
- **DOM стабилизация**: `MutationObserver` — ждём 500ms без изменений DOM (max 8s)
- **Lazy-load**: автоматическая прокрутка страницы триггерит загрузку ленивого контента
- **Экстракция из живого DOM**: `page.evaluate()` вместо парсинга raw HTML — захватывает ссылки и картинки, добавленные JS

---

## Демонстрация (собеседование)

### Сценарий демо:

1. **Открыть** — вставить `https://lusion.co` (или `https://threejs.org`), нажать START
2. **Показать лог** — видно каждую фазу: загрузка, SPA-обнаружение, стабилизация, экстракция, скачивание
3. **Вкладка SCREENSHOTS** — показать скриншоты отрендеренных Three.js страниц
4. **Вкладка PAGES CRAWLED** — таблица с BFS-обходом, кнопки открытия каждой страницы
5. **OPEN SAVED SITE** — открыть в браузере

### Ключевые тезисы для защиты:

- **"Используем headless Chromium через Playwright"** — JS выполняется, SPA гидратируется
- **"Ждём networkidle + MutationObserver"** — гарантируем что DOM устоялся
- **"page.evaluate() на живом DOM"** — не парсим raw HTML, работаем с рендером
- **"BFS с ограничением глубины"** — стандартный алгоритм обхода графа
- **"10-фазный пайплайн"** — детерминированный конвейер обработки каждой страницы

---

## API Reference

| Метод | Путь | Описание |
|-------|------|----------|
| POST | `/api/crawler/start` | Запустить краулинг |
| POST | `/api/crawler/stop/:id` | Остановить сессию |
| GET | `/api/crawler/sessions` | Список всех сессий |
| GET | `/api/crawler/sessions/:id` | Детали + лог сессии |
| GET | `/api/crawler/sessions/:id/links` | BFS-индекс страниц |
| GET | `/api/viewer/sessions` | Завершённые сессии |
| GET | `/api/viewer/site/:id` | Открыть спарсенный сайт |
| GET | `/api/viewer/site/:id/:file` | Конкретный файл сайта |

```bash
# Пример запуска через curl
curl -X POST https://your-app.replit.app/api/crawler/start \
  -H "Content-Type: application/json" \
  -d '{"url": "https://lusion.co", "depth": 2}'
```
