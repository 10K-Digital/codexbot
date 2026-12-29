# Segurança e desempenho do Codexbot — 28/12/2026

Base local em origin/main, af009b3. Revisão defensiva de código e testes locais do Codexbot. Sem avaliação do serviço em produção, do projeto Cloud separado ou de carga prolongada. Arquivos dos PRs abertos #1, #2, #4 e #7 a #11 ficaram fora do diff.

## Corrigido nesta PR

Em imported-skills.mjs, a expansão de uma referência legada montava o resultado antes de verificar seu comprimento. Agora a rotina aplica trim uma vez e desconta o primeiro marcador do tamanho previsto antes da substituição. Evita trabalho para entradas rejeitadas. A leitura do arquivo original continua integral. Nenhum ganho de memória foi quantificado.

O teste em tests/imported-skills.test.mjs aceita 100.000 unidades UTF-16 e rejeita 100.001, removendo espaços nas extremidades e preservando dólares literais e o segundo marcador.

## Pendências de decisão do Felipe

- Definir se a navegação da equipe deve alcançar serviços internos. dist/browser-url.mjs permite HTTP e HTTPS sem credenciais, inclusive localhost. Uma política de saída contra SSRF precisa considerar o uso local e redirecionamentos.
- Definir cotas por cliente e prazos de operação antes de alterar limites globais. Os prazos de RPC e de consulta do navegador virtual cobrem operações específicas. Medir latência e uso de memória em sessões longas antes de reduzir esses prazos.
- Definir quais diagnósticos podem chegar aos logs. server.mjs registra mensagens de erro de conexão e revisão de feedback. Preferir códigos estáveis se os logs forem compartilhados. Nenhum segredo real foi coletado.

## Evidências e limites

- server.mjs e lib.mjs usam comparação temporal segura para tokens de mesmo tamanho e verificam revogação de clientes A2A. Nenhum handler explicitamente chamado webhook foi identificado nos módulos MJS. Integrações externas ficaram fora da validação.
- O início das tarefas em server.mjs solicita aprovação sob demanda e usa sandbox de leitura para revisão de feedback ou escrita no workspace para tarefas comuns. A suíte cobre executável fixo de voz e erros sem diagnóstico bruto.
- file-preview.mjs resolve caminhos reais e verifica contenção no workspace. A suíte inclui testes de arquivos e isolamento de tarefas.
- virtual-browser.mjs limpa temporizadores ao fechar o socket e solicita encerramento do processo filho. Testes locais não excluem vazamentos sob carga contínua.
- Node 24.22.3, npm test com 178 aprovações e npm audit --package-lock-only com zero vulnerabilidades reportadas. Sem scripts de build ou typecheck no pacote raiz.
