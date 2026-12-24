/*
 * two-characters.js: two separate characters in one picture (Furry mode).
 *
 * From one prompt that describes two characters, the furry models blend them: shared clothes,
 * fur and accessories, or a third character. With "Two characters" ticked, each one has its own
 * box, and the main prompt box holds the scene they share. How that reaches the model depends
 * on what it can do (see twoCharacterPrompt):
 *   - Modal's furry models draw each side of the picture from its own character's description
 *     (modal_service/two_characters.py), which keeps them apart. What one of them does in the
 *     scene ("the wolf gives the fox flowers") goes to that one only (who-does-what.js);
 *   - the general models read one text that says who is on the left and who on the right;
 *   - Civitai has no way to split the picture, so there the two can still blend a little.
 *
 * Characters are { left, right }, each a description. With `stacked: true` as well, one is above
 * the other (riding piggyback, say): `left` is then the upper one and `right` the lower one.
 * They are kept in the settings, and with each image and saved prompt.
 *
 * Use (app.js):
 *   initTwoCharacters({ saved, onChange });  // once, at start-up
 *   refreshTwoCharacters({ shown, blends }); // after the mode or model changes
 *   showPlacementHint(scene)                 // suggest the other placement if the pose needs it
 *   showRolesHint(scene, { shown })          // say how the scene was read, or ask who does it
 *   charactersInUse()                        // { left, right, stacked? }, or null for an ordinary picture
 *   fillCharacters(characters)               // put them in the form (null: turn the option off)
 *   cleanCharacters(data)                    // checked { left, right, stacked? }, or null
 *   needsWideFraming(scene, characters)      // one head is far below the other: frame it wide for both
 *   twoCharacterPrompt({ … })                // the prompt(s) to send
 *   describeScene(scene, characters)         // one line for an image's caption
 */

'use strict';

/**
 * For e621-trained models: exactly two characters in the picture. It goes in each character's own
 * prompt as well as in the shared one. Without that, one body sometimes got both characters'
 * looks and clothes: in all 6 test images of a singer and a guitarist, against none with it.
 */
const DUO_TAG = 'duo';

/** Poses that put a character's head well below that of someone standing. */
const LOW_POSE = new RegExp('\\b(?:kneel(?:s|ing)?|knelt|on (?:one|both|his|her|their|its) knees?'
  + '|squat(?:s|ting)?|crouch(?:es|ed|ing)?|sit(?:s|ting)|seated|lying|laying|lies|reclin(?:es|ing)'
  + '|crawl(?:s|ing)?|on all fours|on (?:the|his|her|their) (?:ground|floor|back|stomach|belly))\\b', 'i');
/** Things two standing characters do when one is much taller. "Looking up at the viewer" isn't one. */
const REACHING_DOWN = new RegExp('\\b(?:head ?pat(?:s|ting)?|pat(?:s|ted|ting)? (?:[\\w\'’]+ ){0,3}head'
  + '|look(?:s|ing) (?:up|down) at (?!(?:the )?(?:viewer|camera))|(?:height|size) difference)', 'i');
/**
 * Poses with one character above the other. Drawn side by side, each one's half then covers both
 * bodies, and in most test images they swapped clothes, fur or faces.
 */
const STACKED_POSE = new RegExp('\\b(?:piggy ?back|shoulder ride|on top of|pinn(?:ed|ing)|straddl(?:es|ing)|wrestl(?:es|ing)'
  + '|on (?:[\\w]+ )?[\\w]+[\'’]s (?:shoulders|back|lap)|on (?:his|her|their|its) (?:shoulders|lap))\\b', 'i');
/** Not one above the other, though STACKED_POSE would match. */
const ARM_WRESTLING = /\barm[- ]wrestl\w*/gi;
/** Words with which the user chooses the framing themselves. */
const OWN_FRAMING = new RegExp('\\b(?:close[- ]?ups?|portrait|head ?shot|bust|upper body|waist[- ]up|half[- ]length'
  + '|(?:full|half)[- ]body|(?:wide|long|medium|cowboy) shot|(?:head|face)s? (?:out of|not in) (?:frame|view)'
  + '|faceless|headless)\\b', 'i');
