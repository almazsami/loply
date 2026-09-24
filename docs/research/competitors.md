# Loply — разбор конкурентов: рекуррентные платежи через смарт-контракты

Дата сбора: 22.09.2026. Все цифры и статусы проверять перед тем, как закладывать в модель, —
публичные рейткарды в этом сегменте почти всегда неполные.

---

## 1. Короткий вывод

**Идея не уникальна — уникальна ниша.** Pull-модель (клиент даёт allowance,
процессинг списывает по расписанию) с 2022 года реализована у Loop, Radom, Sphere,
Superfluid и десятка мелких протоколов. Но:

- **Рынок консолидируется и редеет.** Loop (главный EVM-игрок) — команда ушла в Lead Bank
  в декабре 2025. Helio — куплен MoonPay в январе 2025. Yoki Finance — домен продаётся.
- **Почти никто не публикует цены.** Из 10 платформ в обзоре Eco только у Stripe есть
  живой рейткард. Значит, рынок продаётся через сейлзов, а не self-serve.
- **Все игроки — не кастодиальные процессоры.** Они гоняют деньги wallet → wallet.
  Никто из них не даёт мерчанту внутренний баланс + выплаты + AML + внутренние переводы
  в одном контуре. Radom ближе всех, но он US/UK-ориентирован и не работает в EU/EEA.
- **Ниша, где реально пусто:** USDT-ориентированный, high-risk-friendly процессинг
  с рекуррентом + кастодиальным балансом. Это ровно поле Cryptomus/NOWPayments,
  а у них «рекуррент» — не ончейн-pull, а списание с внутреннего баланса.

**Позиционирование Loply:** не «ещё один Loop», а «Cryptomus с настоящим ончейн-pull».
Комбинация pull-мандатов + внутреннего леджера + выплат + AML — вот что никто не собрал.

---

## 2. Сводная таблица

| Игрок | Модель разрешения | Сети | Комиссия | Кастоди | Статус |
|---|---|---|---|---|---|
| Loop Crypto | ERC-20 approve → свой контракт тянет | Solana, Optimism, Base, Polygon, Arbitrum, Ethereum, BNB | не публикуется | нет | команда в Lead Bank с 12.2025 |
| Radom | «automatedEVMSubscription»: allowance + контракт подписки | 10+ блокчейнов | от 0.5% | да, баланс в Radom | живой, не работает в EU/EEA |
| MoonPay Commerce (ex-Helio) | хостед-чекаут, подписки на стороне платформы | Solana, Ethereum, Polygon, Base, Bitcoin | исторически 2% (1% с HelioX), своп 0.25%, офрамп 0.5%, high-risk от 2% | да | живой |
| Sphere Pay | нативная программа Solana, без escrow и предоплаты | Solana, Eclipse | не публикуется | нет | живой |
| Stripe Stablecoin Subscriptions | SetupIntent + `payment_method_data[type]=crypto`, off_session | USDC: Tempo, Ethereum, Solana, Polygon, Base | 1.5% | да | preview, по заявке |
| Solana Subscriptions & Allowances | нативная ончейн-программа, 3 паттерна | Solana | бесплатно (open source) | нет | mainnet с 06.2026 |
| Superfluid | стриминг, один tx открывает поток | Polygon, Optimism, Arbitrum, Avalanche, BNB, Gnosis, Celo | протокол без комиссии | нет | живой |
| Cryptomus | списание с внутреннего баланса плательщика | 100+ монет / ~10 сетей | 0.4%–2% (новым 2%) | да | живой |
| NOWPayments | e-mail-подписки, инвойс каждый период | широкая | ~0.5% | да | живой |
| Bybit Pay Recurring | преавторизация внутри аккаунта биржи | внутри Bybit | по договору | да | закрытая бета |
| Yoki Finance | non-custodial протокол подписок | EVM | фикс на газ | нет | **мёртв**, домен продаётся |

---

## 3. Карточки по игрокам

### Loop Crypto — главный ориентир по механике

- Сайт: https://www.loopcrypto.xyz/ · Док: https://docs.loopcrypto.xyz/ · API: https://www.loopcrypto.xyz/api
- **Механика:** клиент подписывает approve контракту Loop. Loop получает данные инвойса,
  проверяет баланс и allowance, проверяет подпись мерчанта — и шлёт транзакцию.
  Формулировка из их FAQ: работает как карта — кошелёк авторизован, каждый период
  списание идёт без действий клиента.
