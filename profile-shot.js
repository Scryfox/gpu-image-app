/*
 * profile-shot.js: makes "in profile" work.
 *
 * Models have mostly seen characters turned towards the viewer, so a couple of words such as
 * "in profile" at the end of a prompt often give a three-quarter view. When the prompt asks for
 * a profile, the app adds wording in front that each kind of model follows. These wordings are
 * the ones that did best in side-by-side test images.
 *
 * Use (app.js):
 *   asksForProfile(prompt)           // true if the prompt asks for a side view of a character
 *   profileWording(prompt, options)  // the text to add for a model, given its modelOptions()
 */

'use strict';

/*
 * Ways of asking for a profile. "profile" and "from side" count alone only as a tag of their
 * own (between commas), so "profile picture", "low profile" and "light from the side" don't.
 */
const PROFILE_REQUESTS = [
  /\b(?:in|side|full|left|right|strict)[- ]profile\b(?! (?:picture|photo|pic)\b)/i,
  /\bprofile (?:view|shot|portrait|of (?:a|an|the))\b/i,
  /\bside[- ]view\b|\b(?:seen|viewed|shown|drawn|view|shot) from (?:the |one )?side\b/i,
  /(?:^|,)[\s(]*(?:profile|from side)(?::[\d.]+)?[\s)]*(?=,|$)/im,
];

const FACING_RIGHT = /\b(?:facing|faces|looking|looks|turned)(?: to| towards?)?(?: the| his| her| their)? right\b|\bright[- ]profile\b/i;
/** Characters turned to each other can't all face the same edge of the picture. */
const FACING_EACH_OTHER = /\b(?:each other|one another|face to face)\b/i;

/** For SDXL checkpoints: tags they know, with a weight that outvotes the pull to the viewer. */
const PROFILE_TAGS = '(side view, from side, profile:1.3)';

/** True if the prompt asks for a character to be shown from the side. */
function asksForProfile(prompt) {
  return PROFILE_REQUESTS.some(pattern => pattern.test(prompt));
}

/** What to add before the user's words for this model; '' if nothing is needed. */
function profileWording(prompt, options) {
  if (!asksForProfile(prompt)) return '';
  // Video models follow "in profile" as it is, and the sentence below made realistic people
  // turn into cartoons in 3 of 4 test clips.
  if (options.mode === 'video') return '';
  if (options.isCheckpoint) return PROFILE_TAGS;
  // The other models follow plain sentences, most reliably at the very start of the prompt.
  if (FACING_EACH_OTHER.test(prompt)) {
    return 'Side view in strict profile: only one side of each face and one eye of each character can be seen';
  }
  const edge = FACING_RIGHT.test(prompt) ? 'right' : 'left';
  return `Side view in strict profile: the character faces the ${edge} edge of the picture, `
    + 'so only one side of the face and one eye can be seen';
}
