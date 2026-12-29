# Simulador Offline de Agenda de Rotinas

O simulador (`routine-simulator.mjs` + `scripts/simulate-routines.mjs`) valida definições exportadas de rotinas do CodexBot, projeta as próximas execuções em uma janela de tempo e detecta riscos operacionais **sem executar nenhuma rotina e sem ler dados reais do usuário**.

## Recursos

- **Validação**: verifica IDs duplicados, fusos IANA (`dist/timezone.mjs`), expressões cron (`lib.mjs`), agendas amigáveis (`weekly`/`interval`/`monthly` via `dist/schedule.mjs`), datas `once` e datas impossíveis de calendário (ex.: 31 de fevereiro).
- **Prévia com fusos e horário de verão (DST)**: usa a mesma semântica de `routines.mjs` (`scheduleSlot` + deduplicação por `scheduleSlots`), pulando horários inexistentes no avanço de DST e deduplicando horários repetidos no recuo de DST.
- **Análise operacional**: detecta colisões no mesmo minuto (gerais e por agente), picos de concorrência acima do limite, rotinas que nunca disparam e frequência excessiva.
- **Recuperação após indisponibilidade**: simula a política real de `routines.mjs`:
  - rotinas recorrentes perdidas durante a queda **não** têm backfill;
  - rotinas `once` vencidas disparam uma única vez (*catch-up*) na recuperação;
  - rotinas com job ativo em voo são adiadas sem consumir `dispatchedAt`.
- **Formatos de saída**: `text`, `json` e `ics` (iCalendar RFC 5545).

## Uso via CLI

```bash
# Prévia em texto para os próximos 7 dias
node scripts/simulate-routines.mjs --input routines-export.json --days 7

# Saída JSON com simulação de indisponibilidade
node scripts/simulate-routines.mjs \
  --input routines-export.json \
  --from 2026-06-01T00:00:00Z \
  --to 2026-06-08T00:00:00Z \
  --outage-start 2026-06-01T08:00:00Z \
  --outage-end 2026-06-01T14:00:00Z \
  --format json

# Exportar prévia como calendário (.ics)
node scripts/simulate-routines.mjs --input routines-export.json --days 14 --format ics > routines.ics

# Modo estrito (retorna código 2 se houver erros de validação, datas impossíveis ou colisões no mesmo agente)
node scripts/simulate-routines.mjs --input routines-export.json --strict
```