- **Сети по умолчанию:** Solana, Optimism, Base, Polygon, Arbitrum, Ethereum, BNB Smart Chain.
  Тестнеты: Sepolia, Solana Devnet. По запросу — любая EVM-сеть.
- **Токены:** любые ERC-20 и SPL. Для подписок вместо нативного ETH — WETH (важно:
  нативный токен нельзя тянуть через allowance).
- **Ценообразование:** привязка к USD через оракул (CoinMarketCap) в момент каждого
  списания, либо фиксация в токене.
- **Кастоди:** никогда не держат средства, только маршрутизируют wallet → wallet.
  Сеттлмент — крипта или фиат на выбор мерчанта.
- **Retry-логика:** предупреждение клиенту до срока, вебхук мерчанту о неудаче,
  повторные попытки до отмены мерчантом.
- **Интеграции:** Stripe (подхват finalized-инвойсов, ретраи каждые 10 минут), Chargebee, OpenPay.
- **Статус:** https://www.lead.bank/blog/loop-crypto-joins-lead — 10.12.2025 команда
  (Eleni Steinman, Shane van Coller) перешла в Lead Bank. Сайт и доки ещё живы, футер 2025.
  Похоже на acquihire: продукт как самостоятельный сервис под вопросом.

**Что забрать:** retry-политику, схему «мерчант подписывает данные платежа, процессинг
проверяет подпись перед списанием», привязку цены к USD через оракул.

### Radom — ближе всего к бизнес-модели Loply

- Сайт: https://www.radom.com/ · Док: https://docs.radom.com/ · API: https://docs.radom.com/api/
- Подписки: https://docs.radom.com/intro/subscriptions/overview/
- **Механика:** в вебхуках видно `automatedEVMSubscription` с полями `buyerAddress`,
  `subscriptionContractAddress`, `recommendedAllowanceDuration` — то есть контракт подписки
  плюс allowance на рекомендованный срок. Payment Link сам триггерит нужные транзакции.
- **Комиссия:** от 0.5%, без setup- и месячных платежей, без надбавки за high-risk.
  Выплаты и возвраты — без комиссии.
- **Охват:** 12+ монет / 10+ блокчейнов (по другим источникам 24 монеты), 410+ кошельков
  через WalletConnect.
- **Продукты:** чекаут, payment links, инвойсы, подписки, донаты, presale, on/off-ramp,
  конвертация, mass payouts, **deposit addresses**, виртуальные счета.
- **Юрлицо:** Radom Pay LLC, Острова Кука, зарегистрирован в FIU. Услуги **не предлагаются
  в EU/EEA**.

**Что забрать:** структура API (Products → Checkout Session → Subscription → Webhook),
набор событий вебхуков, `recommendedAllowanceDuration` как UX-подсказка клиенту.
**Чем отличаться:** они не работают в EU и у них нет упора на USDT/TRON.

### MoonPay Commerce (бывший Helio)

- Док: https://docs.hel.io/ · LLM-дамп доки: https://docs.hel.io/llms-full.txt
- API base: `https://api.hel.io/v1`, devnet `https://api.dev.hel.io/v1`. Auth: `publicKey`
  в query + `Authorization: Bearer` + `x-merchant-id` для партнёров. SDK: `@heliofi/*`.
- **Сети:** Solana, Ethereum, Polygon, Base, Bitcoin. Исторически 80% оборота — Solana.
- **Комиссии (исторические, Helio):** 2% флат, 1% с HelioX Pass NFT, своп 0.25%,
  авто-офрамп 0.5%. High-risk — минимум 2%. Публичного рейткарда у MoonPay Commerce нет.
- **Подписки:** Pay Link с типом subscription — биллинг-период и напоминания о продлении.
  Модель ближе к «инвойс + напоминание», чем к настоящему pull.
- **Объём до покупки:** $1.5 млрд, 6000+ мерчантов, 1 млн+ юзеров.

### Sphere Pay

- Сайт: https://spherepay.co/
- Solana + Eclipse, собственная программа вместо token approvals. TypeScript SDK с React-хуками.
- Их же манифест о проблеме: https://medium.com/@spherepay/true-on-chain-subscriptions-798d4c6625a2
  — критикуют escrow/стриминг за предварительную блокировку средств и предупреждают,
  что allowance без ограничений даёт мерчанту возможность выпить кошелёк. Полезно как
  список возражений, на которые Loply должен отвечать дизайном мандата.