/**
 * Keeps both heads in the picture when one character is low and the other isn't. Without it, the
 * furry models framed the low one and cut off the other's head in 4 to 6 of 12 test images, and
 * the low one then got the other's face and expression. "full body" alone still lost heads, and
 * negative words such as "head out of frame" hardly helped.
 */
const WIDE_FRAMING_TAGS = '(full body, wide shot:1.1)';

const characterEl = {};
let onCharactersChange = () => {};

/* ------------------------------------------------------------------ */
/* The form                                                            */
/* ------------------------------------------------------------------ */

/** Wires up the option. `saved` is what onChange last gave: { on, left, right, stacked }. */
function initTwoCharacters({ saved, onChange }) {
  for (const id of ['charactersBox', 'charactersOn', 'charactersFields', 'charactersPlacement', 'placementHint', 'rolesHint',
    'characterLeftLabel', 'characterLeft', 'characterRightLabel', 'characterRight', 'charactersHint']) {
    characterEl[id] = document.getElementById(id);
  }
  characterEl.charactersPlacement.value = saved?.stacked === true ? 'stacked' : 'side';
  characterEl.charactersOn.checked = saved?.on === true;
  characterEl.characterLeft.value = saved?.left ?? '';
  characterEl.characterRight.value = saved?.right ?? '';
  onCharactersChange = onChange;
  characterEl.charactersOn.addEventListener('change', charactersChanged);
  characterEl.charactersPlacement.addEventListener('change', charactersChanged);
  characterEl.characterLeft.addEventListener('input', charactersChanged);
  characterEl.characterRight.addEventListener('input', charactersChanged);
}

const isStacked = () => characterEl.charactersPlacement.value === 'stacked';

function charactersChanged() {
  showCharacterFields();
  onCharactersChange({
    on: characterEl.charactersOn.checked,
    left: characterEl.characterLeft.value,
    right: characterEl.characterRight.value,
    stacked: isStacked(),
  });
}

/** Shows the two boxes when the option is on, named after where their characters go. */
function showCharacterFields() {
  characterEl.charactersFields.hidden = !characterEl.charactersOn.checked;
  const [first, second] = isStacked() ? ['Upper', 'Lower'] : ['Left', 'Right'];
  characterEl.characterLeftLabel.textContent = `${first} character: looks and what they do`;
  characterEl.characterRightLabel.textContent = `${second} character: looks and what they do`;
}

/** Suggests "One above the other" while the words ask for such a pose and it isn't chosen. */
function showPlacementHint(scene) {
  const characters = charactersInUse();
  const suggest = !!characters && !characters.stacked
    && STACKED_POSE.test(`${scene}, ${characters.left}, ${characters.right}`.replace(ARM_WRESTLING, ''));
  characterEl.placementHint.hidden = !suggest;
  characterEl.placementHint.textContent = suggest
    ? 'In this pose one is above the other. Choose "One above the other" and put the upper one first, or they may swap looks.'
    : '';
}

/**
 * Says how the scene was read: who does what. When it has something only one of them can be doing,
 * without saying who, it asks. `shown`: a model in use gives each character their own actions.
 */
function showRolesHint(scene, { shown }) {
  const characters = shown ? charactersInUse() : null;
  characterEl.rolesHint.textContent = characters ? rolesHintText(scene, characters) : '';
  characterEl.rolesHint.hidden = !characterEl.rolesHint.textContent;
}

function rolesHintText(scene, characters) {
  const [first, second] = characters.stacked ? ['Upper', 'Lower'] : ['Left', 'Right'];
  const { shared, left, right } = assignActions(scene, characters);
  const read = [left && `${first}: ${left}.`, right && `${second}: ${right}.`].filter(Boolean).join(' ');
  if (read) return `From the scene, who does what: ${read}`;
  const action = oneSidedAction(shared);
  if (!action) return '';
  return `Who does the "${action}"? Take it out of the scene and write it in that character's box, `
    + 'or say it with their species: "the wolf gives the fox flowers".';
}

