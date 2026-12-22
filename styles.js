/*
 * Styles: a named piece of text added to the end of the prompt when generating,
 * e.g. "Watercolor" adds "watercolor \(medium\), traditional media, soft colors".
 *
 * There are built-in styles plus the user's own, which are kept in this browser's
 * localStorage. The Style menu on the main page picks one (or none); app.js reads the
 * choice with selectedStyle() when it builds the prompt.
 *
 * Style text uses the same tag style as prompts. Brackets that are part of a tag are
 * escaped, as in "watercolor \(medium\)", because plain brackets mean extra emphasis.
 *
 * Use:
 *   initStyles({ selectedId, onSelect: id => ... });  // once, at start-up
 *   selectedStyle()      // { id, name, text, builtIn } or null for "None"
 *   selectStyle(id)      // pick one from code (Reuse prompt, saved prompts); false if unknown
 */

'use strict';

const STYLES_KEY = 'gpuimg.styles.v1';
const STYLE_NAME_MAX = 40;
const STYLE_TEXT_MAX = 400;
/** Menu values that aren't styles. */
const STYLE_NONE = '';
const STYLE_NEW = '__new__';

/*
 * Built-in styles, in two groups of the menu:
 *  - Furry art styles: the usual looks of furry art, in plain words that the general models
 *    (Furry mode's "General models, made furry") follow as well as the furry models do;
 *  - Styles: tags that the furry models (trained on e621/booru tags) understand well.
 */
const FURRY_ART_STYLES = [
  { id: 'furry-cel', name: 'Cel-shaded', text: '2D digital illustration, clean lineart, cel shading, flat vibrant colors' },
  { id: 'furry-painted', name: 'Soft painted', text: 'painterly digital painting, soft brushwork, detailed fluffy fur, warm rim lighting' },
  { id: 'furry-toony', name: 'Toony', text: 'toony cartoon style, bold outlines, exaggerated expressive pose, big eyes, bright flat colors, simple shading' },
  // "furry" in these two: without it, general models drew a plain wolf, or a girl with wolf ears.
  { id: 'furry-realistic-fur', name: 'Realistic fur', text: 'semi-realistic furry digital painting, realistic fur texture with fine strands, lifelike eyes, natural lighting, detailed background' },
  { id: 'furry-kemono', name: 'Kemono', text: 'kemono furry style, soft anime shading, rounded cute proportions, large expressive eyes, soft pastel colors' },
  { id: 'furry-painted-comic', name: 'Painted comic', text: 'painted comic book illustration, textured brushwork with inked outlines, dramatic moody lighting, muted earthy colors with glowing accents' },
].map(style => ({ ...style, group: 'Furry art styles' }));

const BUILT_IN_STYLES = [
  ...FURRY_ART_STYLES,
  // In plain words: the general models turn this into a character from an animated film.
  { id: '3d-animation', name: '3D animation', text: '3D animated movie still, stylized 3D character render, smooth sculpted shapes, expressive face, big eyes, soft global illumination, detailed materials' },
  { id: 'anime', name: 'Anime', text: 'anime coloring, cel shading, vibrant colors, clean lineart' },
  { id: 'watercolor', name: 'Watercolor', text: 'watercolor \\(medium\\), traditional media, soft colors, paper texture' },
  { id: 'oil-painting', name: 'Oil painting', text: 'oil painting \\(medium\\), painterly, visible brush strokes, rich colors' },
  { id: 'pencil-sketch', name: 'Pencil sketch', text: 'sketch, graphite \\(medium\\), monochrome, greyscale, traditional media' },
  { id: 'comic', name: 'Comic', text: 'comic, bold lineart, flat colors, halftone' },
  { id: 'cute', name: 'Cute / chibi', text: 'chibi, cute, big eyes, pastel colors' },
  { id: 'realistic', name: 'Realistic', text: 'realistic, photorealistic, detailed fur, natural lighting, depth of field' },
  { id: 'cinematic', name: 'Cinematic', text: 'cinematic lighting, dramatic lighting, volumetric lighting, depth of field, detailed background' },
  { id: 'golden-hour', name: 'Golden hour', text: 'golden hour, sunset, warm lighting, rim lighting, lens flare' },
  { id: 'dark-fantasy', name: 'Dark fantasy', text: 'dark fantasy, moody lighting, dark atmosphere, dramatic shadows' },
  { id: 'neon', name: 'Neon / cyberpunk', text: 'cyberpunk, neon lights, night, city lights, glowing' },
  { id: 'pixel-art', name: 'Pixel art', text: 'pixel art' },
].map(style => ({ group: 'Styles', ...style, builtIn: true }));

/* ------------------------------------------------------------------ */
/* Storage of the user's own styles                                    */
/* ------------------------------------------------------------------ */

const Styles = {
  /** The user's own styles, oldest first. */
  custom() {
    try {
      const list = JSON.parse(localStorage.getItem(STYLES_KEY) || '[]');
      return Array.isArray(list) ? list.filter(isValidStyle).map(cleanStyle) : [];
    } catch {
      return []; // storage blocked or corrupt
    }
  },

  all() {
    return [...BUILT_IN_STYLES, ...this.custom()];
  },

  find(id) {
    return this.all().find(style => style.id === id) ?? null;
  },

  /** Adds a style, or replaces the user's own style with the same name. Returns it. */
  save(name, text) {
    const style = cleanStyle({ id: `custom-${Date.now().toString(36)}`, name, text });
    const others = this.custom().filter(s => s.name.toLowerCase() !== style.name.toLowerCase());
    this.write([...others, style]);
    return style;
  },

  remove(id) {
    this.write(this.custom().filter(style => style.id !== id));
  },

  write(list) {
    try { localStorage.setItem(STYLES_KEY, JSON.stringify(list)); } catch { /* storage full or blocked */ }
  },
};