- Рейткарда нет, цена через сейлз.

### Stripe Stablecoin Subscriptions

- Док: https://docs.stripe.com/billing/subscriptions/stablecoins · цены: https://stripe.com/pricing
- **Механика:** обычный Stripe Billing. `SetupIntent` с `usage=off_session`,
  `payment_method_data[type]=crypto`, `mandate_data[customer_acceptance]` — клиент
  редиректится, подключает кошелёк, дальше подписка списывает off_session.
- **Комиссия:** 1.5% от суммы — включая конвертацию в фиат, AML-скрининг кошелька,
  антифрод и спонсирование газа. Единственный публичный рейт на рынке.
- **Сети:** USDC на Tempo, Ethereum, Solana, Polygon, Base; USDP и USDG уже,
  доступ по waitlist (`stablecoin_payments_preview`).
- **Значение для Loply:** 1.5% — это потолок рынка и ориентир, ниже которого надо быть,
  чтобы вообще иметь аргумент. И это планка по полноте: AML + газ + фиат в одной цене.

### Solana Subscriptions & Allowances — нативный примитив

- Анонс: https://solana.com/news/subscriptions-and-allowances · док: https://solana.com/docs/payments/
- Разбор Helius: https://www.helius.dev/blog/solana-subscriptions-recurring-payments
- Mainnet с июня 2026, open source, аудит Cantina/Spearbit, поддержка SPL и Token-2022,
  тесты со Squads multisig и Swig. Построила Moonsong Labs с Solana Foundation.
- **Три паттерна** — их стоит скопировать в модель мандата Loply:
  1. **Allowance (fixed delegation)** — разовая преавторизация до суммы с опциональным сроком.
  2. **Recurring delegation** — до фиксированной суммы за период, лимит сбрасывается
     каждый цикл; условия задаёт **плательщик**, не мерчант. Под зарплаты и подрядчиков.
  3. **Subscription plans** — мерчант публикует тарифы ончейн, условия фиксируются
     в момент подписки; смена цены требует согласия клиента.
- **Угроза:** на Solana коммодити-слой уже бесплатный. Строить платный процессинг
  «только ради списаний» там больше нельзя — деньги только в обвязке (баланс, AML, выплаты).
  На EVM такого стандарта пока нет — вот окно для Loply.

### Superfluid — стриминг, не pull

- https://superfluid.org/ · анонс подписок: https://superfluid.org/post/announcing-superfluid-subscriptions
- Один tx открывает поток, дальше газ не тратится. Сети: Polygon, Optimism, Arbitrum,
  Avalanche, BNB, Gnosis, Celo. Тулкит open source, self-hosted, без комиссии протокола.
- **Минусы для нашей задачи:** нужен wrap в SuperToken, нужен буфер на счету, модель
  «деньги текут постоянно» плохо ложится на инвойсы и бухгалтерию мерчанта.

### Кастодиальные шлюзы: Cryptomus, NOWPayments

- Cryptomus recurring: https://doc.cryptomus.com/merchant-api/recurring/creating
  `POST https://api.cryptomus.com/v1/recurrence/create`, поля `amount`, `currency`, `name`, `period`.
  Плательщика редиректят на сайт Cryptomus, он **логинится**, подтверждает план и платит
  первый раз; дальше списания идут по плану с его аккаунта.
- **Это не ончейн-pull.** Нет approve, нет контракта, нет списания с произвольного адреса —
  есть внутренний баланс и требование, чтобы у плательщика был аккаунт в системе.
- Комиссия: заявлено от 0.4%, но по публичной странице новым мерчантам 2%, ниже — по договору.
- Репутационный риск сегмента: типовые жалобы — отзыв KYC у аккаунтов с крупными балансами
  и заморозка средств на время AML-проверки на дни-недели.
- NOWPayments: раздел Recurring Payments API (Email Subscriptions) —
  https://documenter.getpostman.com/view/7907941/2s93JusNJt

**Вывод:** ровно здесь дыра. У них есть баланс, выплаты, AML, широкая монетная база —
но рекуррент фейковый, требует аккаунта плательщика. У Loop и Radom рекуррент настоящий,
но нет баланса и AML-контура. Loply должен встать между.

### Bybit Pay Recurring Payments

