# Proactive Audit — `10K-Digital/codexbot` (2026-12-17b)

> Atualizado na **segunda passagem** (seção "Segunda passagem" ao final). O resumo de severidades abaixo refere-se à primeira passagem (PR #3); o consolidado atual está na seção final.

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


---

## Segunda passagem — caça a bugs, robustez e desempenho

- **Branch base**: `main` (`e3350f4`, já com o PR #3).
- **Método**: leitura de todos os módulos de runtime (`server.mjs`, `a2a.mjs`, `routines.mjs`, `routing.mjs`, `voice.mjs`, `public-access.mjs`, `virtual-browser.mjs`, `feedback.mjs`, `management.mjs`, `push.mjs`, instaladores), reprodução de cada suspeita com um teste que falha antes da correção (TDD) e medição quando o achado era de desempenho.
- **Fora de escopo (não alterado)**: modelo de autenticação/autorização (o único ajuste em `clientPrincipal` apenas nega acesso quando o repositório de clientes está ilegível), pagamentos, migrações, política de retenção de dados do usuário (o teto de 1000 entradas da memória de falhas é um limite operacional, não retenção de conversas), instalador/serviço launchd, gestão de segredos.
- **Revisão cruzada**: Gemini 4 Neon (somente leitura) revisou o commit; rodada 1: CRITICAL=0 HIGH=0 MEDIUM=2 LOW=6, todos tratados abaixo (ver "Achados da revisão cruzada").
- **Suíte inicial**: 166/166 (após `npm ci`; sem `node_modules` o worktree falha em `features`, `queue-integration` e `threads-integration` por `web-push` ausente — não é defeito do código).

### HIGH (corrigido)

1. **`server.mjs` — `GET //` derrubava o processo sem autenticação**
   - **Problema**: `new URL(req.url,'http://localhost')` era executado fora do `try` do handler assíncrono, antes da checagem de `Host`/`Origin`. Um alvo de requisição como `//` não é parseável como URL e gerava `ERR_INVALID_URL` como *unhandled rejection*, encerrando o Node. Uma página web qualquer aberta no navegador do proprietário consegue emitir `fetch('http://127.0.0.1:4320//')` (a requisição sai mesmo com CORS bloqueando a resposta), então o ataque não exige acesso local. Como o `launchd` reinicia o serviço e a inicialização marca tarefas em execução como `interrupted`, o trabalho em andamento era perdido.
   - **Correção**: o parse do caminho agora responde `400`. Teste `tests/server-hardening.test.mjs` (servidor real com executor falso; falhava com processo encerrado).

### MEDIUM (corrigidos)

1. **`a2a.mjs` — anexos base64 acima de poucos MB eram rejeitados** com `Maximum call stack size exceeded`: a regex `^([A-Za-z0-9+/]{4})*(...)?$` estoura a pilha do regexp a partir de ~2–10 MB, embora o limite anunciado seja 100 MB (medido: 10 MB já falha). Substituída por validação linear (`length % 4` + classe de caracteres + `={0,2}` final; 100 MB em ~60 ms). Teste com anexo de 24 MB e entradas malformadas.
2. **`server.mjs` — `a2a-clients.json` corrompido derrubava o servidor**: `clientPrincipal` fazia `JSON.parse` fora de `try`, em rota alcançável com qualquer `Bearer` de 40+ caracteres. Agora nega acesso (`401`). Teste em `tests/server-hardening.test.mjs`.
3. **`routines.mjs` — uma rotina inválida derrubava o timer**: um fuso inválido (`Intl` lança `RangeError`) ou `cron` nulo fazia `tick()` lançar dentro de `setInterval`, encerrando o processo a cada 15 s após cada reinício e bloqueando as demais rotinas. Cada rotina agora é isolada; o erro é reportado uma única vez por rotina via `onError`.
4. **`routing.mjs` — memória de falhas frágil e ilimitada**: arquivo corrompido impedia a inicialização, e o histórico crescia sem limite com gravação síncrona do arquivo inteiro a cada registro. Arquivo ilegível é preservado como `task-failures.json.corrupt-<ts>` e o serviço inicia vazio; o histórico é limitado a 1000 entradas (`MAX_FAILURE_ENTRIES`).
5. **`a2a.mjs` — erros de sistema vazavam para clientes externos**: o `catch` usava `e.code` direto como código JSON-RPC e devolvia `e.message`. Um `ENOSPC`/`ENOENT` retornava código string e o caminho absoluto do disco. Erros de sistema agora viram `-32603` com mensagem genérica.

6. **`server.mjs` — retry de tarefa podia ficar em `queued` para sempre** (pré-existente, encontrado ao investigar uma falha intermitente de `tests/threads-integration.test.mjs`): o retry com backoff era agendado por um único `setTimeout`, e timers do Node disparam antes de `Date.now()` alcançar o prazo em ~2,5% dos casos (medido: 10/400). O `pump()` então via `retryAt > Date.now()`, pulava a tarefa e nada voltava a acordá-la, mantendo a fila ocupada até outro evento. `pump()` agora registra, na mesma leitura de relógio que decidiu pular o job, o próximo `retryAt` pendente e rearma um timer (+25 ms) ao final de toda passagem (a primeira versão relia o relógio no rearme; a rodada 2 da revisão apontou a janela de corrida e foi corrigida). Medição no teste de integração: **6/20 falhas no commit base → 0/20 com a correção**. Não há teste unitário determinístico (a corrida é de timer); a cobertura é o próprio teste de integração, que deixou de ser intermitente.

### LOW (corrigidos)

1. **`voice.mjs`**: `busy=true` era definido antes de `mkdirSync`; se a criação do diretório falhasse, a transcrição ficava travada em "já em andamento" até reiniciar. Tudo após o lock está dentro do `try/finally`.
2. **`a2a-clients.mjs`**: validação dos valores de `--agents`/`--output` (antes: `TypeError` ao faltar valor), arquivo temporário único (antes: `.tmp` fixo), criação de `.runtime`, mensagens de erro sem stack e remoção do arquivo de credencial se o registro falhar. Era o item LOW #1 pendente da primeira passagem.
3. **`feedback.mjs`**: `syncFailures` (chamada a cada 15 s e a cada `GET /api/state`) fazia busca linear por entrada (O(n·m)); agora usa `Set`.

### Pendentes (todos LOW; exigem decisão do proprietário ou tocam áreas protegidas)

1. `management.mjs` — arquivos `.runtime/deleted-*` sem retenção (decisão de produto).
2. `attachments.mjs` — cota de 2 GB verificada antes do stream; arquivo órfão se `persist()` falhar.
3. `install-service.mjs` — `buzz-harnesses` sem `mode` explícito e `buzz-token` sem `flag:'wx'`. **Reclassificado de MEDIUM para LOW**: os JSONs de harness contêm somente `command`/`args` (sem segredo); o token em si já é criado com `0o600`. Área de instalador, fora do escopo.
4. Arquivos de estado (`state.json`, `push.json`, `feedback.json`, `remote.json`, `.private/config.json`) com JSON corrompido ainda impedem a inicialização. Falhar de forma explícita é preferível a descartar histórico; escritas já usam `tmp` + `rename`.
5. `.runtime/codex.log` (stderr do Codex) cresce sem rotação.
6. `a2a.mjs` — `wait()` bloqueante sem teto de duração e corpo A2A de até 150 MB mantido em memória (clientes autenticados por credencial).
7. `file-preview.mjs` — `realpath(workspace)` inexistente devolve ao proprietário o caminho absoluto na mensagem de erro.
8. `live-voice.mjs` — `void stop()` sem `.catch`: se `finish()` lançar (ex.: disco cheio em `persist()`), vira *unhandled rejection*.
9. `server.mjs` — o leitor de linhas do executor usa `catch{}` e engole também exceções de `handleEvent`, escondendo defeitos de programação.

### Achados da revisão cruzada (Gemini 4 Neon, rodada 1) — corrigidos no commit seguinte

- **MEDIUM — EPIPE derrubava o servidor** (`server.mjs`, `connect()`): sem listener `error` em `child.stdin` nem no `WriteStream` de `codex.log`, uma escrita no executor recém-encerrado emitia EPIPE não tratado. A primeira passagem havia descartado a suspeita por não reproduzi-la com `stdin` fechado; o revisor reproduziu escrevendo após `SIGKILL` do filho. Corrigido com listeners em ambos. Não há teste determinístico (depende de corrida entre a saída do filho e a escrita), então a cobertura é por inspeção.
- **MEDIUM — asset estático ausente derrubava o servidor** (`server.mjs`, pré-existente): `writeHead(200)` antes de `readFileSync`; falha na leitura levava a um segundo `writeHead` (`ERR_HTTP_HEADERS_SENT`) dentro do `catch`. Agora lê antes de responder e o `catch` respeita `headersSent`. Teste novo.
- **LOW**: lock da voz preso se a limpeza do arquivo temporário falhasse; `brokenRoutines` nunca era limpo e `catch` acessava `r.id` de item nulo; `TypeError`/`RangeError` vazavam mensagens do V8 a clientes A2A e `parts:[null]` (inclusive na resposta a uma tarefa existente com `taskId`) e `acceptedOutputModes` que não é array geravam esses erros; CLI `a2a-clients` com JSON `null`, `.tmp` órfão, `revoke` sem tratamento e leitura de `install.json` mesmo com `EQUIPE_HOME`; testes frágeis (timers pendentes, `errors` não verificado, caminho fora do diretório temporário); contagem/escopo do relatório. Todos corrigidos, com testes para os comportamentos exercitáveis.

### Achados da revisão cruzada, rodada 2 (CRITICAL=0 HIGH=0 MEDIUM=1 LOW=5) — corrigidos

- **MEDIUM** `pump()`/`armRetryTimer()` liam `Date.now()` em momentos distintos; um job pulado a 1–2 ms do prazo podia não gerar timer. Agora o `retryAt` pulado é coletado na mesma passagem e o timer é armado a partir dele.
- **LOW**: `parts:[null]` no ramo `taskId` do A2A; `brokenRoutines.delete` ocorria antes de a edição ser validada/persistida (agora só após `Object.assign`); dois testes novos não exercitavam o que afirmavam (agora cobrem o mascaramento de `TypeError` interno como `-32603`, o ramo `taskId` e um `install.json` obsoleto real ao lado da CLI); limpeza de `chmod` em `t.after` na ordem errada (agora `try/finally`); imprecisões deste relatório.

### Investigado e descartado

- **`//x`**: é interpretado como host `x` com caminho `/`; serve a página inicial e não contorna autenticação (rotas `/api/*` seguem exigindo token).
- **Segredos em logs**: nenhum `console.*` imprime tokens, senhas ou conteúdo de conversas; mensagens de erro a clientes externos agora são sanitizadas (MEDIUM #5). `scripts/check-source.mjs` passa.

### Verificações locais (segunda passagem)

- `npm test`: **178 testes, 178 aprovados, 0 falhas** (166 anteriores + 12 novos: 3 em `tests/server-hardening.test.mjs`, 9 em `tests/robustness.test.mjs`).
- `node scripts/check-source.mjs`: passou. `npm audit`: 0 vulnerabilidades. `git diff --check`: limpo.

### Consolidado após a segunda passagem

| Severidade | Encontrados na 2ª passagem (incl. revisão cruzada) | Corrigidos | Em aberto (total do relatório) |
| --- | ---: | ---: | ---: |
| CRITICAL | 0 | 0 | 0 |
| HIGH | 1 | 1 | 0 |
| MEDIUM | 8 | 8 | 0 |
| LOW | 3 + 6 (revisão) + 9 pendentes | 9 | 9 |

Os 9 LOW em aberto são os itens da seção "Pendentes" (todos herdados ou dependentes de decisão do proprietário). O item LOW #1 da primeira passagem (`a2a-clients.mjs`) foi corrigido; o MEDIUM #6 da primeira passagem foi reclassificado como LOW (pendente #3).
