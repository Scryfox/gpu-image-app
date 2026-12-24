/*
 * who-does-what.js: finds in the scene who does what, for pictures of two characters.
 *
 * The furry models draw each character from their own prompt, and both prompts used to hold the
 * whole scene. With "the wolf stands next to the kneeling fox, garden" as the scene, both then read
 * "stands" and "kneeling", and either one could end up kneeling; in test images of a mouse
 * teaching a lion, the lion taught. Here the scene is taken apart, so that each action only goes to
 * the character who does it:
 *
 *   assignActions('the wolf gives the fox flowers, garden', { left: 'male wolf', right: 'female fox' })
 *   // { shared: 'garden', left: 'holding out flowers', right: 'looking at another' }
 *
 * It only knows simple English sentences. What it can't place stays shared by both, as before.
 *
 * Use:
 *   assignActions(scene, { left, right, stacked? })  // see above
 *   splitScene(scene, characters)                    // { scene, characters }: each action moved to its doer
 *   oneSidedAction(text)                             // 'giving' if someone must be the one doing it, or ''
 */

'use strict';

const SPECIES = new Set(('wolf fox vixen dog puppy hound husky corgi dalmatian shepherd coyote jackal hyena cat kitten kitty tiger '
  + 'tigress lion lioness leopard cheetah panther jaguar lynx bobcat cougar puma bear panda raccoon badger skunk otter ferret weasel '
  + 'rabbit bunny hare mouse rat hamster squirrel chipmunk beaver hedgehog bat deer doe stag buck moose elk antelope horse mare '
  + 'stallion zebra unicorn donkey cow bull ox goat sheep ram lamb pig boar elephant rhino hippo giraffe kangaroo koala sloth '
  + 'monkey ape gorilla bird eagle hawk falcon owl raven crow parrot penguin duck swan goose chicken rooster peacock dragon '
  + 'dragoness wyvern dinosaur raptor lizard gecko snake naga turtle crocodile alligator frog shark dolphin whale orca fish seal '
  + 'gryphon griffin phoenix kitsune werewolf protogen sergal kobold').split(' '));
/** Words before a character's name that don't name them: "a tall grey wolf". */
const NOT_NAMES = new Set(('a an the this that anthro furry anthropomorphic character solo adult young old older younger elderly big small '
  + 'little tall short large huge tiny slim fat chubby muscular strong cute handsome beautiful black white grey gray brown red orange '
  + 'yellow gold golden green blue purple pink silver dark light male female man woman boy girl guy lady and of').split(' '));
/** Used as names when only one of the two has that gender. */
const GENDER_NAMES = {
  male: ['male', 'man', 'boy', 'guy', 'he', 'him', 'his'],
  female: ['female', 'woman', 'girl', 'lady', 'she', 'her'],
};
const IS_MALE = /\b(?:male|man|boy|guy)\b/i;
const IS_FEMALE = /\b(?:female|woman|girl|lady)\b/i;

/** Things two do with each other, so both keep them: "the wolf dances with the fox". */
const DONE_TOGETHER = new RegExp("\\b(?:each other|together|both|danc(?:e|es|ing)|embrac(?:e|es|ing)|cuddl(?:e|es|ing)"
  + '|hug(?:s|ging)?(?!.*from behind)|kiss(?:es|ing)?(?!.*\\b(?:cheek|forehead|hand|nose)\\b)|high[- ]fiv(?:e|es|ing)'
  + '|fight(?:s|ing)?|wrestl(?:e|es|ing)|spar(?:s|ring)|hold(?:s|ing)? hands|shak(?:e|es|ing) hands|marry|marries|marrying)\\b', 'i');