- https://bybit-exchange.github.io/pay-docs/recurring-payments/introduction
- Преавторизация внутри аккаунта биржи: SMS/Face/Password при подписании соглашения,
  типы CYCLE / NON_CYCLE / SINGLE, лимиты на разовое списание и на период, риск-контроль,
  async-уведомление на каждое списание. API закрытый, по запросу.
- **Что забрать:** структура жизненного цикла соглашения и разделение типов лимитов —
  готовая модель мандата от крупного игрока.

### Yoki Finance — кладбище

Non-custodial протокол подписок, фикс-комиссия на покрытие газа. Сейчас домен
yoki.finance выставлен на продажу. Напоминание: чистый протокол без мерчант-обвязки
в этой нише не выживает.

---

## 4. Инфраструктурные стандарты (не конкуренты, а кирпичи)

### ERC-7715 / ERC-7710 — разрешения кошелька

- EIP: https://eips.ethereum.org/EIPS/eip-7715
- MetaMask: https://docs.metamask.io/smart-accounts-kit/concepts/advanced-permissions/
- Анонс: https://metamask.io/news/introducing-advanced-permissions
- `wallet_requestExecutionPermissions` — dApp просит у кошелька ограниченное разрешение,
  кошелёк показывает человекочитаемый экран, юзер может **урезать** параметры
  (`isAdjustmentAllowed`), возвращается `permissionsContext`.
- **Типы разрешений, которые нам прямо нужны:** `erc20-token-periodic` и
  `native-token-periodic` — лимит сбрасывается каждый период; `*-stream` — линейно
  накапливающийся лимит. Это ровно «6 списаний по N» из ТЗ, только лучше.
- Ключевое отличие от `approve()`: у approve нет срока действия, он не покрывает нативный
  токен и не ограничивает, какие функции можно вызывать. ERC-7715 закрывает все три дыры,
  а caveat enforcers проверяют каждое исполнение ончейн.
- **Статус: draft (на апрель 2026).** Продакшн-реализации: MetaMask Delegation Toolkit,
  Coinbase Smart Wallet, Rhinestone, Biconomy, Reown AppKit. Работает со smart accounts;
  обычные EOA получают эти возможности через EIP-7702.

### EIP-7702

Live на мейннете с Pectra (май 2025). Обычный EOA одной транзакцией делегируется
контракту и получает возможности смарт-аккаунта — без миграции кошелька. Это путь
к тому, чтобы условия списания жили в контракте, а не в allowance, при этом клиент
платит с привычного адреса.

### Permit2 (Uniswap)

Единый allowance-менеджер с суммой и сроком, подпись вместо транзакции. Дешевле
и безопаснее голого approve, работает с любым ERC-20. Практичный вариант для MVP,
пока 7715 в драфте. На TRON и Solana не существует.

---

## 5. Выбор сетей: экономика газа

Главный вопрос MVP — сколько стоит **одно списание**, потому что оно повторяется
каждый период и съедает комиссию.

| Сеть | Цена одного pull-списания | Комментарий |
|---|---|---|
| Ethereum L1 | единицы долларов, волатильно | для подписок $10–30 нерентабельно |
| Base / Arbitrum / Optimism | центы | рабочий дефолт |
| Polygon | центы | рабочий дефолт |
| BNB Chain | обычно сильно меньше $1 | много USDT-аудитории |
| **TRON** | **~13 TRX (~$2–4) сжиганием, ~4 TRX (~$1.2) с арендой энергии** | см. ниже |
| Solana | доли цента | но там уже есть бесплатный нативный примитив |

**Про TRON отдельно.** Там ~половина всего оборота USDT (~$86 млрд на апрель 2026,
~75% всех переводов USDT за 2025) — это ваша аудитория. Но:

- TRC-20 поддерживает `approve` / `transferFrom` — pull технически возможен.
- Перевод USDT стоит ~65 000 energy (130 000 на «свежий» адрес) + ~345 bandwidth.
  Без энергии сеть сжигает ~13 TRX. Proposal #104 (29.08.2025) снизил цену энергии
  с 210 до 100 sun — вдвое, но всё равно дорого.
- Обнулить можно только стейкингом (~7000 TRX на одну транзакцию в день) или арендой
  энергии (Tronsave, TronNRG и т.п.) — это отдельная операционная задача и отдельный риск.
- Нет Permit2, нет EIP-7702, нет ERC-7715. Только сырой approve.