/** Shows or hides the option. `blends`: the provider can't keep the two fully apart. */
function refreshTwoCharacters({ shown, blends }) {
  characterEl.charactersBox.hidden = !shown;
  showCharacterFields();
  characterEl.charactersHint.textContent = blends
    ? "On Civitai the two can still share clothes or colors. Modal's furry models keep them apart."
    : 'The box above is the scene both share: keep looks and clothes out of it, and write what each one does '
      + 'in their own box. Side by side, Square and Landscape give them the most room; one above the other, Portrait does.';
}

/** What to draw: the two descriptions (either may be ''), or null when the option is off or hidden. */
function charactersInUse() {
  if (characterEl.charactersBox.hidden || !characterEl.charactersOn.checked) return null;
  return {
    left: characterEl.characterLeft.value.trim(),
    right: characterEl.characterRight.value.trim(),
    ...(isStacked() ? { stacked: true } : {}),
  };
}

/** Puts an image's or saved prompt's characters in the form; null just turns the option off. */
function fillCharacters(characters) {
  characterEl.charactersOn.checked = !!characters;
  if (characters) {
    characterEl.characterLeft.value = characters.left;
    characterEl.characterRight.value = characters.right;
    characterEl.charactersPlacement.value = characters.stacked ? 'stacked' : 'side';
  }
  charactersChanged();
}

/** Checks characters from storage or an imported file: { left, right, stacked? } with text in both, or null. */
function cleanCharacters(data) {
  const isText = text => typeof text === 'string' && text.trim() !== '';
  if (!isText(data?.left) || !isText(data?.right)) return null;
  return { left: data.left.trim(), right: data.right.trim(), ...(data.stacked === true ? { stacked: true } : {}) };
}

/* ------------------------------------------------------------------ */
/* What the models are sent                                            */
/* ------------------------------------------------------------------ */

const joinTags = parts => parts.filter(Boolean).join(', ');

/**
 * True when one character's head is probably far below the other's, so that the upper one could
 * be cut off (from above too): one is down low, or is patted on the head. Not when the user has
 * chosen a framing, nor with one above the other: there it moved the two apart.
 */
function needsWideFraming(scene, { left, right, stacked }) {
  const everything = `${scene}, ${left}, ${right}`;
  if (stacked || OWN_FRAMING.test(everything)) return false;
  return LOW_POSE.test(left) !== LOW_POSE.test(right) || REACHING_DOWN.test(everything);
}

/**
 * The prompt for a picture of two, for the model with these modelOptions():
 *   { prompt, characters, stacked }: `characters` is [left prompt, right prompt] for models that
 *   draw each part from its own prompt ([upper, lower] if `stacked`), and undefined for the others.
 * `qualityTags` and `styleText` may be ''. A camera angle can be asked for in the
 * scene (both characters) or, such as "in profile", in one character's description (see
 * camera-angle.js).
 */
function twoCharacterPrompt({ scene, characters, qualityTags, styleText, options }) {
  if (options.splitsPicture) {
    // "The wolf gives the fox flowers" only goes to the wolf: when both read it, either may do it.
    const split = splitScene(scene, characters);
    const framing = needsWideFraming(split.scene, split.characters) ? WIDE_FRAMING_TAGS : '';
    // Each half gets a full prompt of its own, scene and style included: with only the
    // character's description, test images were cropped closer and lost some of the scene.
    const half = text => joinTags([
      qualityTags, DUO_TAG, framing, angleWording(`${split.scene}, ${text}`, options), text, split.scene, styleText,
    ]);
    return {
      prompt: joinTags([qualityTags, framing, DUO_TAG, split.scene, styleText]),
      characters: [half(split.characters.left), half(split.characters.right)],
      stacked: characters.stacked === true,
    };
  }

  const { left, right } = characters;
  const framing = needsWideFraming(scene, characters) ? WIDE_FRAMING_TAGS : '';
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
      `The character ${characters.stacked ? 'on top' : 'on the left'}: ${left}`,
      `The character ${characters.stacked ? 'below' : 'on the right'}: ${right}`,
      styleText,
    ].filter(Boolean).join('. '),
  };
}

/** The scene and both characters in one line, for an image's caption. */
function describeScene(scene, characters) {
  if (!characters) return scene;
  const [first, second] = characters.stacked ? ['Upper', 'Lower'] : ['Left', 'Right'];
  return `${scene} · ${first}: ${characters.left} · ${second}: ${characters.right}`;
}
