/*
 * camera-angle.js: makes "in profile" and "three-quarter view" work.
 *
 * Models have mostly seen characters turned towards the viewer, so a few words such as "in
 * profile" or "three-quarter view" at the end of a prompt often do little. When the prompt asks
 * for one of these angles, the app adds wording in front that each kind of model follows. The
 * wordings are the ones that did best in side-by-side test images.
 *
 * Use (app.js):
 *   cameraAngleIn(prompt)          // the CAMERA_ANGLES entry the prompt asks for, or null
 *   angleWording(prompt, options)  // the text to add for a model, given its modelOptions();
 *                                  // { pair: true } when the prompt is about two characters
 *
 * To add an angle, add an entry to CAMERA_ANGLES. Test its wording on every kind of model first:
 * the "Test models on Modal" workflow can compare several (see modal_service/README.md).
 */

'use strict';

/*
 * Each angle:
 *   name:     how the app's hint calls it;
 *   requests: ways of asking for it in a prompt;
 *   unless:   words that mean something else was asked for (optional);
 *   tagsFor(options):     for SDXL checkpoints: tags they know, with a weight that outvotes the
 *                         pull towards the viewer;
 *   sentence(edge):       for the other models, which follow plain sentences, most reliably at
 *                         the very start. `edge` is where the character faces: 'left' or 'right';
 *   sentenceForPair:      the same for characters turned to each other, who can't all face the
 *                         same edge.
 * The first angle that matches is used: three-quarter comes first because "three-quarter
 * profile view" also contains "profile view".
 */
const CAMERA_ANGLES = [
  {
    id: 'three-quarter',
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
];

const FACING_RIGHT = /\b(?:facing|faces|looking|looks|turned)(?: to| towards?)?(?: the| his| her| their)? right\b|\bright[- ]profile\b/i;
const FACING_EACH_OTHER = /\b(?:each other|one another|face to face)\b/i;

/** The camera angle the prompt asks for (an entry of CAMERA_ANGLES), or null. */
function cameraAngleIn(prompt) {
  const angle = CAMERA_ANGLES.find(({ requests }) => requests.some(pattern => pattern.test(prompt)));
  return angle && !angle.unless?.test(prompt) ? angle : null;
}

/** What to add before the user's words for this model; '' if nothing is needed. */
function angleWording(prompt, options, { pair = FACING_EACH_OTHER.test(prompt) } = {}) {
  const angle = cameraAngleIn(prompt);
  if (!angle) return '';
  // Video prompts stay as typed: a sentence like the ones above made realistic people turn into
  // cartoons in 3 of 4 test clips.
  if (options.mode === 'video') return '';
  if (options.isCheckpoint) return angle.tagsFor(options);
  if (pair) return angle.sentenceForPair;
  return angle.sentence(FACING_RIGHT.test(prompt) ? 'right' : 'left');
}