**Рекомендация по MVP:** одна EVM-кодовая база, стартовать на **Base + Polygon + BNB**
(+ Arbitrum), где списание стоит центы и работают Permit2/7702. TRON подключать
на втором шаге и **не для подписок, а для депозитов и инвойсов** — там одна транзакция
на платёж, а не двенадцать в год. Solana — либо позже поверх нативной программы,
либо никогда, потому что маржи в самом списании там уже нет.

---

## 6. Условия списания (из ТЗ: «6 списаний», «если баланс > 100»)

Что реально существует на рынке в виде ограничений мандата:

- **N списаний** — не выражается через `approve` напрямую. Либо approve на `N × сумму`
  (грубо, и остаток «зависает» разрешением), либо счётчик в собственном контракте.
  Второе честнее и даёт отмену без транзакции токена.
- **Лимит за период со сбросом** — Solana recurring delegation, MetaMask
  `erc20-token-periodic`, Bybit period limit. Отраслевой стандарт де-факто.
- **Срок действия** — есть везде, кроме голого approve.
- **Потолок разового списания** — Bybit single limit, ERC-7715 value cap.
- **Условие на баланс («списывать только если > 100»)** — ончейн проверяется тривиально
  (`balanceOf` в контракте перед списанием). Но: это **правило мерчанта, а не защита
  плательщика**, и его нельзя делать единственным ограничителем. Всё, что зависит
  от внешних данных (курс, событие в CRM), требует оракула — в MVP такие условия
  не брать вообще, оставить только проверяемые ончейн.

**Вывод по дизайну контракта Loply:** мандат = `{payer, merchant, token, maxAmountPerCharge,
period, maxCharges, expiry, minPayerBalance}` + счётчик исполненных списаний +
`lastChargedAt`. Проверки — в контракте, а не в бэкенде. Кто дёргает списание — кипер,
мерчант или любой адрес — на безопасность влиять не должно; ограничения живут в мандате.

---

## 7. Что проверить дальше

- Живой статус Loop: принимают ли новых мерчантов после перехода в Lead Bank.
- Публичные адреса контрактов Radom в мейннете — посмотреть их реализацию мандата.
- Solana Subscriptions: читать исходники программы как эталон модели разрешений.
- Реальные цены: Radom и Cryptomus — запросить рейткарды под свой профиль.
- Правовой контур: где регистрировать юрлицо, учитывая, что Radom выключил EU/EEA,
  а Stripe зашивает AML в 1.5%.

---

## Источники

- Loop Crypto — https://www.loopcrypto.xyz/ , https://docs.loopcrypto.xyz/ , https://docs.loopcrypto.xyz/stripe/recurring-payments
- Loop → Lead Bank — https://www.lead.bank/blog/loop-crypto-joins-lead
- Radom — https://www.radom.com/pricing , https://docs.radom.com/ , https://docs.radom.com/webhooks/guide/
- MoonPay Commerce — https://docs.hel.io/llms-full.txt , https://support.moonpay.com/en/articles/466267-moonpay-commerce-faqs , https://solanacompass.com/projects/helio
- Sphere Pay — https://spherepay.co/ , https://medium.com/@spherepay/true-on-chain-subscriptions-798d4c6625a2
- Stripe — https://docs.stripe.com/billing/subscriptions/stablecoins , https://stripe.com/pricing
- Solana Subscriptions & Allowances — https://solana.com/news/subscriptions-and-allowances , https://www.helius.dev/blog/solana-subscriptions-recurring-payments
- Superfluid — https://superfluid.org/post/announcing-superfluid-subscriptions
- Cryptomus — https://doc.cryptomus.com/merchant-api/recurring/creating
- NOWPayments — https://documenter.getpostman.com/view/7907941/2s93JusNJt
- Bybit Pay — https://bybit-exchange.github.io/pay-docs/recurring-payments/introduction
- ERC-7715 — https://eips.ethereum.org/EIPS/eip-7715 , https://docs.metamask.io/smart-accounts-kit/concepts/advanced-permissions/ , https://metamask.io/news/introducing-advanced-permissions
- Обзор рынка — https://eco.com/support/en/articles/15182323-best-stablecoin-subscription-billing-apis-in-2026
- TRON-комиссии — https://eco.com/support/en/articles/11855069-usdt-trc20-fees-speed-how-to-send , https://blog.tronsave.io/how-much-does-it-cost-to-send-usdt-trc20/
