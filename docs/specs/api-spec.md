# Спецификация: API мерчанта

Версия: черновик 1.
Ориентир по эргономике — Cryptomus (владелец знает его на память) и Radom.
Отличия от Cryptomus отмечены явно.

---

## 1. Принципы

- **Простое просто, гибкое возможно.** Минимальный запрос на создание плана —
  три поля. Всё остальное имеет разумные значения по умолчанию.
- **Один ресурс — один смысл.** `plan` — что продаём. `mandate` — разрешение
  клиента. `charge` — конкретное списание. Cryptomus смешивает это в
  «recurrence», из-за чего непонятно, что отменяешь.
- **Идемпотентность обязательна.** Любой POST принимает `Idempotency-Key`.
  Повтор с тем же ключом возвращает тот же результат, а не создаёт второй объект.
- **Деньги — строками.** `"amount": "4.00"`, не `4.0`. Числа с плавающей
  точкой в JSON ломаются на округлении.
- Время — ISO 8601 в UTC.

База: `https://api.loply.io/v1`

---

## 2. Аутентификация

Заголовки:

```
X-Merchant-Id: <uuid мерчанта>
X-Signature: <hex HMAC-SHA256 от сырого тела запроса, ключ = api_secret>
X-Timestamp: <unix seconds>
Idempotency-Key: <uuid, для POST>
```

Подпись считается по строке `timestamp + "." + raw_body`. Запрос старше
5 минут отклоняется.

**Почему не как у Cryptomus.** Там подпись — это `md5(base64(json) + api_key)`.
Три проблемы: MD5 не годится для подписи; хеш считается по пересобранному
JSON, а не по исходному телу, из-за чего подпись ломается от различий в
сериализации (их собственная документация предупреждает про экранирование
слешей в PHP против JS); нет метки времени, то есть запрос можно переиграть.
У нас — HMAC-SHA256 по сырым байтам тела плюс timestamp.

---

## 3. Ресурсы

### 3.1. Планы

**`POST /plans`**

```json
{
  "name": "VPN Premium",
  "amount": "4.00",
  "currency": "USD",
  "period": "monthly"
}
```

Полная форма:

```json
{
  "name": "VPN Premium",
  "amount": "4.00",
  "currency": "USD",
  "period": "monthly",
  "period_custom_seconds": null,
  "max_charges": 12,
  "networks": ["bsc", "polygon", "solana"],
  "tokens": ["USDT", "USDC"],
  "fee_bearer": "customer",
  "metadata": { "tariff_id": "premium" }
}
```

`period`: `daily | weekly | monthly | quarterly | yearly | custom`.
`max_charges`: сколько списаний разрешено всего; `null` — без лимита.
`fee_bearer`: `customer` — комиссия сверху цены, `merchant` — из цены.
`networks` / `tokens`: если не указаны — все включённые у мерчанта.

Ответ содержит `plan_id` и расчёт итоговой суммы по каждой сети:

```json
{
  "plan_id": "pl_...",
  "pricing": [
    { "network": "bsc",     "token": "USDT", "customer_pays": "4.12", "merchant_receives": "4.00",
      "breakdown": { "price": "4.00", "commission": "0.02", "transaction_fee": "0.10" } },
    { "network": "polygon", "token": "USDC", "customer_pays": "4.12", "merchant_receives": "4.00",
      "breakdown": { "price": "4.00", "commission": "0.02", "transaction_fee": "0.10" } },
    { "network": "solana",  "token": "USDT", "customer_pays": "4.12", "merchant_receives": "4.00",
      "breakdown": { "price": "4.00", "commission": "0.02", "transaction_fee": "0.10" } }
  ]
}
```

Тариф — ADR 0004: `commission` = 0,5% цены, `transaction_fee` = $0.10 за списание.
`transaction_fee` — фиксированная комиссия за транзакцию: покрывает газ, AML-проверки,
выплаты и инфраструктуру. Это **не** комиссия сети, и так её нигде не называем.
USDC на BNB Chain не поддерживается (ADR 0004).

Мерчант всегда видит, сколько заплатит клиент и сколько получит он. Это то,
чего не хватает в чужих API: приходится считать самому.

**`GET /plans`**, **`GET /plans/{id}`**, **`PATCH /plans/{id}`** (только `name`
и `metadata`; цена меняется созданием нового плана), **`DELETE /plans/{id}`**
(архивирует, действующие мандаты продолжают работать).

### 3.2. Мандаты

**`POST /mandates`** — создаёт ссылку на подписание.

```json
{
  "plan_id": "pl_...",
  "customer_ref": "tg_123456789",
  "network": "bsc",
  "success_url": "https://t.me/mybot",
  "metadata": { "user_id": "123456789" }
}
```

Ответ:

