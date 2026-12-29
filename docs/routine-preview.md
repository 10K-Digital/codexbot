# Prévia Integrada de Agendamentos e Conflitos de Rotinas

Módulo somente leitura construído sobre [`routine-simulator.mjs`](../routine-simulator.mjs) (Draft PR #17) para pré-visualizar agendamentos, mudanças de horário, sobreposições entre rotinas, recuperação pós-indisponibilidade e explicações de erros de configuração.

## Garantias de segurança (somente leitura)

- Não inicia rotinas.
- Não salva nem altera `state.routines`, `scheduleSlots` ou arquivos em disco.
- Não envia mensagens nem consome APIs pagas.

## Componentes

- **`routine-preview-service.mjs`**:
  - `createRoutinePreviewService({ getState, defaultTimezone = 'America/Sao_Paulo' })`
    - `previewSchedule(options)` — próximas execuções formatadas em `America/Sao_Paulo`, detecção de colisões exatas, janelas de rajada (bursts), pico de concorrência e diagnóstico de validação.
    - `previewChange(candidateRoutine, options)` — compara estado atual vs. rascunho em memória (`added`, `removed`, `shifted`, `newConflicts`, `resolvedConflicts`).
    - `previewOutage(options)` — simula indisponibilidade (`durationHours` ou `outageStart`/`outageEnd`) exibindo recorrentes perdidas, agendamentos únicos recuperados e rotinas adiadas por agente ocupado.
    - `explainIssue(issue)` / `explainValidation(validation)` — traduz códigos de erro/aviso em título, explicação e sugestão prática.
  - `createRoutinePreviewHandler(service, { maxBodyBytes })` — handler HTTP somente leitura (`POST /api/routines/preview`, `/change`, `/outage`), pronto para ser acoplado ao `server.mjs` sem conflito com PRs abertos.
- **`dist/routine-preview.mjs`** + **`dist/app.js`**:
  - Botão **"Prévia e conflitos"** na aba de rotinas (`createRoutinePreviewPanel`).
  - Prévia ao vivo acoplada ao editor de rotina (`attachRoutineEditorPreview`), atualizada conforme o usuário ajusta frequência, dias, horários ou data.

## Testes

```bash
node --test tests/routine-preview.test.mjs
```