function isValidStyle(s) {
  return s && typeof s.id === 'string' && typeof s.name === 'string' && s.name.trim()
    && typeof s.text === 'string' && s.text.trim();
}

/** Only the known fields, trimmed to size. */
function cleanStyle(s) {
  return {
    id: s.id,
    name: s.name.trim().slice(0, STYLE_NAME_MAX),
    text: s.text.trim().replace(/^,+|,+$/g, '').trim().slice(0, STYLE_TEXT_MAX),
    builtIn: false,
  };
}

/* ------------------------------------------------------------------ */
/* The Style menu                                                      */
/* ------------------------------------------------------------------ */

const styleEl = {};
let styleSelectedId = STYLE_NONE;
let styleOnSelect = () => {};

function initStyles({ selectedId = STYLE_NONE, onSelect = () => {} } = {}) {
  const $ = id => document.getElementById(id);
  Object.assign(styleEl, {
    select: $('styleSelect'),
    preview: $('stylePreview'),
    form: $('styleForm'),
    name: $('styleName'),
    text: $('styleTextInput'),
    save: $('styleSaveBtn'),
    cancel: $('styleCancelBtn'),
    remove: $('styleDeleteBtn'),
    status: $('styleStatus'),
  });
  styleOnSelect = onSelect;
  styleSelectedId = Styles.find(selectedId) ? selectedId : STYLE_NONE;
  renderStyleMenu();

  styleEl.select.addEventListener('change', () => {
    if (styleEl.select.value === STYLE_NEW) {
      styleEl.select.value = styleSelectedId; // stay on the current style until the new one is saved
      openStyleForm();
      return;
    }
    chooseStyle(styleEl.select.value);
  });
  styleEl.save.addEventListener('click', saveStyleFromForm);
  styleEl.cancel.addEventListener('click', closeStyleForm);
  styleEl.remove.addEventListener('click', deleteSelectedStyle);
}

/** The chosen style, or null for "None". */
function selectedStyle() {
  return Styles.find(styleSelectedId);
}

/** Picks a style from code. Returns false (and leaves the choice alone) if it no longer exists. */
function selectStyle(id) {
  if (id && !Styles.find(id)) return false;
  chooseStyle(id || STYLE_NONE);
  return true;
}

function chooseStyle(id) {
  styleSelectedId = id;
  renderStyleMenu();
  styleOnSelect(id);
}

/** Rebuilds the menu: None, built-in styles, the user's styles, then "New style…". */
function renderStyleMenu() {
  const group = (label, styles) => {
    const optgroup = document.createElement('optgroup');
    optgroup.label = label;
    optgroup.append(...styles.map(style => new Option(style.name, style.id)));
    return optgroup;
  };
  const custom = Styles.custom();
  const builtInGroups = [...new Set(BUILT_IN_STYLES.map(style => style.group))];
  styleEl.select.replaceChildren(
    new Option('None', STYLE_NONE),
    ...builtInGroups.map(name => group(name, BUILT_IN_STYLES.filter(style => style.group === name))),
    ...(custom.length ? [group('Your styles', custom)] : []),
    new Option('＋ New style…', STYLE_NEW),
  );
  styleEl.select.value = styleSelectedId;

  // Show what will be added, and offer Delete for the user's own styles.
  const style = selectedStyle();
  styleEl.preview.hidden = !style;
  // Shown without the \( \) escapes, which are only there for the model.
  const readable = style?.text.replace(/\\([()])/g, '$1');
  styleEl.preview.textContent = style ? `Adds to the end of your prompt: ${readable}` : '';
  styleEl.remove.hidden = !style || style.builtIn;
  resetDeleteButton();
}

function openStyleForm() {
  styleEl.form.hidden = false;
  styleEl.status.hidden = true;
  styleEl.name.value = '';
  styleEl.text.value = '';
  styleEl.name.focus();
}

function closeStyleForm() {
  styleEl.form.hidden = true;
}

function saveStyleFromForm() {
  const name = styleEl.name.value.trim();
  const text = styleEl.text.value.trim();
  if (!name || !text) {
    showStyleStatus('Give the style a name and the text to add.');
    (name ? styleEl.text : styleEl.name).focus();
    return;
  }
  if (BUILT_IN_STYLES.some(s => s.name.toLowerCase() === name.toLowerCase())) {
    showStyleStatus('A built-in style already has that name. Choose another.');
    styleEl.name.focus();
    return;
  }
  const style = Styles.save(name, text);
  closeStyleForm();
  chooseStyle(style.id);
}

/** Deleting takes two taps, as elsewhere in the app. */
function deleteSelectedStyle() {
  const style = selectedStyle();
  if (!style || style.builtIn) return;
  if (!styleEl.remove.dataset.armed) {
    styleEl.remove.dataset.armed = '1';
    styleEl.remove.textContent = `Tap again to delete "${style.name}"`;
    setTimeout(resetDeleteButton, 4000);
    return;
  }
  Styles.remove(style.id);
  chooseStyle(STYLE_NONE);
}

function resetDeleteButton() {
  delete styleEl.remove.dataset.armed;
  styleEl.remove.textContent = 'Delete this style';
}

function showStyleStatus(message) {
  styleEl.status.textContent = message;
  styleEl.status.hidden = false;
}