```json
{
  "mandate_id": "md_...",
  "status": "pending",
  "sign_url": "https://pay.loply.io/m/abc123",
  "expires_at": "2026-09-23T12:00:00Z"
}
```

`sign_url` — страница, где клиент подключает кошелёк и подписывает разрешение.
Мерчант шлёт её клиенту в бота. После подписания статус становится `active`,
уходит вебхук `mandate.activated`, и первое списание выполняется сразу.

Статусы: `pending` → `active` → `cancelled` | `exhausted` | `expired`.

`active` ⇄ `delegate_revoked` (только Solana): другое приложение в кошельке клиента
заменило или отозвало разрешение на списание. Списания и ретраи не идут, пока клиент
не подтвердит разрешение повторно по `reconfirm_url`; после этого — снова `active`.
Подробности — `docs/specs/chain-adapter-spec.md`, §3.

**`GET /mandates/{id}`** возвращает в том числе живое состояние из блокчейна:

```json
{
  "mandate_id": "md_...",
  "status": "active",
  "payer_address": "0x...",
  "charges_done": 3,
  "max_charges": 12,
  "next_charge_at": "2026-10-22T18:00:00Z",
  "onchain": {
    "balance_sufficient": true,
    "allowance_remaining": "36.81",
    "cap_per_period": "8.00"
  }
}
```

Поле `onchain` — то, ради чего мерчанты пишут своих индексеров. Здесь оно
бесплатно и позволяет предупредить клиента до отказа.

**`DELETE /mandates/{id}`** — отмена со стороны мерчанта.

**`GET /mandates`** — список с фильтрами по статусу, плану, `customer_ref`.

### 3.3. Списания

**`GET /charges`**, **`GET /charges/{id}`** — только чтение. Списания
создаёт планировщик, а не мерчант.

```json
{
  "charge_id": "ch_...",
  "mandate_id": "md_...",
  "status": "completed",
  "amount_charged": "4.12",
  "merchant_amount": "4.00",
  "commission": "0.02",
  "transaction_fee": "0.10",
  "network": "bsc",
  "tx_hash": "0x...",
  "payer_address": "0x...",
  "charged_at": "2026-09-22T18:00:00Z"
}
```

**`POST /charges/{id}/retry`** — ручной повтор отказавшего списания.
Полезно, когда клиент пополнил кошелёк и просит не ждать следующего ретрая.

### 3.4. Баланс и выплаты

**`GET /balances`**

```json
{
  "balances": [
    { "network": "bsc", "token": "USDT",
      "available": "1240.50", "pending_aml": "18.00", "on_hold": "0.00" }
  ]
}
```

Три числа вместо одного — намеренно. Мерчант должен видеть, что часть денег
на проверке, а не гадать, почему баланс меньше ожидаемого.

**`POST /payouts`**

```json
{
  "network": "bsc",
  "token": "USDT",
  "amount": "1000.00",
  "address": "0x...",
  "idempotency_key": "..."
}
```

**`GET /payouts`**, **`GET /payouts/{id}`**.

### 3.5. Служебное

**`GET /networks`** — включённые сети, токены, текущий фикс комиссии сети,
статус сети (`active` | `paused`). Мерчант должен уметь узнать, что сеть
временно отключена, до того как отправит туда клиента.

**`GET /ping`** — проверка ключей.

---

## 4. Ошибки

```json
{
  "error": {
    "code": "insufficient_allowance",
    "message": "Клиент не дал достаточного разрешения",
    "details": { "required": "4.12", "available": "2.00" }
  }
}
```

Коды машинночитаемые и стабильные. `message` — для человека, на языке
мерчанта, может меняться. `details` — структура, зависящая от кода.

Коды HTTP: 400 — ошибка запроса, 401 — подпись, 403 — доступ, 404 — нет
объекта, 409 — конфликт идемпотентности, 422 — бизнес-правило, 429 — лимит,
5xx — наша проблема.

---

## 5. Лимиты

По умолчанию 100 запросов в минуту на мерчанта, 10 на создание объектов.
Заголовки `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`.

---

## 6. Песочница

Отдельный домен `https://api-sandbox.loply.io/v1` на тестнетах BSC Testnet
и Polygon Amoy. Те же методы, тестовые токены из крана. Без песочницы
интеграция с рекуррентом не отлаживается — цикл слишком длинный.

Для ускорения в песочнице период мандата можно задать в секундах
(`period: "custom"`, `period_custom_seconds: 60`), чтобы месяц проходил за минуту.

---

## 7. Открытые вопросы

- Нужен ли SDK и на чём. Для аудитории Telegram-ботов это Python и Node.
- Готовые модули для популярных панелей VPN (Marzban, 3x-ui, Remnawave) —
  вероятно, более сильный канал привлечения, чем сам API.
- Нужен ли мерчанту веб-хук на приближение окончания разрешения клиента,
  чтобы он сам просил продлить.
