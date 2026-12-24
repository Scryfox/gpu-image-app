/*
 * camera-angle.js: makes camera angles work, such as "in profile", "three-quarter view",
 * "from above", "worm's-eye view" and "dutch angle".
 *
 * Models have mostly seen characters turned towards the viewer, at eye level, so a few words
 * such as "in profile" or "bird's-eye view" at the end of a prompt often do little. When the
 * prompt asks for one of these angles, the app adds wording in front that each kind of model
 * follows. The wordings are the ones that did best in side-by-side test images.
 *
 * Use (app.js):
 *   angleWording(prompt, options)    // the text to add for a model, given its modelOptions();
 *                                    // { pair: true } when the prompt is about two characters
 *   cameraAnglesFor(prompt, options) // the CAMERA_ANGLES entries that text comes from
 *   cameraAnglesIn(prompt)           // all CAMERA_ANGLES entries the prompt asks for
 *
 * To add an angle, add an entry to CAMERA_ANGLES. Test its wording on every kind of model first:
 * the "Test models on Modal" workflow can compare several (see modal_service/README.md).
 */

'use strict';

/** Matches `words` only as a tag of their own, between commas: "wolf, from above, snow". */
const asOwnTag = words => new RegExp(`(?:^|,)[\\s(]*(?:${words})(?::[\\d.]+)?[\\s)]*(?=,|$)`, 'im');
/** Words that can come between "from" and "above" or "below". */
const HOW_FAR = '(?:(?:far|directly|straight|right|way|just|slightly) )?';
/** Matches "seen from above", "shot from directly below"…, but not "light from above". */
const seenFrom = side => new RegExp(
  `\\b(?:seen|viewed|shown|drawn|filmed|view|shot|looking (?:up|down)) from ${HOW_FAR}${side}\\b`, 'i');

/*
 * Sentences for the heights and the tilt. They fit scenes without characters too, and don't say
 * "camera": with "the camera is high above", Z-Image drew a camera hanging over a harbor.
 */
const LOW_VIEW = 'Extreme low-angle view, seen from the ground looking steeply up: whatever is lowest is large and '
  + 'close, and everything towers overhead, getting smaller towards the top';
const HIGH_VIEW = 'Extreme high-angle view, seen from high above looking steeply down: whatever is highest is large '
  + 'and close, and everything gets smaller towards the ground below';
const TILTED_VIEW = 'Strongly tilted view, a Dutch angle: the horizon runs diagonally across the picture, and '
  + 'everything upright leans to the same side';
/** The fields of an angle whose sentence is the same for one character, two or none. */
const sameSentence = text => ({ sentence: () => text, sentenceForPair: text });

/*
 * Each angle:
 *   kind:     what it settles: 'facing' (which way the character is turned), 'height' (of the
 *             camera) or 'tilt'. A prompt can ask for one of each: "low angle, in profile";
 *   name:     how the app's hint calls it;
 *   requests: ways of asking for it in a prompt;
 *   unless:   words that mean something else was asked for (optional);
 *   tagsFor(options):     for SDXL checkpoints: tags they know, with a weight that outvotes the
 *                         pull towards the viewer;
 *   sentence(edge):       for the other models, which follow plain sentences, most reliably at
 *                         the very start. `edge` is where the character faces: 'left' or 'right';
 *   sentenceForPair:      the same for characters turned to each other, who can't all face the
 *                         same edge.
 * Any of these can give '' when the models follow the user's own words as well or better.
 * Of each kind, the first angle that matches is used: three-quarter comes first because
 * "three-quarter profile view" also contains "profile view".
 */