/** Between the two names, these make it something they do together or just say where they are. */
const JOINED_BY = /\b(?:and|with|next to|beside|alongside|near|or)\s+(?:(?:a|an|the)\s+)?(?:[\w-]+\s+){0,3}$/i;
/** With one of these before "next to", it's what the first one does: "the wolf stands next to the fox". */
const POSED = /\b(?:stand|kneel|sit|lie|lay|crouch|squat|lean|bow)(?:s|ing|ting)?\b|\blying\b/i;
/** What can follow a species without being about a character: "a fox mask". */
const THING_NAMED_AFTER = /^[\s-]+(?:mask|costume|plush|plushie|toy|doll|ears?|tails?|statue|hat|hood|hoodie|onesie|kigurumi|print|logo|design|pattern|picture|tattoo|keychain|puppet|balloon|pelt|girl|boy|man|woman)\b/i;
/** Poses and moods that can stand right before a name, without "the": "kneeling fox, standing wolf". */
const STATES = new RegExp('^(?:standing|kneeling|sitting|seated|lying|crouching|squatting|leaning|bowing|crawling|sleeping|resting'
  + '|crying|sobbing|laughing|smiling|grinning|blushing|yawning|singing|dancing|waving|walking|running|jumping|praying'
  + '|sad|angry|scared|afraid|tired|sleepy|surprised|shocked|happy|shy|nervous|embarrassed|bored|proud|smug|worried|injured|wounded|sick)$', 'i');
/** Words in -ing that say something about the place, not about a character. */
const NOT_ACTIONS = /^(?:morning|evening|lightning|lighting|building|clearing|ceiling|wedding|spring|raining|snowing|storming|glowing|falling|burning)\b|^looking at (?:the )?(?:viewer|camera)/i;
/** An action or state without a name: "holding a flower", "surprised". Not "flying birds", which is about the birds. */
const NAMELESS_ACTION = /^[a-z]+ing(?:$|\s+(?:a|an|the|his|her|their|its|some|another|at|up|down|on|in|into|to|toward|towards|with|from|out|over|behind|around|for|away|softly|happily|sadly)\b)/i;
/** What a body does, without a verb: "arms crossed", "hands on cheeks", "open mouth", "smile". Not "hand in hand". */
const GESTURE = new RegExp('^(?!hands? in hand)(?:(?:one|both|crossed|raised|open|closed|half-closed|clenched|gentle|big|wide|shy|sad|happy|evil|slight)\\s+){0,2}'
  + '(?:(?:arms?|hands?|paws?|head|eyes?|ears?|tail|tongue|mouth|legs?|fists?|knees?|wings?)\\b|(?:smile|grin|frown|smirk|tears|blush)$)', 'i');
const continuesAction = clause => !NOT_ACTIONS.test(clause)
  && (NAMELESS_ACTION.test(clause) || STATES.test(clause) || GESTURE.test(clause));
const PREPOSITIONS = /^(?:in|on|at|with|by|for|from|to|of|behind|under|over|near|next|beside|between|against|around|toward|towards|and|both)$/i;

/** A place at the end of an action, which both need: "gives flowers in a garden". Not "on the cheek". */
const PLACE_AT_END = new RegExp('\\s((?:in|at|on|inside|outside|under|near)\\s+(?:a|an|the)\\s+'
  + '(?!(?:\\w+\\s+)?(?:head|face|cheek|forehead|nose|mouth|ear|neck|hand|arm|arms|back|shoulder|shoulders|lap|chest|leg|air|other)\\b)[^,]+)$', 'i');

/**
 * Actions one does to the other, in the words these models draw well: poses and things in hand.
 * With "taking a photo of another", nobody had a camera in 4 of 4 test images; with "holding a
 * camera" for one and "posing" for the other, the right one had it. The first entry that fits is
 * used. $1 is the first group of `action`; `other` is for the one it's done to.
 */
