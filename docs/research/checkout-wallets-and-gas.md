# Исследование: кошельки на чекауте и газ клиента

- **Дата:** 29.09.2026
- **Вход для:** этап чекаута (подписание мандата клиентом), спека контракта §10 (открытые вопросы:
  создание мандата подписью, Permit2), `chain-adapter-spec.md` §2 (кто платит комиссию при подписании).
- **Правило:** каждый факт — со ссылкой и датой проверки. Всё, что проверить не удалось, помечено
  «не проверено». Решений здесь нет — развилки в конце.
- Все чтения из сетей — только `cast call` / `cast code` / `cast storage` / `eth_feeHistory` через
  публичные ноды https://bsc-rpc.publicnode.com и https://polygon-bor-rpc.publicnode.com,
  29.09.2026 ~12:07–12:10 UTC. Ни одной транзакции не отправлено.

---

## 1. Поддержка `permit` (EIP-2612) и `transferWithAuthorization` (EIP-3009) по токенам

### Сводка

| Токен (адрес из ADR 0004) | Прокси? Реализация | `permit` (v,r,s) | `DOMAIN_SEPARATOR` / `nonces` | EIP-3009 | Подписи смарт-кошельков (EIP-1271) | Домен EIP-712 |
|---|---|---|---|---|---|---|
| USDT BNB Chain `0x55d3…7955` | нет, `BEP20USDT` (solc 0.5.16) | **нет** | **нет** | **нет** | — | — |
| USDT0 Polygon `0xc213…8e8F` | да → `0x9004…4229` `UChildUSDT0` (solc 0.6.6) | **да** | да / да | **нет** | нет | **нестандартный:** `EIP712Domain(string name,string version,address verifyingContract,bytes32 salt)`, name `USDT0`, version `1`, salt = chainId 137, **без поля chainId** |
| USDC Polygon `0x3c49…3359` | да → `0x235A…82Cb` `FiatTokenV2_2` (solc 0.6.12) | **да** | да / да | **да** (`transferWithAuthorization`, `receiveWithAuthorization`, `cancelAuthorization`) | да (варианты с `bytes signature`) | стандартный: name `USD Coin`, version `2`, chainId 137 |

### USDT на BNB Chain — `permit` нет

- Исходник верифицирован на Sourcify (полное совпадение байткода), контракт `BEP20USDT`, компилятор
  0.5.16. Внешние функции: `allowance, approve, balanceOf, burn, decimals, decreaseAllowance, getOwner,
  increaseAllowance, mint, name, owner, renounceOwnership, symbol, totalSupply, transfer, transferFrom,
  transferOwnership` (+ геттеры `_decimals, _name, _symbol`). Никаких `permit`, `nonces`,
  `DOMAIN_SEPARATOR`, мета-транзакций.
  Источник: https://sourcify.dev/server/v2/contract/56/0x55d398326f99059fF775485246999027B3197955?fields=abi
  (проверено 29.09.2026). Bscscan отдал 403 на автоматический запрос — исходник там не открывал.
- Подтверждено чтением с ноды 29.09.2026: `DOMAIN_SEPARATOR()`, `nonces(address)`, `version()`,
  `eip712Domain()`, `PERMIT_TYPEHASH()` — откат (`execution reverted`). Слот реализации EIP-1967 пуст —
  контракт не прокси, код не обновляется. В байткоде нет селекторов `permit` (`0xd505accf`),
  `transferWithAuthorization` (`0xe3ee160e`), `executeMetaTransaction` (`0x0c53c51c`).

### USDT0 на Polygon — `permit` есть, но с особенностями

