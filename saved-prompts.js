/*
 * saved-prompts.js — prompts the user saves for later: storage, the list on screen,
 * and backup files (export / import).
 *
 * A saved prompt holds what's needed to set the form up again:
 *   { id, name, prompt, negativePrompt, width, height, steps, guidance, styleId?, loras?, characters?, savedAt }
 * styleId is the Style menu's choice ('' = none); prompts saved before styles existed have none.
 * loras are the LoRAs that were on (see loras.js); prompts saved before LoRAs existed have none.
 * characters is { left, right, stacked? } for a picture of two (see two-characters.js); others have none.
 * The seed isn't kept, so each use makes a new image.
 *
 * app.js connects this to the form by calling initSavedPrompts({ readForm, fillForm }).
 */
'use strict';

/* ------------------------------------------------------------------ */
/* Storage (this browser's localStorage)                               */
/* ------------------------------------------------------------------ */

const SavedPrompts = {
  KEY: 'gpuimg.prompts.v1',

  /** All saved prompts, newest first. */
  load() {
    try {
      const list = JSON.parse(localStorage.getItem(this.KEY) || '[]');
      return Array.isArray(list) ? list.filter(isValidEntry) : [];
    } catch {
      return [];
    }
  },

  store(list) {
    try {
      localStorage.setItem(this.KEY, JSON.stringify(list));
      return true;
    } catch {
      return false; // storage full or blocked
    }
  },

  /** Adds an entry, or replaces the one with the same name (ignoring letter case). */
  upsert(entry) {
    const list = this.load();
    const index = list.findIndex(p => p.name.toLowerCase() === entry.name.toLowerCase());
    if (index >= 0) list.splice(index, 1);
    list.unshift(entry); // newest (or just updated) first
    return this.store(list);
  },

  remove(id) {
    return this.store(this.load().filter(p => p.id !== id));
  },

  hasName(name) {
    return this.load().some(p => p.name.toLowerCase() === name.trim().toLowerCase());
  },
};

/** Guards against broken or foreign data (e.g. a bad import file). */
function isValidEntry(p) {
  return p && typeof p.name === 'string' && p.name.trim() && typeof p.prompt === 'string' && p.prompt.trim();
}

/** Copies only the known fields, with sensible types, from saved or imported data. */
function cleanEntry(p) {
  const num = v => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
  const characters = cleanCharacters(p.characters);
  return {
    id: typeof p.id === 'string' && p.id ? p.id : newPromptId(),
    name: p.name.trim().slice(0, 60),
    prompt: p.prompt.trim(),
    negativePrompt: typeof p.negativePrompt === 'string' ? p.negativePrompt.trim() : '',
    width: num(p.width) ?? 1024,
    height: num(p.height) ?? 1024,
    steps: num(p.steps),
    guidance: num(p.guidance),
    ...(typeof p.styleId === 'string' ? { styleId: p.styleId } : {}),
    // The LoRAs that were on (see loras.js), checked like everything else imported.
    ...(Array.isArray(p.loras) ? { loras: p.loras.map(cleanLora).filter(Boolean).slice(0, 20) } : {}),
    ...(characters ? { characters } : {}),
    savedAt: num(p.savedAt) ?? Date.now(),
  };
}

function newPromptId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** "Portrait", "Landscape" or "Square", for the list. */
function shapeName(width, height) {
  if (width > height) return 'Landscape';
  if (width < height) return 'Portrait';
  return 'Square';
}

/** A starting name for a new saved prompt: its first few words. */
function suggestName(prompt) {
  const words = prompt.replace(/[,()[\]{}:]+/g, ' ').split(/\s+/).filter(Boolean).slice(0, 5).join(' ');
  return words.slice(0, 40) || 'My prompt';
}

/** Today's date as YYYY-MM-DD in local time, for backup file names. */
function localDateStamp() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/* ------------------------------------------------------------------ */
/* On-screen list and buttons                                          */
/* ------------------------------------------------------------------ */

/**
 * Wires up the saved-prompts controls.
 *   readForm() -> { prompt, negativePrompt, width, height, steps, guidance, styleId, loras, characters } from the form
 *   fillForm(entry) puts a saved prompt back into the form
 */
