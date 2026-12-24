/*
 * two-characters.js: two separate characters in one picture (Furry mode).
 *
 * From one prompt that describes two characters, the furry models blend them: shared clothes,
 * fur and accessories, or a third character. With "Two characters" ticked, each one has its own
 * box, and the main prompt box holds the scene they share. How that reaches the model depends
 * on what it can do (see twoCharacterPrompt):
 *   - Modal's furry models draw each side of the picture from its own character's description
 *     (modal_service/two_characters.py), which keeps them apart;
 *   - the general models read one text that says who is on the left and who on the right;
 *   - Civitai has no way to split the picture, so there the two can still blend a little.
 *
 * Characters are { left, right }, each a description. They are kept in the settings, and with
 * each image and saved prompt.
 *
 * Use (app.js):
 *   initTwoCharacters({ saved, onChange });  // once, at start-up
 *   refreshTwoCharacters({ shown, blends }); // after the mode or model changes
 *   charactersInUse()                        // { left, right }, or null for an ordinary picture
 *   fillCharacters(characters)               // put them in the form (null: turn the option off)
 *   cleanCharacters(data)                    // checked { left, right }, or null
 *   twoCharacterPrompt({ … })                // the prompt(s) to send
 *   describeScene(scene, characters)         // one line for an image's caption
 */

'use strict';

/** For e621-trained models: exactly two characters in the picture. */
const DUO_TAG = 'duo';
/**
 * Camera angles (ids in camera-angle.js) where one character tends to fill the picture and push
 * the other out: both were there in 4 of 9 such images from Nova Animal XL. With DUO_TAG in each
 * character's own prompt too, they were in 9 of 9. Elsewhere it isn't needed, and it sometimes
 * added a third character (FurryToonMix).
 */
const CROWDING_ANGLES = ['from-below', 'tilted'];

const characterEl = {};
let onCharactersChange = () => {};

/* ------------------------------------------------------------------ */
/* The form                                                            */
/* ------------------------------------------------------------------ */

/** Wires up the option. `saved` is what onChange last gave: { on, left, right }. */
function initTwoCharacters({ saved, onChange }) {
  for (const id of ['charactersBox', 'charactersOn', 'charactersFields', 'characterLeft', 'characterRight', 'charactersHint']) {
    characterEl[id] = document.getElementById(id);
  }
  characterEl.charactersOn.checked = saved?.on === true;
  characterEl.characterLeft.value = saved?.left ?? '';
  characterEl.characterRight.value = saved?.right ?? '';
  onCharactersChange = onChange;
  characterEl.charactersOn.addEventListener('change', charactersChanged);
  characterEl.characterLeft.addEventListener('input', charactersChanged);
  characterEl.characterRight.addEventListener('input', charactersChanged);
}

function charactersChanged() {
  characterEl.charactersFields.hidden = !characterEl.charactersOn.checked;
  onCharactersChange({
    on: characterEl.charactersOn.checked,
    left: characterEl.characterLeft.value,
    right: characterEl.characterRight.value,
  });
}

/** Shows or hides the option. `blends`: the provider can't keep the two fully apart. */
function refreshTwoCharacters({ shown, blends }) {
  characterEl.charactersBox.hidden = !shown;
  characterEl.charactersFields.hidden = !characterEl.charactersOn.checked;
  characterEl.charactersHint.textContent = blends
    ? "On Civitai the two can still share clothes or colors. Modal's furry models keep them apart."
    : 'The box above is the scene both share. Square and Landscape give them the most room. '
      + 'If a leg or arm reaching across gets mixed up, try another image or swap sides.';
}

/** What to draw: the two descriptions (either may be ''), or null when the option is off or hidden. */
function charactersInUse() {
  if (characterEl.charactersBox.hidden || !characterEl.charactersOn.checked) return null;
  return { left: characterEl.characterLeft.value.trim(), right: characterEl.characterRight.value.trim() };
}

/** Puts an image's or saved prompt's characters in the form; null just turns the option off. */
function fillCharacters(characters) {
  characterEl.charactersOn.checked = !!characters;
  if (characters) {
    characterEl.characterLeft.value = characters.left;
    characterEl.characterRight.value = characters.right;
  }
  charactersChanged();
}

/** Checks characters from storage or an imported file: { left, right } with text in both, or null. */
function cleanCharacters(data) {
  const isText = text => typeof text === 'string' && text.trim() !== '';
  return isText(data?.left) && isText(data?.right) ? { left: data.left.trim(), right: data.right.trim() } : null;
}

/* ------------------------------------------------------------------ */
/* What the models are sent                                            */
/* ------------------------------------------------------------------ */

const joinTags = parts => parts.filter(Boolean).join(', ');

/**
 * The prompt for a picture of two, for the model with these modelOptions():
 *   { prompt, characters }: `characters` is [left prompt, right prompt] for models that draw
 *   each half from its own prompt, and undefined for the others.
 * `qualityTags` and `styleText` may be ''. A camera angle can be asked for in the
 * scene (both characters) or, such as "in profile", in one character's description (see
 * camera-angle.js).
 */
function twoCharacterPrompt({ scene, characters, qualityTags, styleText, options }) {
  const { left, right } = characters;

  if (options.splitsPicture) {
    // Each half gets a full prompt of its own, scene and style included: with only the
    // character's description, test images were cropped closer and lost some of the scene.
    const crowded = cameraAnglesIn(`${scene}, ${left}, ${right}`).some(({ id }) => CROWDING_ANGLES.includes(id));
    const half = text => joinTags([
      qualityTags, crowded ? DUO_TAG : '', angleWording(`${scene}, ${text}`, options), text, scene, styleText,
    ]);
    return { prompt: joinTags([qualityTags, DUO_TAG, scene, styleText]), characters: [half(left), half(right)] };
  }

  const angle = angleWording(scene, options, { pair: true });
  if (options.isCheckpoint) {
    // BREAK starts a new part of the prompt, which at least avoids an extra character.
    const shared = joinTags([qualityTags, DUO_TAG, angle, scene, styleText]);
    return { prompt: `${shared} BREAK ${left} BREAK ${right}` };
  }

  // General models follow plain sentences.
  const opening = options.promptLeadInForTwo ? `${options.promptLeadInForTwo}. ` : 'Two separate characters. ';
  return {
    prompt: `${angle ? `${angle}. ` : ''}${opening}On the left: ${left}. On the right: ${right}. ${joinTags([scene, styleText])}`,
  };
}

/** The scene and both characters in one line, for an image's caption. */
function describeScene(scene, characters) {
  return characters ? `${scene} · Left: ${characters.left} · Right: ${characters.right}` : scene;
}
