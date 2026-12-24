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
 *   needsWideFraming(scene, characters)      // one is down low: frame the picture wide for both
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

/** Poses that put a character's head well below that of someone standing. */
const LOW_POSE = new RegExp('\\b(?:kneel(?:s|ing)?|knelt|on (?:one|both|his|her|their|its) knees?'
  + '|squat(?:s|ting)?|crouch(?:es|ed|ing)?|sit(?:s|ting)|seated|lying|laying|lies|reclin(?:es|ing)'
  + '|crawl(?:s|ing)?|on all fours|on (?:the|his|her|their) (?:ground|floor|back|stomach|belly))\\b', 'i');
/** Words with which the user chooses the framing themselves. */
const OWN_FRAMING = new RegExp('\\b(?:close[- ]?ups?|portrait|head ?shot|bust|upper body|waist[- ]up|half[- ]length'
  + '|(?:full|half)[- ]body|(?:wide|long|medium|cowboy) shot|(?:head|face)s? (?:out of|not in) (?:frame|view)'
  + '|faceless|headless)\\b', 'i');
/**
 * Keeps both heads in the picture when one character is low and the other isn't. Without it, the
 * furry models framed the low one and cut off the other's head in 4 to 6 of 12 test images, and
 * the low one then got the other's face and expression. "full body" alone still lost heads, and
 * negative words such as "head out of frame" hardly helped. It goes with DUO_TAG on each side:
 * in a wide picture, one character was sometimes missing without it.
 */
const WIDE_FRAMING_TAGS = '(full body, wide shot:1.1)';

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
 * True when one character is down low and the other isn't, so that one's head could be cut off.
 * Not when the user has chosen a framing, or a view from above: both heads fit in that anyway,
 * and a wide picture on top of it made the characters tiny.
 */
function needsWideFraming(scene, { left, right }) {
  const everything = `${scene}, ${left}, ${right}`;
  return LOW_POSE.test(left) !== LOW_POSE.test(right)
    && !OWN_FRAMING.test(everything)
    && !cameraAnglesIn(everything).some(({ id }) => id === 'from-above');
}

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
  const framing = needsWideFraming(scene, characters) ? WIDE_FRAMING_TAGS : '';

  if (options.splitsPicture) {
    // Each half gets a full prompt of its own, scene and style included: with only the
    // character's description, test images were cropped closer and lost some of the scene.
    const mayLoseOne = framing
      || cameraAnglesIn(`${scene}, ${left}, ${right}`).some(({ id }) => CROWDING_ANGLES.includes(id));
    const half = text => joinTags([
      qualityTags, mayLoseOne ? DUO_TAG : '', framing, angleWording(`${scene}, ${text}`, options), text, scene, styleText,
    ]);
    return {
      prompt: joinTags([qualityTags, framing, DUO_TAG, scene, styleText]),
      characters: [half(left), half(right)],
    };
  }

  const angle = angleWording(scene, options, { pair: true });
  if (options.isCheckpoint) {
    // BREAK starts a new part of the prompt, which at least avoids an extra character.
    const shared = joinTags([qualityTags, framing, DUO_TAG, angle, scene, styleText]);
    return { prompt: `${shared} BREAK ${left} BREAK ${right}` };
  }

  // General models follow plain sentences. "Together in one scene", and the scene before the
  // characters: with "On the left: … On the right: …" and the scene last, Qwen-Image often drew
  // two panels with a line between them.
  return {
    prompt: [
      angle,
      options.promptLeadInForTwo || 'Two characters together in one scene',
      scene,
      `The character on the left: ${left}`,
      `The character on the right: ${right}`,
      styleText,
    ].filter(Boolean).join('. '),
  };
}

/** The scene and both characters in one line, for an image's caption. */
function describeScene(scene, characters) {
  return characters ? `${scene} · Left: ${characters.left} · Right: ${characters.right}` : scene;
}