function initSavedPrompts({ readForm, fillForm }) {
  const $ = id => document.getElementById(id);
  const ui = {
    saveBtn: $('savePromptBtn'),
    showBtn: $('showSavedBtn'),
    count: $('savedCount'),
    saveRow: $('saveRow'),
    saveName: $('saveName'),
    saveConfirm: $('saveConfirmBtn'),
    saveCancel: $('saveCancelBtn'),
    saveHint: $('saveHint'),
    panel: $('savedPanel'),
    filter: $('savedFilter'),
    list: $('savedList'),
    empty: $('savedEmpty'),
    exportBtn: $('exportPromptsBtn'),
    importInput: $('importPromptsInput'),
    status: $('savedStatus'),
  };

  /* ---------- Saving ---------- */

  function openSaveRow() {
    const form = readForm();
    if (!form.prompt) {
      showStatus('Type a prompt first, then save it.', true);
      return;
    }
    ui.saveName.value = suggestName(form.prompt);
    updateSaveHint();
    ui.saveRow.hidden = false;
    ui.saveName.focus();
    ui.saveName.select();
  }

  function closeSaveRow() {
    ui.saveRow.hidden = true;
  }

  function updateSaveHint() {
    ui.saveHint.textContent = SavedPrompts.hasName(ui.saveName.value)
      ? 'A saved prompt already has this name; saving replaces it.'
      : 'Saves the prompt, shape, negative prompt, steps and CFG.';
  }

  function confirmSave() {
    const name = ui.saveName.value.trim();
    if (!name) { ui.saveName.focus(); return; }
    const form = readForm();
    if (!form.prompt) { closeSaveRow(); return; }
    const ok = SavedPrompts.upsert(cleanEntry({ ...form, name, id: newPromptId(), savedAt: Date.now() }));
    closeSaveRow();
    render();
    showStatus(ok ? `Saved "${name}".` : 'Couldn\'t save: this browser\'s storage is full or blocked.', !ok);
  }

  /* ---------- The list ---------- */

  function render() {
    const all = SavedPrompts.load();
    ui.count.textContent = all.length ? `(${all.length})` : '';
    const query = ui.filter.value.trim().toLowerCase();
    const shown = query
      ? all.filter(p => `${p.name} ${describeScene(p.prompt, p.characters)}`.toLowerCase().includes(query))
      : all;

    ui.empty.hidden = shown.length > 0;
    ui.empty.textContent = all.length ? 'No saved prompts match.' : 'No saved prompts yet. Type a prompt and tap "Save prompt".';
    ui.filter.hidden = all.length < 6; // search only helps once the list is long

    ui.list.replaceChildren(...shown.map(p => {
      const li = document.createElement('li');

      const use = document.createElement('button');
      use.type = 'button';
      use.className = 'saved-use';
      use.dataset.id = p.id;
      const title = document.createElement('strong');
      title.textContent = p.name;
      const detail = document.createElement('span');
      detail.textContent = `${shapeName(p.width, p.height)} · ${describeScene(p.prompt, p.characters)}`;
      use.append(title, detail);

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn small danger saved-del';
      del.dataset.id = p.id;
      del.textContent = 'Delete';
      del.setAttribute('aria-label', `Delete ${p.name}`);

      li.append(use, del);
      return li;
    }));
  }

  function togglePanel(open = ui.panel.hidden) {
    ui.panel.hidden = !open;
    ui.showBtn.setAttribute('aria-expanded', String(open));
    if (open) render();
  }

  function onListClick(event) {
    const use = event.target.closest('.saved-use');
    const del = event.target.closest('.saved-del');
    if (use) {
      const entry = SavedPrompts.load().find(p => p.id === use.dataset.id);
      if (!entry) return;
      fillForm(entry);
      togglePanel(false);
      showStatus(`Loaded "${entry.name}".`);
    } else if (del) {
      // Two taps to delete, since there is no undo.
      if (!del.dataset.armed) {
        del.dataset.armed = '1';
        del.textContent = 'Sure?';
        setTimeout(() => { if (del.isConnected) { delete del.dataset.armed; del.textContent = 'Delete'; } }, 3000);
        return;
      }
      SavedPrompts.remove(del.dataset.id);
      render();
    }
  }

  /* ---------- Backup files ---------- */

  async function exportPrompts() {
    const prompts = SavedPrompts.load();
    if (!prompts.length) { showStatus('Nothing to export yet.', true); return; }
    const data = JSON.stringify({ app: 'gpu-image', version: 1, exportedAt: new Date().toISOString(), prompts }, null, 2);
    const name = `gpu-image-prompts-${localDateStamp()}.json`;
    const file = new File([data], name, { type: 'application/json' });

    // On phones the share sheet can save to Files, iCloud Drive, Google Drive, email, etc.
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return;
      }
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }

  async function importPrompts() {
    const file = ui.importInput.files?.[0];
    ui.importInput.value = ''; // so picking the same file again still triggers
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const incoming = (Array.isArray(data) ? data : data?.prompts ?? []).filter(isValidEntry).map(cleanEntry);
      if (!incoming.length) { showStatus('That file has no saved prompts in it.', true); return; }
      // Oldest first, so the file's order is kept at the top of the list.
      [...incoming].reverse().forEach(entry => SavedPrompts.upsert(entry));
      render();
      showStatus(`Imported ${incoming.length} prompt${incoming.length === 1 ? '' : 's'}. Ones with the same name were replaced.`);
    } catch {
      showStatus('Couldn\'t read that file. Choose a backup made with Export.', true);
    }
  }

  /* ---------- Status line ---------- */

  let statusTimer = null;
  function showStatus(message, isError = false) {
    ui.status.textContent = message;
    ui.status.classList.toggle('bad', isError);
    ui.status.hidden = false;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { ui.status.hidden = true; }, 4000);
  }

  /* ---------- Events ---------- */

  ui.saveBtn.addEventListener('click', openSaveRow);
  ui.saveConfirm.addEventListener('click', confirmSave);
  ui.saveCancel.addEventListener('click', closeSaveRow);
  ui.saveName.addEventListener('input', updateSaveHint);
  ui.saveName.addEventListener('keydown', event => {
    // Enter saves here instead of submitting the Generate form.
    if (event.key === 'Enter') { event.preventDefault(); confirmSave(); }
    if (event.key === 'Escape') closeSaveRow();
  });
  ui.showBtn.addEventListener('click', () => togglePanel());
  ui.filter.addEventListener('input', render);
  ui.list.addEventListener('click', onListClick);
  ui.exportBtn.addEventListener('click', exportPrompts);
  ui.importInput.addEventListener('change', importPrompts);

  render();
}