const KNOWN_ACTIONS = [
  { action: /^(?:giving|handing|offering|presenting|bringing) (?:another |him |her )?(?!.*\b(?:hug|kiss|massage|ride|bath|look|push|hand|five)\b)(.+?)(?: to (?:another|him|her))?$/i,
    doer: 'holding out $1', other: 'looking at another' },
  { action: /^(?:photographing|(?:taking|snapping) (?:a |some )?(?:photo|picture|selfie|photograph)s?).*$/i,
    doer: 'taking a photo, holding a camera', other: 'posing' },
  { action: /^(?:painting|drawing|sketching) (?:(?:a|the) (?:picture|portrait|painting|drawing|sketch) of )?(?:another|him|her)\b.*$/i,
    doer: 'painting on a canvas, holding a paintbrush', other: 'posing' },
  { action: /^teaching\b.*$/i,
    doer: 'teacher, standing, pointing at the blackboard', other: 'student, sitting at a desk, listening' },
  { action: /^feeding (?:another|him|her)\b(.*)$/i,
    doer: 'feeding another$1, holding a spoon', other: 'being fed, open mouth' },
  { action: /^(?:carrying|lifting) (?:another|him|her)\b(.*)$/i,
    doer: 'carrying another$1', other: 'being carried, arms around neck' },
  { action: /^(?:hugging|embracing) (?:another|him|her) from behind$/i,
    doer: 'hugging from behind, standing behind another', other: 'being hugged from behind' },
  { action: /^(?:comforting|consoling) (?:another|him|her)\b.*$/i,
    doer: 'comforting another, arm around another', other: 'being comforted, head down' },
  { action: /^(?:brushing|combing) (?:another's|his|her) (?:hair|fur|mane)\b.*$/i,
    doer: 'standing behind another, holding a hairbrush', other: 'sitting, having hair brushed' },
  { action: /^proposing\b.*$/i,
    doer: 'on one knee, holding out a ring box', other: 'standing, looking down at another' },
  // Someone kneeling next to someone: the other one stands, unless the user says otherwise.
  { action: /^(kneeling (?:down )?(?:next to|beside|by|in front of|before|behind|at) .*)$/i, doer: '$1', other: 'standing' },
  { action: /^(sitting (?:down )?(?:next to|beside|by|with) .*)$/i, doer: '$1', other: 'sitting' },
  { action: /^(?:patting (?:another's|his|her) head|giving (?:another|him|her) (?:a )?head ?pats?)$/i,
    doer: "hand on another's head", other: 'being patted on the head' },
];

/** Actions with one doer and one it's done to: the app asks who, if the words don't say. */
const ONE_SIDED = new RegExp('\\b(giving|gives|handing|hands (?:over|a|the|some)|offering|offers|feeding|feeds|carrying|carries|lifting|lifts'
  + '|teaching|teaches|proposing|proposes|proposal|photographing|taking (?:a )?(?:photo|picture)s?|brushing|massaging|comforting'
  + '|serving|serves|chasing|chases|tickling|tickles|pushing|pulling|kicking|punching|rescuing|bandaging|whispering|(?:hug|hugging) from behind'
  + '|headpat|head pat|patting|princess carry|piggy ?back|kneeling|kneels)\\b', 'i');

const escapeForRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordsOf = text => text.toLowerCase().match(/[\p{L}\d-]+/gu) ?? [];

/** The words that can stand for this character in the scene: "wolf", or a name such as "Max". */
function namesIn(description) {
  // The first words say who it is, up to their clothes: "Max, male wolf", "a grey wolf wearing …".
  const opening = description.split(',')[0].split(/\b(?:with|wearing|in|who|that|holding|has|is)\b/i)[0];
  const words = wordsOf(opening);
  // "wolf standing next to a fox": this one's names end where the pose begins.
  const pose = words.findIndex((word, i) => i > 0 && (STATES.test(word) || PREPOSITIONS.test(word) || /ing$/.test(word)) && word !== 'of');
  const species = wordsOf(description).find(word => SPECIES.has(word));
  return new Set([...words.slice(0, pose < 0 ? undefined : pose).filter(word => !NOT_NAMES.has(word)), ...(species ? [species] : [])]);
}

/** A pattern that finds this character in a sentence: [1] is what comes before, [2] the name, [3] its 's. */
function mentionPattern(own, other, places) {
  const otherNames = namesIn(other);
  const names = [...namesIn(own)].filter(name => !otherNames.has(name));
  for (const [gender, pattern, opposite] of [['male', IS_MALE, IS_FEMALE], ['female', IS_FEMALE, IS_MALE]]) {
    if (pattern.test(own) && !pattern.test(other) && opposite.test(other)) names.push(...GENDER_NAMES[gender]);
  }
  const place = places.flatMap(word => [`${word} (?:one|character)`, `(?:one|character) on (?:the )?${word}`]);
  // No lookbehind here: iPhones before iOS 16.4 don't know it.
  return new RegExp(`(^|[^\\p{L}\\d-])(${[...names.map(escapeForRegExp), ...place].join('|')})(['’]s)?(?![\\p{L}\\d-])`, 'iu');
}

/** The patterns that find the left and the right character. */
const patternsFor = ({ left, right, stacked }) => [
  mentionPattern(left, right, stacked ? ['upper', 'top'] : ['left']),
  mentionPattern(right, left, stacked ? ['lower', 'bottom'] : ['right']),
];

/** "gives" -> "giving", which is how the furry models' tags say it. Other words stay as they are. */
function toIng(verb) {
  const irregular = { is: '', are: '', has: 'having', does: 'doing', goes: 'going', lies: 'lying', ties: 'tying', dies: 'dying' };
  if (verb in irregular) return irregular[verb];
  if (!/[^s]s$/.test(verb) || /(?:us|is|as)$/.test(verb)) return verb;
  let stem = verb.slice(0, -1);
  if (/ies$/.test(verb)) stem = `${verb.slice(0, -3)}y`;
  else if (/(?:sh|ch|ss|x|zz)es$/.test(verb)) stem = verb.slice(0, -2);
  if (/ee$|ye$|oe$/.test(stem)) return `${stem}ing`;
  if (/e$/.test(stem)) return `${stem.slice(0, -1)}ing`;
  // One short vowel before the last letter doubles it: sit, hug, run. Not: rain, play, listen.
  if (/^[^aeiou]*[aeiou][bdgklmnprt]$/.test(stem)) return `${stem}${stem.at(-1)}ing`;
  return `${stem}ing`;
}

/** The action as the models know it: { doer, other }, with `other` '' if it isn't done to the other one. */
function inKnownWords(action, toTheOther) {
  const known = KNOWN_ACTIONS.find(entry => entry.action.test(action));
  if (!known || !toTheOther) return { doer: action, other: '' };
  return { doer: action.replace(known.action, known.doer), other: known.other };
}

/** Where a character is first named in the clause: { start, end, name, owns } (owns: "the wolf's"), or null. */
function firstMention(clause, pattern, from = 0) {
  const match = pattern.exec(clause.slice(from));
  if (!match) return null;
  const start = from + match.index + match[1].length;
  return { start, end: from + match.index + match[0].length, name: match[2], owns: !!match[3] || /^(?:his)$/i.test(match[2]) };
}

/** The poses and moods right before the mentioned name, "the crying wolf": taking out the name would lose them. */
function statesBefore(clause, mention) {
  if (!mention) return [];
  const [describing] = clause.slice(0, mention.start).match(/(?:[\w-]+\s+){0,3}$/);
  const words = wordsOf(describing);
  const fromArticle = words.slice(words.findLastIndex(word => /^(?:the|a|an|and|to|of)$/.test(word)) + 1);
  // In "looking sad next to the wolf", "sad" isn't the wolf's.
  return fromArticle.some(word => PREPOSITIONS.test(word)) ? [] : fromArticle.filter(word => STATES.test(word));
}

/** Whether only words such as "the tall grey" come before the name, so that it's who the clause is about. */
function startsWithName(clause, mention) {
  const before = wordsOf(clause.slice(0, mention.start));
  const startsWithVerb = (/ing$/.test(before[0] ?? '') && !STATES.test(before[0])) || (before.length > 1 && /^(?:the|a|an)$/.test(before.at(-1)));
  return before.length <= 4 && !startsWithVerb && !before.some(word => PREPOSITIONS.test(word));
}

/** The scene in clauses, one action each: split at commas and "while", and at "and"/"as" before a new doer. */
function clausesOf(typedScene, patterns) {
  // "next to the fox, who is kneeling" -> "next to the fox, fox is kneeling"
  const scene = patterns.reduce((text, pattern) => text.replace(
    new RegExp(`${pattern.source},?\\s+(?:who|that|which)(?:['’]s|\\s+(?=is\\b|[a-z]+s\\b))`, 'giu'), '$1$2, $2 '), typedScene);
  const clauses = [];
  for (const part of scene.split(/\s*[,;.\n]\s*|\s+(?:while|whereas)\s+/i)) {
    let rest = part.trim();
    for (const { 0: word, index } of [...rest.matchAll(/\s+(?:and(?: then)?|as|but)\s+/gi)].reverse()) {
      const [head, tail] = [rest.slice(0, index), rest.slice(index + word.length)];
      const saysSomething = (text, mention) => wordsOf(text.slice(mention.end)).length || statesBefore(text, mention).length;
      const newDoer = patterns.map(pattern => firstMention(tail, pattern)).filter(Boolean)
        .some(mention => startsWithName(tail, mention) && saysSomething(tail, mention));
      // "the wolf and the fox dance" has one action: nothing is said yet before the "and".
      const saidSomething = patterns.map(pattern => firstMention(head, pattern)).filter(Boolean)
        .some(mention => saysSomething(head, mention));
      if (!newDoer || !saidSomething) continue;
      clauses.push(tail);
      rest = head;
    }
    clauses.push(rest);
  }
  // Cut off from the end above, so an "and" part can come before its beginning: put them back in order.
  return clauses.filter(Boolean).sort((a, b) => scene.indexOf(a) - scene.indexOf(b));
}

/** "the wolf gives the fox flowers", done by the wolf -> "giving another flowers". */
function asAction(clause, doer, otherPattern) {
  let text = clause;
  if (doer && !doer.owns) {
    text = clause.slice(doer.end).trim().replace(/^(?:is|are)\s+/i, '');
    text = text.replace(/^[a-z]+/i, verb => toIng(verb.toLowerCase()));
    // "…and holds an umbrella": a verb too, unlike "flowers and chocolates".
    text = text.replace(/ and ([a-z]+s)(?= (?:a|an|the|his|her|their|its|another|him)\b)/gi, (_, verb) => ` and ${toIng(verb.toLowerCase())}`);
    text = text.replace(/ and (smiles|laughs|cries|waves|blushes|sleeps|sings|dances|looks|stands|kneels|sits)\b/gi, (_, verb) => ` and ${toIng(verb.toLowerCase())}`);
  }
  return withoutTheOther(text, otherPattern).trim();
}

/** "standing next to the kneeling fox" -> "standing next to another": their name would draw a second one here. */
function withoutTheOther(text, otherPattern) {
  const other = firstMention(text, otherPattern);
  if (!other || Object.values(GENDER_NAMES).flat().includes(other.name.toLowerCase())) return text;
  if (THING_NAMED_AFTER.test(text.slice(other.end))) return text; // "a fox mask"
  // Take out "the tall kneeling" too, or "kneeling" in "next to kneeling fox".
  const before = text.slice(0, other.start).match(/\S+\s*|^\s+/g) ?? [];
  const article = before.findLastIndex(word => /^(?:the|a|an)\s$/i.test(word));
  let end = before.length;
  const isDescribing = word => !/[,;.:]/.test(word) && !PREPOSITIONS.test(word.trim()) && !SPECIES.has(word.trim().toLowerCase())
    && (!/ing\s$/i.test(word) || STATES.test(word.trim()));
  if (article >= 0 && before.length - article <= 4 && before.slice(article).every(isDescribing)) end = article;
  while (end > 0 && STATES.test(before[end - 1].trim())) end -= 1;
  return `${before.slice(0, end).join('')}another${other.owns ? "'s" : ''}${text.slice(other.end)}`;
}

/** A pose the user has given a character themselves. KNOWN_ACTIONS then mustn't add another one. */
const OWN_POSE = /\b(?:standing|sitting|seated|kneeling|on one knee|lying|crouching|squatting|leaning|walking|running)\b/i;
const POSE_FROM_TABLE = /^(?:standing|sitting(?: at a desk)?)$/;

/**
 * Takes the scene apart: `shared` is what both characters read, `left` and `right` what only that
 * one does ('' if nothing). All of it stays in `shared` when the scene doesn't say who does what.
 */
function assignActions(scene, { left, right, stacked }) {
  const patterns = patternsFor({ left, right, stacked });
  const shared = [];
  const actions = [[], []]; // as the user says it
  const added = [[], []]; // in the words of KNOWN_ACTIONS
  let lastDoer = -1; // whose action the clause before this one was, if anyone's
  for (const clause of clausesOf(scene, patterns)) {
    const mentions = patterns.map(pattern => firstMention(clause, pattern));
    const [first, second] = [0, 1].filter(i => mentions[i]).sort((a, b) => mentions[a].start - mentions[b].start);
    let doer = -1;
    if (first !== undefined && startsWithName(clause, mentions[first])) {
      doer = first;
    } else if (first !== undefined && second === undefined && /^\w+ing\b/i.test(clause)) {
      doer = 1 - first; // "hugging the fox from behind": the other one does it
    }
    const between = second === undefined ? '' : clause.slice(mentions[first].end, mentions[second].start);
    const joined = JOINED_BY.test(between) && !POSED.test(between.replace(/\w+\s*$/, ''));
    if (doer < 0 && first === undefined && lastDoer >= 0 && continuesAction(clause) && !DONE_TOGETHER.test(clause)) {
      actions[lastDoer].push(clause); // "the wolf is kneeling, holding a flower"
      continue;
    }
    if (doer < 0 || joined || DONE_TOGETHER.test(clause)) {
      shared.push(clause);
      lastDoer = -1;
      continue;
    }
    lastDoer = doer;
    // Both are in the same place, even if the sentence only says it of one.
    const place = clause.match(PLACE_AT_END)?.[1];
    const placeIsShared = place && !patterns.some(pattern => pattern.test(place));
    if (placeIsShared) shared.push(place);
    const ownWords = placeIsShared ? clause.slice(0, clause.length - place.length).trim() : clause;
    const action = asAction(ownWords, doer === first ? mentions[doer] : null, patterns[1 - doer]);
    const { doer: does, other } = inKnownWords(action, !!mentions[1 - doer]);
    (does === action ? actions : added)[doer].push(does);
    added[1 - doer].push(other);
    patterns.forEach((_, i) => actions[i].push(...statesBefore(clause, mentions[i])));
  }
  const [leftActions, rightActions] = [left, right].map((looks, i) => {
    const said = actions[i].filter(Boolean);
    const hasPose = OWN_POSE.test(`${looks}, ${said.join(', ')}`);
    const extra = added[i].join(', ').split(', ').filter(part => part && !(hasPose && POSE_FROM_TABLE.test(part)));
    return [...new Set([...extra, ...said])].join(', ');
  });
  return { shared: shared.join(', '), left: leftActions, right: rightActions };
}

/**
 * Moves what each one does from the scene to their own description:
 *   { scene, characters: { left, right, stacked? } }, which is what each character's prompt is made of.
 */
function splitScene(scene, characters) {
  const { shared, left, right } = assignActions(scene, characters);
  // "standing next to the kneeling fox" in the wolf's own box: the fox is the one who kneels.
  const toRight = patternsFor(characters)[1];
  const toLeft = patternsFor(characters)[0];
  const describe = (own, otherPattern, theirs, theirPattern, action) => {
    const said = firstMention(theirs, theirPattern);
    const states = OWN_POSE.test(own) ? [] : statesBefore(theirs, said);
    return [withoutTheOther(own, otherPattern), ...states, action].filter(Boolean).join(', ');
  };
  return {
    scene: shared,
    characters: {
      ...characters,
      left: describe(characters.left, toRight, characters.right, toLeft, left),
      right: describe(characters.right, toLeft, characters.left, toRight, right),
    },
  };
}

/** An action in the text that one does to the other ("giving"), or ''. */
function oneSidedAction(text) {
  return DONE_TOGETHER.test(text) ? '' : (text.match(ONE_SIDED)?.[1].toLowerCase() ?? '');
}
