# Proactive Audit — `10K-Digital/codexbot` (2026-12-17b)

- **Branch base**: `origin/main` (`f870fd9`)
- **Escopo**: robustez, tratamento de erros, validação de entrada, segurança (injeção de comando, segredos em logs/erros), cobertura de testes e dependências.
- **Restrições respeitadas**: nenhum arquivo de PRs abertos (#1 `t3/codexbot-audit-1612`, #2 `t3/codexbot-recs-1612`) foi modificado; nenhuma alteração em billing/pagamentos, auth/authz, envio de mensagens, banco/RLS/migrations, retenção de dados, segredos ou updater.

## Resumo de Severidades

| Severidade | Total | Corrigidos neste PR | Pendentes / Decisão |
| --- | ---: | ---: | ---: |
| CRITICAL | 0 | 0 | 0 |
| HIGH | 0 | 0 | 0 |
| MEDIUM | 6 | 5 | 1 |
| LOW | 4 | 0 | 4 |

## Achados Detalhados

### MEDIUM

1. **`attachments.mjs` — Lookup na cadeia de protótipos em `get(id, owner)` (Corrigido)**
   - **Problema**: `records[id]` sem `Object.hasOwn(records, id)` permitia que IDs como `toString`, `constructor` ou `__proto__` resolvessem propriedades de `Object.prototype` quando `get` era chamado sem `owner` (como em `serve`), contornando `if (!f)`.
   - **Correção**: validado `typeof id === 'string' && Object.hasOwn(records, id)` com teste unitário em `tests/attachments.test.mjs`.

2. **`attachments.mjs` — `safeName()` aceitava segmentos `.` e `..` (Corrigido)**
   - **Problema**: `safeName('.')` e `safeName('..')` retornavam `.` e `..` literalmente em vez do fallback `'arquivo'`.
   - **Correção**: normalizados `.` e `..` para `'arquivo'` com testes em `tests/attachments.test.mjs`.

3. **`voice.mjs` — `JSON.parse(text)` sem `try/catch` e sem checagem de `null` (Corrigido)**
   - **Problema**: se o decoder Python retornasse stdout malformado (ou `null`) com código de saída 0, `JSON.parse` lançava `SyntaxError` bruto contendo trecho do stdout (risco de vazamento de diagnóstico interno) ou `TypeError` ao acessar `result.text`.
   - **Correção**: envolvido `JSON.parse` em `try/catch` retornando erro genérico de transcrição e validado `result && typeof result === 'object'`, coberto por `tests/voice.test.mjs`.

4. **`imported-skills.mjs` — Corrupção por padrões `$` em `String.prototype.replace` (Corrigido)**
   - **Problema**: `instructions.replace(marker, source.trim())` interpretava sequências especiais de substituição (`$&`, `$$`, `` $` ``, `$'`) presentes em `source.md`, corrompendo silenciosamente instruções de skills importadas.
   - **Correção**: substituído por função callback `() => source.trim()`, com teste de regressão em `tests/imported-skills.test.mjs`.

5. **`smart-cards.mjs` — `TypeError` em itens nulos aninhados e falha ao omitir `choice` opcional (Corrigido)**
   - **Problema**: `validateCard` acessava propriedades de elementos em `options`, `points`, `nodes`, `edges` e `actions` sem verificar se eram objetos não-nulos, lançando `TypeError` não tratado; `validateCardResponse` também lançava `TypeError` quando `input` era `null` e rejeitava campos `choice` opcionais omitidos (`undefined`).
   - **Correção**: adicionada validação explícita de objetos não-nulos e normalização de `choice` opcional omitido (`''` para single, `[]` para multiple), com testes em `tests/smart-cards.test.mjs`.

6. **`install-service.mjs` — Permissões padrão em `buzz-harnesses` e criação de `buzz-token` sem `flag: 'wx'` (Pendente — área de instalador/segredos)**
   - **Problema**: `.runtime/buzz-harnesses` é criado sem `mode: 0o700` e seus arquivos JSON sem `mode: 0o600`; `.runtime/buzz-token` usa `fs.existsSync` + `writeFileSync` sem `flag: 'wx'`.
   - **Recomendação**: endurecer permissões e criação exclusiva em PR dedicado ao instalador.

### LOW

1. **`a2a-clients.mjs` — Escrita temporária fixa (`file + '.tmp'`) e validação de argumentos CLI (Pendente — área de credenciais)**
   - **Problema**: `save()` usa `.tmp` fixo (risco de colisão em execuções concorrentes) e `create` não valida ausência do valor após `--agents` ou `--output` antes de chamar `.split` / `path.resolve`.

2. **`routing.mjs` — `createFailureMemory` sem limite de crescimento e sem fallback para JSON corrompido (Pendente — retenção de dados)**
   - **Problema**: `.runtime/task-failures.json` cresce indefinidamente e `JSON.parse` na inicialização falha sem recuperação se o arquivo estiver corrompido.

3. **`management.mjs` — Arquivos de exclusão em `.runtime/deleted-*` sem política de retenção (Pendente — retenção de dados)**
   - **Problema**: arquivos de backup de agentes/skills excluídos acumulam sem limite; decisão de retenção depende do proprietário.

4. **`attachments.mjs` — Cota de 2 GB verificada antes do stream e possível arquivo órfão se `persist()` falhar (Pendente)**
   - **Problema**: uploads concorrentes podem ultrapassar ligeiramente a cota de 2 GB, e uma falha síncrona em `persist()` após `handle.close()` deixa o arquivo no disco sem registro.

## Dependências e Verificações Locais

- **`npm audit`**: 0 vulnerabilidades em 18 dependências de produção (`web-push@3.6.7`).
- **`node scripts/check-source.mjs`**: passou sem alertas.
- **Typecheck / Lint**: repositório ESM puro (`"type": "module"`) sem script de typecheck/lint configurado no `package.json`.
- **Testes (`npm test`)**: 166 testes executados, 166 aprovados, 0 falhas (inclui 6 novos testes: 3 em `tests/attachments.test.mjs` + 1 em `tests/imported-skills.test.mjs` + 1 em `tests/voice.test.mjs` + 1 em `tests/smart-cards.test.mjs`).