const CAMERA_ANGLES = [
  {
    id: 'three-quarter',
    kind: 'facing',
    name: 'Three-quarter view',
    // "three-quarter", "three quarters", "3/4" or "¾", then a word for the angle, or as a tag of
    // its own (between commas). "Three-quarter shot" and "length" usually mean the framing (from
    // the knees up), so they don't count.
    requests: [
      /(?:\bthree[- ]quarters?|\b3[- ]quarters?|\b3\/4(?:s|ths)?|¾)[- ]+(?:(?:side|front|face|facial|profile)[- ])?(?:view|angle|profile|perspective|pose|turn|face)\b/i,
      /\bturned (?:in |to )?(?:three[- ]quarters?|3\/4|¾)/i,
      /(?:^|,)[\s(]*(?:in )?(?:three[- ]quarters?|3\/4|¾)(?::[\d.]+)?[\s)]*(?=,|$)/im,
    ],
    // A three-quarter view from behind shows no face, so the wording below would fight it.
    unless: /\b(?:from (?:behind|the back|the rear)|back view|rear view|(?:three[- ]quarters?|3\/4|¾)[- ](?:back|rear))\b/i,
    // Some models need tags of their own (threeQuarterTags in providers.js): "from side", which
    // the stiffest ones need, sends the others all the way to a profile.
    tagsFor: options => options.threeQuarterTags
      || '(three-quarter view, body turned to the side, head turned slightly, both eyes visible:1.3)',
    // Mentioning "a side view" here made photos come out as full profiles.
    sentence: edge => `Three-quarter view: the character is turned partly towards the ${edge} edge of the picture, `
      + 'not facing the viewer directly, and both eyes are clearly visible',
    sentenceForPair: 'Three-quarter view: each character is turned partly away from the viewer, '
      + 'and both eyes of each are clearly visible',
  },
  {
    id: 'profile',
    kind: 'facing',
    name: 'Profile shot',
    // "profile" and "from side" count alone only as a tag of their own (between commas), so
    // "profile picture", "low profile" and "light from the side" don't.
    requests: [
      /\b(?:in|side|full|left|right|strict)[- ]profile\b(?! (?:picture|photo|pic)\b)/i,
      /\bprofile (?:view|shot|portrait|of (?:a|an|the))\b/i,
      /\bside[- ]view\b|\b(?:seen|viewed|shown|drawn|view|shot) from (?:the |one )?side\b/i,
      /(?:^|,)[\s(]*(?:profile|from side)(?::[\d.]+)?[\s)]*(?=,|$)/im,
    ],
    tagsFor: () => '(side view, from side, profile:1.3)',
    sentence: edge => `Side view in strict profile: the character faces the ${edge} edge of the picture, `
      + 'so only one side of the face and one eye can be seen',
    sentenceForPair: 'Side view in strict profile: only one side of each face and one eye of each character can be seen',
  },
  {
    id: 'from-below',
    kind: 'height',
    name: 'View from below',
    // "worm's-eye view", "low angle", "seen from below", "from far below"…; not "low-angle light".
    requests: [
      /\b(?:worm|ant|frog)['’]?s?[- ]eye\b/i,
      /\blow[- ]angle\b(?! (?:sun|light))/i,
      seenFrom('below'),
      asOwnTag(`from ${HOW_FAR}below`),
    ],
    // The checkpoints follow these words very well as typed. With more weight, legs filled the
    // picture and hid the faces.
    tagsFor: () => '',
    ...sameSentence(LOW_VIEW),
  },
  {
    id: 'from-above',
    kind: 'height',
    name: 'View from above',
    // "bird's-eye view", "high angle", "overhead shot", "seen from above"…; not "light from above".
    requests: [
      /\bbird['’]?s?[- ]eye\b/i,
      /\bhigh[- ]angle\b(?! (?:sun|light))/i,
      /\b(?:overhead|top[- ]down) (?:view|shot|angle|perspective)\b/i,
      seenFrom('above'),
      asOwnTag(`from ${HOW_FAR}above`),
    ],
    // The furry models look down more steeply with a little weight. The 3D animation models need
    // none: with it, TUNIX 3D Pony drew the street without the character.
    tagsFor: options => (options.mode === 'furry' ? '(from above, high angle:1.2)' : ''),
    ...sameSentence(HIGH_VIEW),
  },
  {
    id: 'tilted',
    kind: 'tilt',
    name: 'Tilted view',
    requests: [
      /\bdutch[- ](?:angle|tilt)\b/i,
      /\b(?:tilted|canted) (?:camera|angle|shot|view|horizon)\b/i,
    ],
    // As typed: "tilted camera" with more weight made the checkpoints draw cameras.
    tagsFor: () => '',
    ...sameSentence(TILTED_VIEW),
  },
];

const FACING_RIGHT = /\b(?:facing|faces|looking|looks|turned)(?: to| towards?)?(?: the| his| her| their)? right\b|\bright[- ]profile\b/i;
const FACING_EACH_OTHER = /\b(?:each other|one another|face to face)\b/i;

/** The camera angles the prompt asks for (entries of CAMERA_ANGLES): at most one of each kind. */
function cameraAnglesIn(prompt) {
  const byKind = new Map();
  for (const angle of CAMERA_ANGLES) {
    if (!byKind.has(angle.kind) && angle.requests.some(pattern => pattern.test(prompt))) byKind.set(angle.kind, angle);
  }
  return [...byKind.values()].filter(angle => !angle.unless?.test(prompt));
}

/** What to add for one angle, for this model; '' if nothing is needed. */
function wordingFor(angle, prompt, options, pair) {
  // Video prompts stay as typed: a sentence like the ones above made realistic people turn into
  // cartoons in 3 of 4 test clips.
  if (options.mode === 'video') return '';
  if (options.isCheckpoint) return angle.tagsFor(options);
  if (pair) return angle.sentenceForPair;
  return angle.sentence(FACING_RIGHT.test(prompt) ? 'right' : 'left');
}

/** The camera angles in the prompt that wording is added for, with this model. */
function cameraAnglesFor(prompt, options) {
  return cameraAnglesIn(prompt).filter(angle => wordingFor(angle, prompt, options, false));
}

/** What to add before the user's words for this model; '' if nothing is needed. */
function angleWording(prompt, options, { pair = FACING_EACH_OTHER.test(prompt) } = {}) {
  return cameraAnglesIn(prompt)
    .map(angle => wordingFor(angle, prompt, options, pair))
    .filter(Boolean)
    .join(options.isCheckpoint ? ', ' : '. ');
}
