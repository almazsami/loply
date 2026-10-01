# Спецификация: адаптер сети

- **Версия:** черновик 1
- **Дата:** 24.09.2026
- **Основание:** план работ по четырём сетям (утверждён владельцем 24.09.2026);
  сети MVP — BNB Chain, Polygon, Solana; TON отложен (вариант A), подключается позже
  отдельным адаптером.

Кипер, сервис подтверждений и леджер не знают, EVM под ними или нет. Всё, что зависит
от сети, живёт в адаптере с одним интерфейсом. Новая сеть = новый адаптер, без правок
в кипере, сервисе подтверждений и леджере.

---

## 1. Интерфейс

```ts
type Units = bigint;          // деньги — только целые, в минимальных единицах токена
type MandateRef = string;     // "bsc:0xContract:42" | "solana:<subscription PDA>" | "ton:<address>"
type TxRef = string;          // EVM tx hash | Solana signature | TON tx hash

interface ChainAdapter {
  readonly chain: "bsc" | "polygon" | "solana" | "ton";

  // бесплатные чтения
  getMandate(ref: MandateRef): Promise<MandateState | null>;
  previewCharges(reqs: ChargeRequest[]): Promise<{ req: ChargeRequest; ok: boolean; reason: ChargeReason }[]>;
  estimateChargeCostUsd(batchSize: number): Promise<{ perCharge: number; asOf: Date }>;

  // кипер
  planCharges(reqs: ChargeRequest[]): Promise<PlannedTx[]>;  // режет по правилам сети
  submit(tx: PlannedTx): Promise<TxRef>;                     // повтор не даёт второго списания
  status(tx: TxRef): Promise<Finality>;

  // сервис подтверждений
  poll(from: Cursor, limit: number): Promise<{ events: Observed[]; reorged: Observed[]; next: Cursor }>;
  finalityOf(ev: Observed): Promise<Finality>;

  // чекаут
  buildMandateSigning(p: MandateParams): Promise<SigningRequest>;  // что подписывает клиент, кто платит комиссию
}

interface ChargeRequest { mandate: MandateRef; amount: Units; chargeRef: string }
interface Observed { chain: string; eventId: string; tx: TxRef; position: Cursor; event: ChainEvent }
type ChainEvent = MandateCreated | Charged | ChargeFailed | MandateCancelled | CapUpdated
                | DelegateRevoked | DelegateRestored | TreasuryInflow;
type Finality = "unknown" | "seen" | "final" | "dropped" | "reverted_by_reorg";
```

Правила:

- **Леджер видит только `Observed` с `finalityOf == "final"`.** Сырых логов, слотов и
  блоков леджер не знает.
- **`eventId` — ключ идемпотентности:** EVM `txHash:logIndex`, Solana `signature:instructionIndex`,
  TON `txHash:messageIndex`. Повторная обработка того же события не создаёт проводку.
- **`MandateRef` начинается с идентификатора сети, а не цепочки** (уточнение 28.09.2026, этап 2a):
  `bsc`, `polygon`, `bsc-testnet`, `polygon-amoy`, чтобы ссылка тестнета не совпала со ссылкой
  мейннета. Адаптер отвечает только по ссылкам на контракт мандатов из своего конфига; ссылку на
  любой другой адрес отклоняет до обращения к ноде — чужой контракт может ответить «ok» на что угодно.
- **`ChargeReason` — один список на все сети** (коды §5 спеки контракта плюс `DelegateRevoked`,
  `ChainUnavailable`, `Unknown`). Вебхук мерчанту не зависит от сети.
- **Окончательность** — по признаку самой сети, а не по числу блоков: EVM — блок с меткой
  `finalized`; Solana — commitment `finalized`; TON — мастерчейн (уточнить при подключении).
- **`poll` и `finalityOf` в коде (этап 3, 29.09.2026)** разложены на три чтения: `tip()` — голова и
  окончательный блок сети, `blockAt(n)` — канонический хеш на высоте, `events(from, to)` — наши
  события в диапазоне. Курсор и сверку хешей ведёт сервис подтверждений
  (`confirmation-service-spec.md` §8), поэтому они одинаковы для всех сетей. Для Solana `number` —
  слот, `hash` — blockhash слота.