- Прокси: `implementation()` → `0x90040487A6C9F949C4F07CaDCFB0f3B8EEAb4229`, исходник на Sourcify
  (точное совпадение), контракт `UChildUSDT0`
  (https://sourcify.dev/server/v2/contract/137/0x90040487A6C9F949C4F07CaDCFB0f3B8EEAb4229, проверено 29.09.2026).
  Функции включают `permit`, `nonces`, `DOMAIN_SEPARATOR`, `PERMIT_TYPEHASH`, а также
  `executeMetaTransaction` и `getNonce` (нативные мета-транзакции Polygon PoS).
- `PERMIT_TYPEHASH()` = `0x6e71…26c9` = keccak стандартного `Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)` (сверено `cast keccak`).
- `DOMAIN_SEPARATOR()` = `0x7b43b7de…9a05`. Пересчитал: совпадает **только** с доменом
  `EIP712Domain(string name,string version,address verifyingContract,bytes32 salt)`, name `USDT0`,
  version `1`, salt = `0x…89` (137). Со стандартным доменом (с `chainId`) не совпадает ни при каком
  варианте имени/версии. `version()` и `eip712Domain()` откатываются — кошелёк/библиотека не узнает
  домен автоматически, его надо задать вручную.
- Документация Tether USDT0 подтверждает: на Polygon PoS «supports only the classic v, r, s permit,
  which accepts EOA signatures but not EIP-1271 contract wallet signatures», домен с `salt` без `chainId`;
  EIP-3009 на Polygon PoS **не поддерживается**
  (https://docs.usdt0.to/technical-documentation/token-features/, проверено 29.09.2026).
- Детали кода `permit` (Sourcify, файл `UChildUSDT0.sol`):
  - `deadline == 0` означает «без срока» (`require(deadline == 0 || now <= deadline)`).
  - `permit` нельзя вызвать через мета-транзакцию (`PERMIT_META_TX_DISABLED`).
  - Счётчик `nonces` общий для `permit` и `executeMetaTransaction` (один `mapping nonces` из
    `NativeMetaTransaction.sol`).
- **Мета-транзакции.** `executeMetaTransaction(userAddress, functionSignature, r, s, v)` — любой может
  отправить подписанный клиентом вызов, токен выполнит его от имени клиента (`_msgSender()` берёт адрес
  из конца calldata, `ContextMixin`). Значит, **`approve` на USDT0 может отправить за клиента наш
  релейер** — второй путь, кроме `permit`. Тип подписи: `MetaTransaction(uint256 nonce,address from,bytes functionSignature)`
  в том же домене с `salt`. Источник — тот же исходник на Sourcify, `NativeMetaTransaction.sol`, `EIP712Base.sol`.

### USDC на Polygon — полный набор

- Прокси (слот ZeppelinOS) → `0x235AE97b28466Db30469b89A9fe4cFf0659f82Cb`, Sourcify: `FiatTokenV2_2`
  (https://sourcify.dev/server/v2/contract/137/0x235AE97b28466Db30469b89A9fe4cFf0659f82Cb, проверено 29.09.2026).
- С ноды: `version()` = `"2"`, `DOMAIN_SEPARATOR()` = `0xcaa2…e2ca` — совпадает с пересчётом стандартного
  домена (`USD Coin`, `2`, 137, адрес прокси). `nonces()` работает, `authorizationState()` работает,
  `TRANSFER_WITH_AUTHORIZATION_TYPEHASH` и `RECEIVE_WITH_AUTHORIZATION_TYPEHASH` совпадают с keccak типов EIP-3009.
- В байткоде реализации есть и `(v,r,s)`-, и `bytes signature`-варианты `permit` и `transferWithAuthorization`.
- Документ Circle «token design»: разделы «ERC-2612» и «ERC-3009», поддержка ERC-1271 для
  смарт-кошельков (https://github.com/circlefin/stablecoin-evm/blob/master/doc/tokendesign.md, проверено 29.09.2026).
  Адрес токена — https://developers.circle.com/stablecoins/usdc-contract-addresses (проверено 29.09.2026).
- EIP-3009 — это разовый перевод на конкретного получателя, а не разрешение. Для рекуррентных
  списаний он не заменяет `permit`/`approve`; может пригодиться только для первого платежа.

---

## 2. Что это значит для газа клиента

### Можно ли, чтобы клиент не платил газ вообще

| Токен | Путь без газа у клиента | Что для этого нужно в контракте |
|---|---|---|
| USDC Polygon | клиент подписывает off-chain `permit` + подпись самого мандата (EIP-712), наш релейер отправляет одну транзакцию | новая функция в `LoplyMandates` |
| USDT0 Polygon | то же через `permit` (домен с `salt`!), **или** через `executeMetaTransaction(approve)` | то же |
| USDT BNB Chain | через токен — **невозможно**: ни `permit`, ни мета-транзакций | — (см. варианты ниже) |

**Почему текущего контракта не хватает (код не меняю, только описание).** `createMandate` записывает
плательщиком `msg.sender` (`contracts/src/LoplyMandates.sol`, строка ~184: `payer: msg.sender`). Если
транзакцию отправит наш релейер, плательщиком станет релейер. Чтобы клиент не платил газ, нужны:

1. Функция создания мандата по подписи клиента (EIP-712 структура с параметрами мандата + nonce +
   срок) — это уже записано в спеке контракта §10 как открытый вопрос.
2. Внутри неё — вызов `token.permit(...)` в `try/catch`: `permit` может кто угодно отправить первым
   (front-running), и тогда наш вызов не должен откатываться. Рекомендация OpenZeppelin — именно
   `try/catch` вокруг `permit`
   (https://github.com/OpenZeppelin/openzeppelin-contracts/blob/master/contracts/token/ERC20/extensions/IERC20Permit.sol, проверено 29.09.2026).
3. Для USDT0 — поддержка домена с `salt` в нашем чекауте (на стороне фронта; контракту токена
   всё равно, контракту мандатов тоже).
4. Газ этой транзакции платим мы — это новая статья расхода на подключение клиента (см. §6 для порядка цифр).

**Риски пути с `permit`:**
- Клиент подписывает «непрозрачное» typed-data вместо понятной транзакции; кошельки по-разному
  показывают `permit` (не проверено, как именно показывают MetaMask/Trust для USDT0 с `salt`).
- USDT0: подписи смарт-кошельков (Safe и т.п.) не принимаются.
- USDT0: `deadline = 0` — бессрочная подпись; наш чекаут должен всегда ставить срок.
- Общий `nonces` у USDT0: если клиент параллельно подписал мета-транзакцию в другом сервисе,
  наш `permit` станет недействительным — надо перечитывать nonce прямо перед подписью.

### USDT на BNB Chain без `permit`: известные варианты

| Вариант | Как работает | Источник | Порядок стоимости | Риски |
|---|---|---|---|---|
| A. Клиент платит газ сам | как сейчас: `approve` + `createMandate` | `gas-report.md` | ~$0.007–0.01 при текущих ценах, до ~$0.09 в пиковый p90 (§6) | у клиента нет BNB → уходит с чекаута. Основной риск — конверсия |
| B. Мы досылаем немного BNB на адрес клиента | бэкенд переводит BNB, затем клиент сам делает `approve` + `createMandate`; ещё можно объединить в одно подтверждение через `wallet_sendCalls` (ниже) | — (стандартный перевод) | перевод 21 000 газа ≈ $0.0008 + сама сумма ≈ $0.01–0.1 | абьюз: бот получает BNB и уходит (надо выдавать только адресу с балансом USDT ≥ цены и один раз); остаток BNB — наш подарок; надо держать горячий кошелёк с BNB (отдельный ключ, не кипер) |
| C. Paymaster для обычных кошельков (EOA) на BSC — **MegaFuel** (NodeReal, BEP-414) | кошелёк подписывает транзакцию с ценой газа 0, отправляет её в MegaFuel, спонсор доплачивает газ в пакете через MEV-билдеров | https://docs.bnbchain.org/bnb-smart-chain/developers/paymaster/overview/ ; https://docs.nodereal.io/docs/megafuel-sponsor-guidelines ; https://github.com/node-real/megafuel-js-sdk (все — проверено 29.09.2026) | газ по факту; цена услуги NodeReal в документации **не указана** (не проверено) | работает только если **кошелёк клиента** интегрировал paymaster (или даёт подписать сырую транзакцию — в SDK используется `wallet.signTransaction` с `gasPrice = 0`). Из кошельков в документации BNB Chain названы только Bitget Wallet и (в блоге SafePal) SafePal; список остальных — не проверено. Поддерживает MetaMask такое — не проверено. Правила спонсорства: белые списки отправителей, контрактов, методов (`ToAccountWhitelist`, `ContractMethodSigWhitelist` и т.д.) — можно ограничить нашим контрактом и `approve` на USDT |
| D. EIP-7702 + paymaster через кошелёк (`wallet_sendCalls`, ERC-5792) | dApp просит кошелёк выполнить пакет вызовов; кошелёк сам «апгрейдит» EOA через EIP-7702 | https://ethereum.org/roadmap/pectra/7702/ ; https://docs.metamask.io/wallet/how-to/send-transactions/send-batch-transactions/ (проверено 29.09.2026) | для пакета без спонсора — газ клиента; спонсорский paymaster — зависит от провайдера (Pimlico: фактический газ + 10%, https://www.pimlico.io/pricing, проверено 29.09.2026) | ethereum.org: «There is no standardized method for dApps to request EIP-7702 authorization signatures directly» — всё решает кошелёк. MetaMask поддерживает атомарный пакет на BNB Smart Chain и Polygon, но в его документации **нет** спонсирования газа dApp-ом (`paymasterService`) — значит, пакет `approve`+`createMandate` станет одним подтверждением, но газ всё равно платит клиент. Какие кошельки поддерживают `paymasterService` на BSC/Polygon — не проверено |
| E. Смарт-аккаунты Reown (ERC-4337 + Pimlico) | встроенный кошелёк по email/соцсети со смарт-аккаунтом | https://docs.reown.com/appkit/features/smart-accounts.md (проверено 29.09.2026) | — | «Smart Accounts are exclusively available for embedded wallet users (email and social login)». У клиента USDT лежит в его обычном кошельке, не в новом — чтобы перевести, нужен газ. Для нашего сценария не решает проблему |
| F. Permit2 (Uniswap) | если клиент уже когда-то дал `approve` контракту Permit2 (частый случай после DEX), дальше разрешения подписываются off-chain | код по адресу `0x000000000022D473030F116dDEE9F6B43aC78BA3` есть в обеих сетях (`cast code`, 29.09.2026); что это каноничный Permit2 — адрес по памяти, **не сверен** с первоисточником | как у `permit` | работает только у части клиентов; наш контракт должен уметь списывать через Permit2 (спека §10 уже держит это открытым) |

### EIP-7702 в сетях сегодня

- **BNB Chain:** хардфорк Pascal, включает BEP-441 «Implement EIP-7702: Set EOA account code»,
  мейннет 2025-03-20 02:10 UTC (https://docs.bnbchain.org/announce/pascal-bsc/, проверено 29.09.2026).
- **Polygon PoS:** хардфорк Bhilai (PIP-63, статус Final, блок активации в мейннете 73 440 256),
  включает PIP-61 «Pectra EIPs»
  (https://github.com/maticnetwork/Polygon-Improvement-Proposals/blob/main/PIPs/PIP-63.md, проверено 29.09.2026).
  Что PIP-61 включает именно EIP-7702 — со слов блога Polygon
  (https://polygon.technology/blog/first-milestone-to-gigagas-1000-tps-with-bhilai-hardfork, по выдаче поиска, страницу не открывал).
- **Практическое подтверждение:** 29.09.2026 `cast code 0xf39F…2266` (тестовый адрес anvil) в обеих
  сетях вернул `0xef0100…` — это маркер делегирования EIP-7702, значит механизм работает в обеих
  сетях (текущий блок Polygon 94 652 525 > 73 440 256). Это же уже встречалось в `gas-report.md`.

---

## 3. Solana: может ли наш кошелёк платить комиссию и ренту за клиента

Исходник: https://github.com/solana-foundation/subscriptions, коммит `ce1cb98` от 28.09.2026 (клонирован 29.09.2026).

- **Рента — да, через необязательный аккаунт `payer`.** В `init_subscription_authority` и `subscribe`
  (а также `create_fixed_delegation`, `create_recurring_delegation`, `create_plan`) последним аккаунтом
  можно передать спонсора:
  - `program/src/instructions/initialize_subscription_authority.rs`: «The account funding rent. Defaults to `user` if no extra account is provided.»
  - `program/src/instructions/subscribe.rs`: «The account funding rent. Defaults to `subscriber` if no extra account is provided.»
  - `program/src/instructions/helpers/system.rs`, `resolve_optional_payer`: если передан — должен быть
    подписантом и writable, иначе рента берётся с самого клиента.
  - CHANGELOG: «The published IDL now models the optional sponsor `payer` (`initSubscriptionAuthority`,
    `createFixedDelegation`, `createRecurringDelegation`, `subscribe`)… the program has accepted these
    accounts since v0.3.0».
  - TS-клиент `@solana/subscriptions` (npm 0.5.0, 10.08.2026): `clients/typescript/src/plugin.ts` —
    пример `.use(payer(sponsorSigner)) // pays gas + rent`.
- **Клиент всё равно подписывает.** `initialize_subscription_authority.rs`: «A sponsor cannot approve on
  the user's ATA — sponsor only funds rent. The user must still sign this instruction so the Approve CPI
  succeeds.» В `subscribe` клиент — подписант и writable.
- **Комиссия транзакции — да, отдельный fee payer.** Документация Solana: «The first signature in the
  array belongs to the fee payer», fee payer «Must be the first account in the message (index 0) and a
  signer», «Must be a System Program-owned account or a nonce account»
  (https://solana.com/docs/core/transactions/transaction-structure, проверено 29.09.2026).
  Базовая комиссия 5 000 лампортов за подпись (https://solana.com/docs/core/fees, проверено 29.09.2026) —
  с двумя подписями (наша + клиента) 10 000 лампортов.
- **Кому возвращается рента.** README: «closing a delegation, plan, or subscription authority returns
  its rent to the original payer». Но: «Revoking the ATA delegate also leaves the subscription
  non-terminal, so a sponsor cannot reclaim its rent while the authority stays open; on a perpetual
  (`end_ts == 0`) plan the rent is locked until the subscriber cancels or closes the authority. Prefer a
  finite `end_ts` when sponsoring.» Т.е. при бессрочном плане наша рента может зависнуть навсегда.
- **Размер ренты (README, таблица Rent Costs):** SubscriptionAuthority 0.00162864 SOL (один раз на
  пару клиент+токен), SubscriptionDelegation 0.00196968 SOL (на подписку), Plan 0.00430824 SOL (на тариф
  мерчанта). Новый клиент: 0.00359832 SOL ≈ **$0.43** при SOL = $120.03 (Binance, 29.09.2026 12:09 UTC).
  Возвратная, но замороженная. Это в ~10 раз больше, чем газ подписания на BNB/Polygon.
- **`init_subscription_authority` и `subscribe` можно в одной транзакции** (README, «The sentinel
  `init_id` is slot-scoped… so `init_subscription_authority` can be bundled in the same tx»).
- **Нужен ли клиенту SOL вообще.** По коду — нет: рента и комиссия могут идти со спонсора, а токен-счёт
  USDT/USDC у клиента уже есть (раз у него есть токены). **Не проверено на devnet**: пройдёт ли
  транзакция, если у кошелька клиента ровно 0 SOL (он writable-подписант). Проверить на этапе чекаута.
- **Phantom и спонсор комиссии.** Browser SDK: `signAndSendTransaction` принимает колбэк
  `presignTransaction` «for Solana transactions that need double signing» — сценарий «dapp-as-fee-payer»;
  «Phantom embedded wallets do not accept pre-signed transactions»
  (https://docs.phantom.com/sdks/browser-sdk/sign-and-send-transaction, проверено 29.09.2026).
  Диплинк `signTransaction` возвращает подписанную транзакцию, не отправляя её («an application can
  submit this transaction itself») — значит, нашу подпись fee payer можно добавить после
  (https://docs.phantom.com/phantom-deeplinks/provider-methods/signtransaction, проверено 29.09.2026).
  Solflare — то же семейство методов (`signTransaction` в списке диплинков,
  https://docs.solflare.com/solflare/technical/deeplinks, проверено 29.09.2026); поведение с чужим fee payer — не проверено.

---

## 4. Библиотеки подключения кошельков

### Reown AppKit (бывший WalletConnect Web3Modal)

- Пакеты (npm registry, 29.09.2026): `@reown/appkit` 1.8.24 (16.09.2026), `@reown/appkit-adapter-wagmi`
  1.8.24, `@reown/appkit-adapter-ethers` 1.8.24, `@reown/appkit-adapter-solana` 1.8.24,
  `@walletconnect/ethereum-provider` 2.25.0 (14.09.2026). Старый `@web3modal/wagmi` (5.1.11) помечен
  deprecated: «Web3Modal is now Reown AppKit».
- Сети: EVM, Solana, Bitcoin, TON; «multichain in one modal» (https://docs.reown.com/appkit/overview, проверено 29.09.2026).
  EVM + Solana в одном окне — да.
- Бесплатный тариф Starter: 1 проект, 1 участник, «500 MAUs Monthly Active Users for embedded wallets
  or SIWX», 2.5 млн RPC-вызовов; Pro $89/мес (или $890/год), 7 500 MAU, $0.05 за сверх MAU
  (https://reown.com/pricing, проверено 29.09.2026). Лимит MAU считается по встроенным кошелькам и
  входу через подпись (SIWX); ограничивает ли он обычные подключения внешних кошельков — по
  формулировке нет, но **явно не проверено**.
- Telegram Mini Apps: страница Reown «How to build a Telegram Mini App» (23.06.2026): фреймворки React,
  Next.js, Vue, JS; Solana-совместимо «when you use a telegram mini app compatible SDK»
  (https://reown.com/learn/how-to-build-a-telegram-mini-app, проверено 29.09.2026; ссылка
  docs.reown.com/appkit/features/telegram-mini-apps перенаправляет туда).
  В коде AppKit (репозиторий `reown-com/appkit`, коммит `8b70242`, `packages/controllers/src/utils/CoreHelperUtil.ts`)
  есть специальная обработка Telegram: определение по `window.Telegram` / `TelegramWebviewProxy`,
  «Only '_blank' deeplinks work in Telegram context», двойное кодирование WalletConnect-URI на Android.
  То есть из мини-приложения кошелёк открывается внешним диплинком, клиент подтверждает в приложении
  кошелька и возвращается в Telegram вручную.
- В выдаче поиска была страница «Subscriptions and Recurring Payments — Reown Docs»
  (docs.reown.com/appkit/payments/subscriptions), но 29.09.2026 она отдаёт 404 — что это было,
  **не проверено**. Стоит проверить позже как возможного конкурента или инструмент.

### Telegram Mini App — механика выхода наружу

- `Telegram.WebApp.openLink(url)` — «opens a link in an external browser. The Mini App will not be
  closed», вызывается только по действию пользователя (https://core.telegram.org/bots/webapps, проверено 29.09.2026).

### Phantom и Solflare из Telegram Mini App

- Phantom: официальный ответ мейнтейнера (12.08.2024): «In order to connect to Phantom from telegram you
  will need to implement deeplinks». Проблема: диплинк Phantom возвращает несколько параметров в
  `redirect_link`, а мини-приложение принимает один `startapp`; рабочий обход из обсуждения — внешняя
  страница вне Telegram, где идёт подключение, затем возврат в бота
  (https://github.com/orgs/phantom/discussions/266, проверено 29.09.2026).
  Диплинк connect: `https://phantom.app/ul/v1/connect` с `app_url`, `dapp_encryption_public_key`,
  `redirect_link` (https://docs.phantom.com/phantom-deeplinks/provider-methods/connect).
  Диплинк browse: `https://phantom.app/ul/browse/<url>?ref=<ref>` — открыть нашу страницу чекаута прямо
  во встроенном браузере Phantom (https://docs.phantom.com/phantom-deeplinks/other-methods/browse). Оба — проверено 29.09.2026.
- Solflare: диплинки `https://solflare.com/ul/<version>/<method>`, connect —
  `https://solflare.com/ul/v1/connect` с теми же тремя параметрами; `browse` открывает страницу во
  встроенном браузере Solflare, «can be used before a Connect event takes place»
  (https://docs.solflare.com/solflare/technical/deeplinks/other-methods.md, проверено 29.09.2026).
  Официальной инструкции Solflare именно для Telegram Mini App не нашёл — **не проверено**.
- npm: `@phantom/browser-sdk` 2.0.3 (18.09.2026); `@solflare-wallet/sdk` 1.4.2 (25.01.2024 — давно не обновлялся).

---

## 5. Клиенты с биржевых аккаунтов

- **Вывод с биржи — обычный перевод, подписать `approve` нечем.** Binance: при выводе «the sending
  address won't be the same as the deposit address you used before, but rather one of our hot wallets»
  (https://www.binance.com/en/blog/security/incorrect-deposits-of-crypto-assets-how-to-retrieve-your-funds-2581603470758819561, проверено 29.09.2026).
  Токены клиента лежат на адресе биржи, ключей у клиента нет → мандат (`approve`, `permit`, делегат
  Solana) с биржевого аккаунта оформить невозможно. Для Bybit/OKX — та же модель кастодиальной биржи;
  отдельной цитаты с их сайтов не брал — **не проверено**.
- **Binance Wallet (бывш. Web3 Wallet) — самостоятельное хранение внутри приложения Binance.**
  MPC-ключ («each party only has access to its own key fragment»), поддерживает WalletConnect, сети
  EVM, Solana, TON, Tron и др. (https://developers.binance.com/docs/binance-w3w/introduction, проверено 29.09.2026).
  EVM-провайдер: примеры с BSC (56), подключение через injected `window.binancew3w.ethereum`,
  WalletConnect (RainbowKit, Web3-Onboard), диплинки (https://developers.binance.com/docs/binance-w3w/evm-compatible-provider, проверено 29.09.2026).
  Polygon в явном списке не нашёл — **не проверено**. Коннектор `@binance/w3w-wagmi-connector-v2` 1.2.11 (05.01.2026).
  Клиенту надо сначала перевести USDT с биржевого счёта в Binance Wallet — это отдельный шаг.
- **Binance Pay Direct Debit** — у Binance есть свой рекуррентный механизм для биржевых аккаунтов:
  «With customers' one-time authorization, you can automatically debit funds from their accounts»;
  только для enterprise-мерчантов, по белому списку; уведомление клиента за 2–5 дней до списания
  (https://merchant.binance.com/en/docs/functionalities/direct-debit, проверено 29.09.2026).
  Это не блокчейн-мандат, а договор с Binance как платёжной системой (KYB, юрисдикция — отдельный вопрос).
- **OKX Wallet:** по документации OKX — «UI SDK» и «ProviderAPI», App Wallet и расширение
  (https://web3.okx.com/onchainos/dev-docs/wallet/dapp-connect/okx-wallet-integration-introduction, проверено 29.09.2026);
  npm `@okxconnect/universal-provider` / `@okxconnect/ui` 1.9.1 (24.10.2025). Поддержка в Telegram Mini
  App (в т.ч. «OKX Mini Wallet») и список сетей (BNB Chain, Polygon, Solana) — только по выдаче поиска,
  страница помощи OKX открылась с 404 — **не проверено по первоисточнику**. WalletConnect — **не проверено**.
- **Кошелёк в Telegram (@wallet, переименован в Walt).** Help-центр wallet.tg перенаправляет на
  help.walt.io. Вывод из кастодиального Walt — перевод на внешний адрес («Withdraw → External wallet or
  exchange… the funds will be sent to the specified address»,
  https://help.walt.io/article/13-withdrawals, обновлено 28.09.2026, проверено 29.09.2026).
  Подключение к приложениям — только некастодиальный «DeFi Account» через **TON Connect** («TON Connect is
  a service that allows you to connect TON blockchain wallets to third-party bots, apps or websites»,
  https://help.walt.io/article/281-ton-connect-and-how-to-connect-apps, проверено 29.09.2026).
  Упоминаний WalletConnect или подписи EVM-транзакций не нашёл → **подписать EVM `approve` из @wallet/Walt
  нельзя** (по отсутствию функции в документации). Новый некастодиальный Gram Wallet в Telegram —
  только по вторичным источникам (новости августа–сентября 2026), по первоисточнику **не проверено**; судя по названию — сеть TON.

---

## 6. Стоимость подписания для клиента сегодня

Газ операций — `docs/research/gas-report.md` (замер 24.09.2026, версия после ADR 0003):
BNB: `approve` 46 506 + `createMandate` 123 992 = **170 498 газа**;
Polygon: `approve` 51 998 + `createMandate` 123 920 = **175 918 газа**.

Цена газа 29.09.2026 ~12:09 UTC (`cast gas-price` и `eth_feeHistory` за последние 256 блоков):

| Сеть | `cast gas-price` | Медиана (base + чаевые p50) | p90 | Цена токена (Binance API `ticker/price`, 29.09.2026 12:09 UTC) |
|---|---|---|---|---|
| BNB Chain | 0.05 gwei | 0.073 gwei (baseFee 0) | 0.69 gwei | BNB $765.88 |
| Polygon | 273.9 gwei (baseFee 249.2) | 326 gwei | 547 gwei | POL $0.12065 |

CoinGecko отдал 403 на запрос из этой среды — цены только с Binance (https://api.binance.com/api/v3/ticker/price, 29.09.2026 12:09 UTC).

| Сеть | По `cast gas-price` | По медиане | По p90 |
|---|---|---|---|
| BNB: `approve` + `createMandate` | 8.5·10⁻⁶ BNB ≈ **$0.0065** | ≈ $0.0096 | ≈ **$0.090** |
| Polygon: `approve` + `createMandate` | 0.0482 POL ≈ **$0.0058** | ≈ $0.0069 | ≈ $0.0116 |
| Solana (для сравнения): рента новой подписки, если платим мы | — | 0.0036 SOL ≈ **$0.43** (возвратно) | — |

Вывод по цифрам: на EVM подписание стоит **меньше цента** (в пиках на BSC — до ~9 центов).
Проблема не в цене, а в том, что у клиента может не быть BNB/POL вовсе. Сколько газа
выставит сам кошелёк (MetaMask/Trust часто ставят выше рынка) — не проверено.

---

## Развилки для владельца

Решения не принимаю. Ниже — варианты с последствиями.

**Развилка 1. Кто платит газ за подписание на EVM.**
- (а) Клиент сам, как сейчас. Бесплатно для нас. Риск — клиент без BNB/POL бросит оплату.
- (б) Polygon: делаем «подписание без газа» через `permit` (USDC, USDT0) — нужна новая функция в
  контракте (мандат по подписи + `permit` в `try/catch`), тесты, ревью. Газ ~полцента на клиента платим мы.
- (в) BNB Chain: досылаем клиенту немного BNB (~$0.01–0.1 на клиента + защита от абьюза).
- (г) BNB Chain: MegaFuel — дёшево, но работает только в кошельках, которые его встроили; для MetaMask не подтверждено.
- (д) Разные подходы в разных сетях (например, Polygon — без газа, BNB — клиент платит или мы досылаем).

**Развилка 2. Какой токен/сеть предлагать клиенту без газа первым.**
Если газ за клиента — приоритет, Polygon USDC/USDT0 выигрывают у BNB USDT (там `permit` нет вообще).
Это может повлиять на то, какую сеть чекаут показывает первой.

**Развилка 3. Solana: платим ли мы ренту ~$0.43 за нового клиента.**
- (а) Платим мы — клиенту SOL не нужен совсем (проверить на devnet). Деньги возвратные, но при
  бессрочном плане могут зависнуть навсегда; README советует конечный `end_ts`.
- (б) Рента клиента, комиссию платим мы — клиенту нужен SOL ≈ $0.43.
- (в) Платим мы только при подписке от $X — порог тарифа.
Влияет на экономику ADR 0004: при подписке $2 это ~6 месяцев прибыли с клиента, пусть и возвратно.

**Развилка 4. Библиотека подключения.**
- (а) Reown AppKit — один модал для EVM + Solana, бесплатно (лимит 500 MAU касается встроенных
  кошельков / SIWX), есть обработка Telegram.
- (б) Своя сборка: wagmi + адаптеры Solana + диплинки Phantom/Solflare — меньше зависимостей, больше работы.
Каждая зависимость — чужой код рядом с деньгами (CLAUDE.md §8).

**Развилка 5. Чекаут внутри Telegram Mini App или на внешней странице.**
- (а) Внутри мини-приложения + диплинки в кошелёк (Reown так делает; у Phantom есть известная проблема с возвратом).
- (б) Кнопка `openLink` → наша страница во внешнем браузере или сразу во встроенном браузере кошелька
  (диплинки `browse` у Phantom/Solflare) — стабильнее, но клиент уходит из Telegram.

**Развилка 6. Клиенты с бирж.**
- (а) Не поддерживать: честно писать «нужен собственный кошелёк» и давать инструкцию «перевести в
  Binance Wallet / Trust / Phantom».
- (б) Разовая оплата переводом без автосписания как запасной вариант (не рекуррент; отдельная спека).
- (в) Изучить Binance Pay Direct Debit как отдельный канал — это другой продукт (договор с Binance,
  KYB, вопросы юрисдикции), не блокчейн-мандат.

## Что осталось непроверенным

- Лимит Reown 500 MAU для обычных подключений кошельков; страница Reown «Subscriptions» (404).
- Список кошельков с MegaFuel; поддержка `eth_signTransaction` / `paymasterService` в MetaMask и Trust на BSC.
- Как MetaMask/Trust показывают `permit` USDT0 с доменом `salt`.
- Транзакция Subscriptions с кошельком клиента на 0 SOL (devnet).
- OKX Wallet: WalletConnect, сети, Telegram Mini App — только вторичные источники.
- Bybit/OKX: формулировки о выводах с горячих кошельков.
- Каноничность адреса Permit2.
- Gram Wallet в Telegram — первоисточник.
