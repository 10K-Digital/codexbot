# Anexos e Pré-visualização de Arquivos

## Limites e Validação
- **Máximo por mensagem**: 10 anexos.
- **Máximo por arquivo**: 100 MB (rejeitado no cliente e no servidor, incluindo falha rápida por `Content-Length`).
- **Armazenamento total**: 2 GB.
- **Arquivos vazios**: rejeitados com mensagem explícita (`"<nome>: arquivo vazio."`).
- **Segurança**: nomes sanitizados (`safeName`), detecção de MIME por conteúdo (`fileType`), `Content-Security-Policy: sandbox` no download/inline e bloqueio de traversal/symlinks/arquivos sensíveis (`.env`, `.git`, `.private`, credenciais) na pré-visualização.

## Fila de Anexos, Progresso e Recuperação
- Até **2 envios simultâneos** por fila (`createAttachmentQueue` em `dist/attachments-ui.mjs`).
- Cada anexo exibe barra de progresso (`<progress>`), percentual e botão **Cancelar** (aborta o `XMLHttpRequest` e remove o arquivo parcial no servidor).
- Em caso de **falha parcial**, os demais anexos permanecem prontos na bandeja e o item com erro exibe **Tentar novamente** e **Remover**.
- Remover um anexo já enviado antes de submeter a mensagem aciona `DELETE /api/uploads/:id` para liberar espaço no servidor.

## Pré-visualização Sob Demanda e Cache
- A pré-visualização (`POST /api/file-preview`, limite de 8 MB) usa cache LRU limitado no servidor (`createFilePreviewCache`, invalidado automaticamente por `size` e `mtimeMs`) e no cliente (`createPreviewManager`).
- Trocar rapidamente de prévia ou fechar o modal aborta requisições em andamento (`AbortController`) e revoga `ObjectURL`s ao despejar do cache ou encerrar a página (`pagehide`).

## Acessibilidade por Teclado
- Bandeja de anexos: navegue entre cartões com `ArrowLeft` / `ArrowRight` e pressione `Delete` ou `Backspace` em um cartão focado para cancelar ou remover.
- Modal de pré-visualização: `Escape` fecha o modal e devolve o foco ao link que abriu a prévia; leitores de tela recebem atualizações de status via `aria-live="polite"` e erros via `role="alert"`.