- **`Cursor`** — непрозрачная строка, адаптер сам знает, как с неё продолжить и как
  заметить откат: EVM — номер и хеш блока, Solana — слот, TON — логическое время.

## 2. Адаптеры

| Адаптер | Механизм мандата | Первое подписание | Списание |
|---|---|---|---|
| EVM (BNB, Polygon) | `LoplyMandates` + `approve` клиента | клиент платит газ в BNB/POL | кипер, батч до 50 |
| Solana | программа Foundation Subscriptions & Allowances, модель Subscription plan: получатель — только наша казна, списывает только ключ кипера | мы платим комиссию за клиента (fee payer) | кипер, **одно списание на транзакцию** (в батче одна неудача откатывает все) |
| TON | отложен, ADR будущий | — | — |

## 3. Solana: перехват делегата

**Факт.** Программа делает делегатом токен-счёта клиента один PDA
(`SubscriptionAuthority`) на пару «клиент + токен». Все подписки клиента через эту
программу — наших разных мерчантов и любых других сервисов на ней — живут под этим
делегатом и различаются отдельными записями разрешений
(https://solana.com/docs/payments/subscriptions/overview, проверено 24.09.2026).
У токен-счёта Solana один делегат: «Approving a new delegate replaces the previous
delegate and allowance on the account»
(https://solana.com/docs/tokens/basics/approve-delegate, проверено 24.09.2026).
Значит, конфликт возникает **только** с `Approve` стороннего сервиса вне программы:
он молча заменяет делегата, и **все** подписки клиента в этом токене перестают
списываться, при этом в блокчейне остаются «активными» — README программы:
«On-chain 'Active' is not proof of collectability»
(https://github.com/solana-foundation/subscriptions, проверено 24.09.2026).
То же происходит, если клиент сделал `Revoke`, закрыл или опустошил токен-счёт.

**Правила:**

1. **Перед каждым списанием `previewCharges` проверяет делегата:** токен-счёт клиента
   существует, не заморожен, его `delegate` == наш `SubscriptionAuthority` PDA этого
   клиента и токена, `delegated_amount` ≥ суммы. Не сходится — транзакция не
   отправляется, причина `DelegateRevoked`.
2. **Статус мандата `delegate_revoked`** (API, §3.2): ставится при первой такой
   проверке. Ретраи по расписанию не запускаются — без повторного подтверждения
   клиентом они бессмысленны.
3. **Вебхук `mandate.delegate_revoked`** мерчанту — сразу, один раз на переход в статус.
4. **Восстановление.** Клиент открывает ссылку повторного подтверждения и подписывает
   новый `Approve` на `SubscriptionAuthority` (мы платим комиссию). Адаптер видит
   делегата снова → статус `active`, вебхук `mandate.delegate_restored`, пропущенное
   списание выполняется по обычным правилам ретраев.
5. **Проверка всех мандатов клиента.** Делегат общий на все подписки клиента в этом
   токене, поэтому при обнаружении перехвата статус ставится всем его мандатам в этом
   токене, а не одному.

**Текст для клиента** (мерчант показывает в боте или на сайте; ссылка — `reconfirm_url`
из вебхука):

> RU: Автоплатёж за «{название тарифа}» приостановлен: в вашем кошельке другое
> приложение заменило разрешение на списание. Деньги не списывались. Чтобы подписка
> продолжилась, подтвердите разрешение ещё раз — это одна подпись в кошельке,
> комиссию сети оплачиваем мы: {reconfirm_url}
>
> EN: Auto-payment for "{plan name}" is paused: another app in your wallet replaced
> the payment permission. Nothing was charged. To keep your subscription, confirm the
> permission again — one signature in your wallet, we cover the network fee:
> {reconfirm_url}

## 4. Открытые вопросы

- Сколько вычислительных единиц стоит одно списание программой Foundation — не
  опубликовано, замерить на devnet.
- Как Phantom и Solflare показывают клиенту approve на `u64::MAX` — не проверено.
- Для EVM аналогичный случай (клиент обнулил `approve`) сейчас идёт через
  `charge.failed`. Объединять ли его со статусом `delegate_revoked` — решить на этапе 5.
