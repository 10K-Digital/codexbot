import {
  MAX_CATEGORY_LENGTH,
  MAX_CONTENT_LENGTH,
  MAX_IMPORT_BYTES,
  MAX_TITLE_LENGTH,
  createPromptStore,
  detectSecretLikeContent,
  extractVariables,
  fillVariables,
  insertPromptText,
} from './prompt-library.mjs';

export function setupPromptLibrary({
  promptInput,
  footer,
  el,
  button,
  icon,
  openDialog,
  closeDialog,
  toast,
  t,
  onInsert,
  storage = globalThis.localStorage,
}) {
  const store = createPromptStore(storage);
  let searchQuery = '';
  let favoritesOnly = false;
  let pendingDeleteId = null;

  const openLibraryButton = button('', () => openLibrary(), 'icon-button prompt-library-button');
  openLibraryButton.append(icon('spark'));
  openLibraryButton.setAttribute('aria-label', t('Biblioteca de prompts'));
  openLibraryButton.title = t('Biblioteca de prompts');

  const saveDraftButton = button('', () => openSaveFromComposer(), 'icon-button prompt-save-button');
  saveDraftButton.append(icon('bookmark'));
  saveDraftButton.setAttribute('aria-label', t('Salvar texto atual como prompt'));
  saveDraftButton.title = t('Salvar texto atual como prompt');

  const attachButton = footer.querySelector('.attach-button');
  if (attachButton && attachButton.nextSibling) {
    footer.insertBefore(openLibraryButton, attachButton.nextSibling);
    footer.insertBefore(saveDraftButton, openLibraryButton.nextSibling);
  } else {
    footer.prepend(saveDraftButton);
    footer.prepend(openLibraryButton);
  }

  function insertIntoComposer(text) {
    const start = promptInput.selectionStart;
    const end = promptInput.selectionEnd;
    const result = insertPromptText(promptInput.value, text, start, end);
    promptInput.value = result.value;
    if (typeof promptInput.setSelectionRange === 'function') {
      promptInput.setSelectionRange(result.cursor, result.cursor);
    }
    onInsert?.(result);
    closeDialog();
    promptInput.focus();
    if (result.truncated) {
      toast('Prompt inserido com corte no limite de caracteres.');
    }
  }

  function openSaveFromComposer() {
    const currentText = promptInput.value.trim();
    if (!currentText) {
      toast('Digite um texto no compositor antes de salvar como prompt.');
      promptInput.focus();
      return;
    }
    openEditor({ content: currentText });
  }

  function handleInsertClick(prompt) {
    const variables = extractVariables(prompt.content);
    if (!variables.length) {
      insertIntoComposer(prompt.content);
      return;
    }
    openVariableFiller(prompt, variables);
  }

  function openVariableFiller(prompt, variables) {
    const box = el('div', { class: 'prompt-library-view' });
    box.append(el('p', { class: 'muted' }, t('Preencha as variáveis antes de inserir no compositor. A mensagem não será enviada automaticamente.')));

    const values = Object.fromEntries(variables.map(name => [name, '']));
    const previewLabelId = 'prompt-preview-label-' + Math.random().toString(36).slice(2, 6);
    const preview = el('pre', { class: 'prompt-preview', 'aria-labelledby': previewLabelId }, fillVariables(prompt.content, values));

    const form = el('form', { class: 'prompt-variables-form' });
    const inputs = [];
    for (const name of variables) {
      const id = 'prompt-var-' + name.replace(/[^a-zA-Z0-9_-]/g, '_') + '-' + Math.random().toString(36).slice(2, 6);
      const input = el('input', {
        id,
        type: 'text',
        autocomplete: 'off',
        placeholder: t('Valor para {name}', { name }),
      });
      input.addEventListener('input', () => {
        values[name] = input.value;
        preview.textContent = fillVariables(prompt.content, values);
      });
      form.append(el('label', { for: id }, name), input);
      inputs.push(input);
    }

    form.append(el('label', { id: previewLabelId }, t('Prévia do texto')), preview);

    const actions = el('div', { class: 'actions' });
    const insertBtn = el('button', { type: 'submit', class: 'primary' }, t('Inserir no compositor'));
    const backBtn = button(t('Voltar'), () => openLibrary());
    actions.append(insertBtn, backBtn);
    form.append(actions);

    form.onsubmit = e => {
      e.preventDefault();
      insertIntoComposer(fillVariables(prompt.content, values));
    };

    box.append(form);
    openDialog(t('Preencher variáveis · {title}', { title: prompt.title }), box);
    inputs[0]?.focus();
  }

  function openEditor(initial = null) {
    const isEdit = Boolean(initial?.id);
    const box = el('div', { class: 'prompt-library-view' });
    const form = el('form', { class: 'prompt-editor-form' });

    const titleId = 'prompt-title-' + Math.random().toString(36).slice(2, 6);
    const titleInput = el('input', {
      id: titleId,
      type: 'text',
      maxlength: String(MAX_TITLE_LENGTH),
      required: '',
      placeholder: t('Ex.: Revisão de PR'),
    });
    titleInput.value = initial?.title || '';

    const categoryId = 'prompt-cat-' + Math.random().toString(36).slice(2, 6);
    const categoryInput = el('input', {
      id: categoryId,
      type: 'text',
      maxlength: String(MAX_CATEGORY_LENGTH),
      placeholder: t('Ex.: Engenharia, Escrita, Análise'),
    });
    categoryInput.value = initial?.category || '';

    const tagsId = 'prompt-tags-' + Math.random().toString(36).slice(2, 6);
    const tagsInput = el('input', {
      id: tagsId,
      type: 'text',
      placeholder: t('Separadas por vírgula (opcional)'),
    });
    tagsInput.value = Array.isArray(initial?.tags) ? initial.tags.join(', ') : '';

    const contentId = 'prompt-content-' + Math.random().toString(36).slice(2, 6);
    const contentInput = el('textarea', {
      id: contentId,
      rows: '8',
      maxlength: String(MAX_CONTENT_LENGTH),
      required: '',
      placeholder: t('Escreva o prompt. Use {{var}} para campos preenchíveis.'),
    });
    contentInput.value = initial?.content || '';

    const favInput = el('input', { type: 'checkbox' });
    favInput.checked = Boolean(initial?.favorite);
    const favLabel = el('label', { class: 'prompt-checkbox-row' });
    favLabel.append(favInput, document.createTextNode(' ' + t('Marcar como favorito')));

    const secretWarning = el('p', { class: 'prompt-warning', role: 'alert', hidden: '' });
    const varSummary = el('p', { class: 'muted prompt-var-summary' });

    function refreshHints() {
      const vars = extractVariables(contentInput.value);
      varSummary.textContent = vars.length
        ? t('Variáveis detectadas: {list}', { list: vars.join(', ') })
        : t('Dica: use {{var}} para preencher valores antes de inserir.');
      const secret = detectSecretLikeContent(titleInput.value + '\n' + contentInput.value);
      if (secret.detected) {
        secretWarning.textContent = t('Aviso: este texto parece conter um segredo ou credencial. Remova o valor sensível e use {{var}}.');
        secretWarning.hidden = false;
      } else {
        secretWarning.hidden = true;
      }
    }

    titleInput.addEventListener('input', refreshHints);
    contentInput.addEventListener('input', refreshHints);
    refreshHints();

    const errorBox = el('p', { class: 'prompt-error', role: 'alert', hidden: '' });
    const actions = el('div', { class: 'actions' });
    actions.append(
      el('button', { type: 'submit', class: 'primary' }, t('Salvar prompt')),
      button(t('Cancelar'), () => openLibrary()),
    );

    form.append(
      el('label', { for: titleId }, t('Título')),
      titleInput,
      el('label', { for: categoryId }, t('Categoria')),
      categoryInput,
      el('label', { for: tagsId }, t('Tags')),
      tagsInput,
      el('label', { for: contentId }, t('Conteúdo do prompt')),
      contentInput,
      varSummary,
      secretWarning,
      favLabel,
      errorBox,
      actions,
    );

    form.onsubmit = e => {
      e.preventDefault();
      errorBox.hidden = true;
      try {
        const payload = {
          title: titleInput.value,
          category: categoryInput.value,
          tags: tagsInput.value,
          content: contentInput.value,
          favorite: favInput.checked,
        };
        if (isEdit) {
          store.update(initial.id, payload);
          toast('Prompt atualizado.');
        } else {
          store.create(payload);
          toast('Prompt salvo.');
        }
        openLibrary();
      } catch (err) {
        errorBox.textContent = t(err.message);
        errorBox.hidden = false;
      }
    };

    box.append(form);
    openDialog(isEdit ? t('Editar prompt') : t('Novo prompt'), box);
    titleInput.focus();
  }

  function exportPrompts() {
    const json = store.exportJson();
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const date = new Date().toISOString().slice(0, 10);
    const link = el('a', { href: url, download: `codexbot-prompts-${date}.json` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('Biblioteca de prompts exportada.');
  }

  async function importPromptsFile(file) {
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      toast('O arquivo JSON excede o limite de 512 KB.');
      return;
    }
    try {
      const text = await file.text();
      const result = store.importJson(text);
      toast(t('Importação concluída: {imported} novos, {updated} atualizados, {skipped} ignorados.', result));
      openLibrary();
    } catch (err) {
      toast(err.message);
    }
  }

  function openLibrary() {
    pendingDeleteId = null;
    const box = el('div', { class: 'prompt-library-view' });
    const importInput = el('input', { type: 'file', accept: 'application/json,.json', hidden: '' });
    importInput.onchange = () => {
      const file = importInput.files?.[0];
      importInput.value = '';
      void importPromptsFile(file);
    };

    const toolbar = el('div', { class: 'prompt-toolbar' });
    const searchInput = el('input', {
      type: 'search',
      placeholder: t('Buscar prompts…'),
      'aria-label': t('Buscar prompts…'),
      autocomplete: 'off',
    });
    searchInput.value = searchQuery;

    const favToggle = button(
      t('Favoritos'),
      () => {
        favoritesOnly = !favoritesOnly;
        favToggle.classList.toggle('active', favoritesOnly);
        favToggle.setAttribute('aria-pressed', String(favoritesOnly));
        renderList();
      },
      'secondary prompt-filter-toggle' + (favoritesOnly ? ' active' : ''),
    );
    favToggle.setAttribute('aria-pressed', String(favoritesOnly));

    toolbar.append(searchInput, favToggle);

    const topActions = el('div', { class: 'actions prompt-top-actions' });
    topActions.append(
      button(t('Novo prompt'), () => openEditor(), 'primary'),
      button(t('Salvar texto atual'), () => openSaveFromComposer()),
      button(t('Exportar JSON'), () => exportPrompts()),
      button(t('Importar JSON'), () => importInput.click()),
    );

    const listContainer = el('div', { class: 'prompt-list' });

    function renderList(focusTarget = null) {
      const items = store.list({ query: searchQuery, favoritesOnly });
      listContainer.replaceChildren();
      if (!items.length) {
        const emptyMsg = searchQuery || favoritesOnly
          ? t('Nenhum prompt encontrado para este filtro.')
          : t('Nenhum prompt salvo ainda. Crie um novo ou salve o texto atual do compositor.');
        listContainer.append(el('p', { class: 'empty' }, emptyMsg));
        if (focusTarget) searchInput.focus();
        return;
      }

      let nodeToFocus = null;
      for (const item of items) {
        const card = el('article', { class: 'card prompt-card' });
        const head = el('div', { class: 'prompt-card-head' });
        const titleGroup = el('div', { class: 'prompt-card-title' });
        titleGroup.append(el('h3', {}, item.title));

        const meta = el('div', { class: 'prompt-meta' });
        if (item.category) meta.append(el('span', { class: 'badge' }, item.category));
        const vars = extractVariables(item.content);
        if (vars.length) {
          meta.append(el('span', { class: 'badge' }, t('{count} variáveis', { count: vars.length })));
        }
        for (const tag of item.tags || []) {
          meta.append(el('span', { class: 'badge prompt-tag' }, '#' + tag));
        }
        if (meta.childNodes.length) titleGroup.append(meta);

        const favBtn = button('', () => {
          store.toggleFavorite(item.id);
          renderList({ id: item.id, action: 'fav' });
        }, 'icon-button prompt-fav-btn' + (item.favorite ? ' active' : ''));
        favBtn.append(icon('star'));
        const favLabel = t('Marcar como favorito');
        favBtn.title = item.favorite ? t('Remover dos favoritos') : favLabel;
        favBtn.setAttribute('aria-label', favLabel);
        favBtn.setAttribute('aria-pressed', String(item.favorite));
        if (focusTarget?.id === item.id && focusTarget.action === 'fav') nodeToFocus = favBtn;

        head.append(titleGroup, favBtn);

        const snippetText = item.content.length > 220 ? item.content.slice(0, 220) + '…' : item.content;
        const snippet = el('p', { class: 'prompt-snippet' }, snippetText);

        const actions = el('div', { class: 'actions' });
        actions.append(
          button(t('Inserir'), () => handleInsertClick(item), 'primary'),
          button(t('Editar'), () => openEditor(item)),
        );

        if (pendingDeleteId === item.id) {
          const confirmBtn = button(t('Confirmar exclusão'), () => {
            store.remove(item.id);
            pendingDeleteId = null;
            toast('Prompt excluído.');
            renderList({ action: 'search' });
          }, 'danger');
          const cancelBtn = button(t('Cancelar'), () => {
            pendingDeleteId = null;
            renderList({ id: item.id, action: 'delete' });
          });
          if (focusTarget?.id === item.id && focusTarget.action === 'confirm-delete') nodeToFocus = confirmBtn;
          actions.append(confirmBtn, cancelBtn);
        } else {
          const deleteBtn = button(t('Excluir'), () => {
            pendingDeleteId = item.id;
            renderList({ id: item.id, action: 'confirm-delete' });
          }, 'danger');
          if (focusTarget?.id === item.id && focusTarget.action === 'delete') nodeToFocus = deleteBtn;
          actions.append(deleteBtn);
        }

        card.append(head, snippet, actions);
        listContainer.append(card);
      }

      if (nodeToFocus) nodeToFocus.focus();
      else if (focusTarget?.action === 'search') searchInput.focus();
    }

    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      renderList();
    });

    box.append(toolbar, topActions, listContainer, importInput);
    renderList();
    openDialog(t('Biblioteca de prompts'), box);
    searchInput.focus();
  }

  return {
    store,
    openLibrary,
    openSaveFromComposer,
  };
}
