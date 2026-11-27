# vk-mail-mcp (`@steelrework/vk-mail-mcp`)

MCP-сервер для **VK Mail и Почты Mail.ru** (`@mail.ru`, `@vk.com`, `@bk.ru`, `@inbox.ru`, `@list.ru`, `@internet.ru`) от команды [SteelRework](https://steelrework.com).

Поддерживает **два способа подключения** — **OAuth2 (`XOAUTH2`) в 1 клик** и **пароль для внешнего приложения**, работу с **вложениями**, ответы в ветку (`reply_email`), режимы безопасности (`READ_ONLY` / `DRAFT_ONLY`) и два транспорта: `stdio` (Claude / Cursor / Antigravity) и `Streamable HTTP` (мультиюзер для веб-платформ вроде SteelRework).

---

## Инструменты (9 tools)

| Tool | Описание |
| --- | --- |
| `list_folders` | Список папок (`INBOX`, `Отправленные`, `Черновики`, `Спам`, `Корзина`) со счётчиками |
| `search_emails` | Поиск и список писем по отправителю, получателю, теме, тексту, дате, непрочитанным |
| `read_email` | Полный текст письма, заголовки и список вложений |
| `download_attachment` | Скачивание вложения из письма на диск |
| `send_email` | Отправка письма (текст / HTML, `cc`, `bcc`, **вложения**) |
| `reply_email` | Ответ прямо в ветку (`In-Reply-To` / `References` + вложения) |
| `create_draft` | Сохранение черновика в папку `Черновики` (с вложениями) |
| `update_email_flags` | Прочитано / непрочитано / флажок |
| `move_emails` | Перемещение писем между папками |

---

## Подключение — 2 способа

### Способ 1 — OAuth2 (`XOAUTH2`) в 1 клик *(рекомендуется)*

1. Создай приложение на [o2.mail.ru/app](https://o2.mail.ru/app/), включи галочку **«Доступ к почтовому ящику по IMAP, POP и SMTP»** и добавь `redirect_uri`:
   ```text
   http://localhost:3847/oauth/callback
   ```
2. Один раз авторизуйся через браузер:
   ```bash
   MAILRU_CLIENT_ID=... MAILRU_CLIENT_SECRET=... npx @steelrework/vk-mail-mcp login
   ```
   Токены сохранятся локально в `~/.vk-mail-mcp/tokens.json` (права `0600`) и будут обновляться автоматически.
3. Добавь в конфиг MCP-клиента (Claude Desktop / Cursor / Antigravity):
   ```json
   {
     "mcpServers": {
       "vk-mail": {
         "command": "npx",
         "args": ["-y", "@steelrework/vk-mail-mcp"],
         "env": {
           "MAILRU_CLIENT_ID": "your_client_id",
           "MAILRU_CLIENT_SECRET": "your_client_secret"
         }
       }
     }
   }
   ```

---

### Способ 2 — Пароль для внешнего приложения *(без создания OAuth-приложения)*

1. Создай пароль приложения на [account.mail.ru/user/2-step-auth/passwords](https://account.mail.ru/user/2-step-auth/passwords/).
2. Добавь в конфиг MCP-клиента:
   ```json
   {
     "mcpServers": {
       "vk-mail": {
         "command": "npx",
         "args": ["-y", "@steelrework/vk-mail-mcp"],
         "env": {
           "IMAP_USER": "you@mail.ru",
           "IMAP_PASS": "your_app_password"
         }
       }
     }
   }
   ```

---

## Мультиюзер режим (Streamable HTTP для SteelRework и веб-агентов)

Запуск HTTP-сервера:
```bash
MCP_HTTP_PORT=3848 MCP_HTTP_TOKEN=your_internal_secret npx @steelrework/vk-mail-mcp --http
```

Эндпоинт `POST /mcp` принимает креды конкретного пользователя в заголовках:
- **Через OAuth2 (`XOAUTH2`):** `X-Mailru-User` + `X-Mailru-Access-Token`
- **Через App Password:** `X-Mailru-User` + `X-Mailru-Pass`
- Опционально: `X-Mailru-From-Name`, `Authorization: Bearer <MCP_HTTP_TOKEN>`

---

## Режимы безопасности

- `MAILRU_READ_ONLY=true` — только чтение и поиск (отправка, черновики, флаги и перемещения заблокированы).
- `MAILRU_DRAFT_ONLY=true` — агент может читать и создавать черновики, но не может отправлять письма.

## License

MIT — [SteelRework](https://steelrework.com)
