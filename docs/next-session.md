# Передача в следующую сессию (28.09.2026)

## Где мы

Ветка `stage-2a-backend-testnet` на GitHub (`almazsami/loply`), всё закоммичено и запушено.
PR в `main` владелец открывает сам по запросу. Этап 2a (`AGENTS.md` §4) готов для BSC testnet;
Polygon Amoy ждёт тестовых POL.

## Что сделано

- **Бэкенд** (`backend/`): ядро шаблона `di-sukharev/vibe` (Apache-2.0, `backend/NOTICE`) —
  Hono, Prisma, Postgres в Docker. Регистрация, почта, файлы, очереди не взяты.
  `bun run dev` из корня поднимает базу, применяет миграции, стартует API на 127.0.0.1:3000.
- **Конфиг сетей** `backend/src/chains/networks.ts`: BNB, Polygon (ADR 0004) и тестнеты;
  chain id сверены с нодами 28.09.2026. Тестнет и мейннет не смешиваются в одном процессе.
- **EVM-адаптер на чтение** `backend/src/chains/evm/evm-adapter.ts` по `chain-adapter-spec.md`:
  отвечает только по нашему контракту, отказывает ноде чужой сети, сбой ноды → `ChainUnavailable`.
- **Эндпоинт** `GET /internal/chain/mandates/{ref}?amount=<минимальные единицы>` — только пока
  сервер слушает 127.0.0.1. Станет блоком `onchain` в `GET /v1/mandates/{id}` на этапе 5.
- **Деплой BSC testnet** (`contracts/deployments/bsc-testnet.json`): `LoplyMandates`
  `0x671c297D970e37d12214bF7723b7892c544732d0`, TestUSD `0xFdB1590f1E35D1243f1d62E63b6997bfcB471021`,
  мандат `bsc-testnet:0x671c297D970e37d12214bF7723b7892c544732d0:1` (4 tUSD, потолок 8, 25 дней).
- **Скрипты** `contracts/script/testnet.sh <сеть> deploy|mandate`: пробный прогон перед отправкой,
  отказ от мейннета в обёртке и в Solidity (`TestnetGuard`).

## Ключи и кошельки

- Тестовые ключи: `~/.loply/testnet.env` (вне репозитория, chmod 600). Deployer/admin
  `0xd2abC18146aB10092359DFE473eA22a70ff6410c`. На нём же немного реальных POL в мейннете
  Polygon — решение владельца; скрипты мейннет не трогают.
- MetaMask владельца `0x844e720B0D472bf2e2B59D92Ad29aB1616AE1515` — «копилка» для кранов.
- Переводы реальных денег Claude не выполняет: готовит команду, владелец запускает сам.

## Что делать дальше

1. **Amoy:** когда на MetaMask будет 0,001 ETH в мейннете Ethereum — кран Alchemy/QuickNode
   на MetaMask, переслать POL на deployer, `script/testnet.sh polygon-amoy deploy` и `mandate`,
   адреса вписать в `networks.ts`.
2. **Ревью и PR** ветки `stage-2a-backend-testnet` в `main`.
3. **Этап 3 — сервис подтверждений** (`confirmation-service-spec.md`): чтение событий, метка
   `finalized`, реорги, идемпотентность по `eventId`. `scanFromBlock` в файле деплоя — откуда читать.

## Открытые вопросы к владельцу

Без изменений: юрисдикция, AML-политика у юриста, бюджеты (нода Solana, MistTrack, аудит).
