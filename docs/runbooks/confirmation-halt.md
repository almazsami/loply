# Runbook: сервис подтверждений остановил сеть

Когда это случается: в журнале процесса строка `"level":"alert","event":"halted"`, в базе строка
в таблице `chain_halt`. Пока она есть, сервис по этой сети **ничего не читает и ничего не
зачисляет**. Остальные сети работают.

Остановка — не поломка, а защита: сервис увидел то, что может означать деньги, которых нет.
Снимать её, не разобравшись, нельзя.

## 1. Посмотреть причину

Открыть терминал (Launchpad → «Терминал»), вставить и нажать Enter:

```bash
docker exec loply-postgres-1 psql -U loply -d loply -c "select network, reason, details, created_at from chain_halt"
```

И журнал инцидентов по этой сети (подставить имя сети вместо `bsc-testnet`):

```bash
docker exec loply-postgres-1 psql -U loply -d loply -c "select kind, details, created_at from chain_incident where network = 'bsc-testnet' order by id desc limit 20"
```

## 2. Что означает причина

| `reason` | Что случилось | Что делать |
|---|---|---|
| `final_reorg` | Сеть откатила блок, который уже считался окончательным. На BNB и Polygon такого быть не должно | Остановить выплаты в этой сети. Сверить все `final`-события после блока из `details` с обозревателем сети (bscscan / polygonscan): существует ли транзакция и в каком блоке. Разбор — с разработчиком. |
| `finality_regressed` | **Все** ноды сообщили окончательный блок ниже, чем мы уже прошли | Проверить номер окончательного блока на обозревателе. Если ноды просто сбились и уже вернулись — снять остановку (п. 3). Если сеть действительно откатилась — как `final_reorg`. |
| `unknown_treasury` | Списание ушло на адрес трежери, которого нет в нашем конфиге, или контракт переключил трежери | Возможна кража ключа администратора. Немедленно: guardian ставит контракт на паузу. Сверить адрес трежери в контракте с `contracts/deployments/*.json`. Не снимать остановку, пока не выяснено, куда ушли деньги. |
| `unexplained_outflow` | С трежери ушли токены, а записанного батча на выплатной адрес с той же суммой нет (леджер, этап 4). `details.reason`: `no_matching_sweep` — ушло на наш выплатной адрес, но не по плану; `not_our_payout_address` — ушло на чужой адрес | `not_our_payout_address` — считать кражей ключа трежери: перевести остаток на новый трежери (смена — 48 часов, guardian следит), выплаты не делать. `no_matching_sweep` — выяснить, кто и зачем подписал перевод. Проводка уже записана на счёт `chain:<сеть>:<токен>:unexplained_outflow` (кроме случая «ушло больше, чем числится в леджере» — тогда проводки нет, и перед снятием остановки разработчик вносит компенсирующую проводку). Снять остановку (п. 3) только после разбора. |

Инцидент `treasury_proposed` (без остановки) — кто-то предложил сменить трежери. У контракта 48 часов
до исполнения. Если это не мы — guardian вызывает `cancelTreasuryProposal()`.

Инциденты леджера (`ledger_incident`, без остановки сети): `charge_unmatched` и `treasury_inflow` —
деньги на трежери, но чьи — не ясно, они лежат на счёте `suspense:<сеть>:<токен>:unattributed` до
ручного разбора (админка — этап 7a); `reconciliation` — сверка не сошлась, выплаты не делать до
разбора. Посмотреть:

```bash
docker exec loply-postgres-1 psql -U loply -d loply -c "select network, kind, details, created_at from ledger_incident order by id desc limit 20"
```

## 3. Снять остановку (только после разбора)

```bash
docker exec loply-postgres-1 psql -U loply -d loply -c "delete from chain_halt where network = 'bsc-testnet'"
```

Сервис продолжит со своего курсора при следующем проходе (в режиме цикла — через 5 секунд).
Запись в `chain_incident` остаётся навсегда: это журнал.

## 4. Проверить, что всё сходится

Сверка леджера с балансами адресов в блокчейне (spec ledger-and-aml §8):

```bash
bun run ledger reconcile
```

`"ok": true` — сходится. `mismatch` — расхождение, записан инцидент `reconciliation`. `not_settled` или
`chain_unavailable` — не расхождение, повторить через минуту.

Ручная проверка по событиям:

Сумма окончательных списаний за период должна совпадать с приростом баланса трежери в сети
(за вычетом выводов). Для тестнета:

```bash
docker exec loply-postgres-1 psql -U loply -d loply -c "select kind, status, count(*), sum(amount) from chain_event where network = 'bsc-testnet' group by 1, 2"
```
