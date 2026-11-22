'use strict';

/**
 * The vocabulary of ordinary English UI, error and account messages: the ONE
 * list that decides whether a quoted value under a message-named, token-named
 * slot (`InvalidProviderToken: "the provider token is too old"`) is a sentence
 * for a person rather than a credential (src/modules/secrets.js).
 *
 * The test is inverted on purpose. Four rounds of "does any run look like a key"
 * each left a class open (joined runs, symbols, non-ASCII, pronounceable
 * generated passwords). A value is prose only when EVERY token of it is
 * positively known to be an ordinary message word, so what is not listed fires.
 *
 * Built by hand from: function words, pronouns and auxiliaries; common verbs
 * (base form: `isKnownWord` adds -s, -es, -ed, -d, -ing and -ly by a strict
 * suffix rule on a listed stem); the auth, account, session, network, form and
 * file domain; and the message strings of this repository's own source and of
 * the twenty first-scan repositories the rule was measured on (their English
 * messages were read and their ordinary words added; no package is imported).
 *
 * It deliberately holds NO concrete nouns a passphrase generator draws on
 * (animals, food, objects, colours, places, personal names) and no rare words:
 * `correct horse battery staple` must not read as a message. A secret that is
 * itself a sentence of the words below is the one limit, stated in secrets.js.
 * Messages in other languages, with product names or unusual words, are not
 * recognised and keep being reported: a false alarm is the accepted cost.
 */

const WORDS = `
a an the and or but nor so yet if then than that this these those there here where when while whether which who whom whose what why how
i me my mine we us our ours you your yours he him his she her hers it its they them their theirs one ones someone anyone everyone no-one nobody
somebody anybody everybody something anything everything nothing somewhere anywhere everywhere nowhere myself yourself himself herself itself ourselves
yourselves themselves each every either neither both all any some none more most less least much many few several other another such same own only
very too also just still already even ever never always often sometimes usually soon now then again once twice later earlier before after during until
since while about above across against along among around at behind below beneath beside between beyond by down for from in inside into near of off on
onto out outside over past per through throughout to toward towards under underneath up upon with within without via
is are was were be been being am do does did done doing have has had having will would shall should can could may might must ought need needs dare
not no yes ok okay please thanks thank sorry hello hi hey welcome oops whoops error warning notice info
don't doesn't didn't can't cannot couldn't won't wouldn't shouldn't isn't aren't wasn't weren't haven't hasn't hadn't mustn't needn't let's
it's that's there's here's what's who's i'm i'll i've i'd you're you'll you've you'd we're we'll we've we'd they're they'll they've they'd he's she's
one two three four five six seven eight nine ten first second third last next previous final few couple half whole
zero hundred thousand million
get got gets getting give gave given gives giving go goes went gone going make makes made making take takes took taken taking come comes came coming
see sees saw seen seeing know knows knew known knowing think thinks thought want wants use uses used using find finds found finding tell tells told
ask asks asked asking work works worked working try tries tried trying leave leaves left call calls called calling keep keeps kept put puts set sets
let lets run runs ran running show shows showed shown turn turns move moves hold holds bring brings begin begins began start starts started starting
stop stops stopped help helps helped seem seems look looks looked feel feels felt become becomes became mean means meant allow allows allowed
add adds added remove removes removed delete deletes deleted create creates created update updates updated change changes changed choose chooses chose
check checks checked confirm confirms confirmed verify verifies verified enter enters entered type types typed click clicks clicked select selects
selected open opens opened close closes closed save saves saved send sends sent receive receives received read reads write writes wrote written
load loads loaded upload uploads uploaded download downloads downloaded copy copies copied paste pastes pasted share shares shared follow follows followed
visit visits visited reload reloads refresh refreshes refreshed retry retries reset resets restart restarts restore restores restored sign signs signed
signing log logs logged logging login logout register registers registered join joins joined invite invites invited accept accepts accepted decline
declines declined reject rejects rejected approve approves approved deny denies denied block blocks blocked grant grants granted revoke revokes
revoked renew renews renewed expire expires expired expiring issue issues issued generate generates generated provide provides provided supply
supplies supplied pass passes passed fail fails failed failing succeed succeeds succeeded complete completes completed finish finishes finished
cancel cancels cancelled canceled continue continues continued return returns returned reach reaches reached connect connects connected disconnect
disconnects disconnected authenticate authenticates authenticated authorize authorizes authorized authorise authorised identify identifies identified
match matches matched require requires required support supports supported contact contacts contacted report reports reported wait waits waited
contain contains contained include includes included exist exists existed apply applies applied process processes processed handle handles handled
request requests requested respond responds responded reply replies replied answer answers answered submit submits submitted fill fills filled
review reviews reviewed pick picks picked mark marks marked sort sorts sorted search searches searched view views viewed edit edits edited
remember remembers remembered forget forgets forgot forgotten lose loses lost belong belongs belonged
good bad new old long short big small large high low full empty free busy ready available unavailable possible impossible able unable sure certain
right wrong correct incorrect true false real fake valid invalid expired missing required optional necessary wrong different same similar
simple easy hard difficult fine safe unsafe secure insecure private public personal general common special specific recent current
active inactive enabled disabled online offline temporary permanent default custom automatic manual successful unsuccessful
correctly incorrectly properly successfully recently currently automatically manually immediately shortly now soon
unknown unexpected unsupported unauthorized unauthorised forbidden restricted allowed denied limited exceeded reached
malformed broken damaged corrupted outdated stale old older newer newest latest earlier
token tokens session sessions password passwords passcode passcodes pin code codes key keys secret secrets credential credentials cookie cookies
account accounts user users username usernames admin admins administrator administrators owner owners member members team teams group groups
role roles permission permissions access authorization authorisation authentication identity email emails address addresses name names phone number
numbers link links url urls page pages site website sites app apps application applications service services server servers client clients
browser browsers device devices network connection connections internet host hosts domain domains port ports api apis endpoint endpoints
header headers body data information details detail message messages text content file files folder folders document documents record records
field fields form forms button buttons option options setting settings preference preferences profile profiles
request response responses result results status state version versions release releases update updates change changes
time times date dates day days hour hours minute minutes second seconds week weeks month months year years today tomorrow yesterday moment while
limit limits quota rate attempts attempt tries try retry
login signin signup logout sign-in sign-up log-in log-out re-enter re-try
problem problems issue issues reason reasons cause causes failure failures success mistake mistakes bug
way ways step steps thing things part parts item items list lists type kind sort case cases point
clock box zone
home dashboard menu screen window tab tabs
provider providers platform platforms
payment payments plan plans billing subscription subscriptions
one new
person people customer customers visitor visitors
check checking
sign
value values
id ids
copy
you
mobile web
the
`;


// Second block: connectives, common adjectives, nouns and verbs of everyday messages (read from the
// first-scan repositories' English messages and this repository's own; ordinary words only).
const MORE = `
template templates agreement tag tags import imports participant participants availability scan scans scanned scanning mail as because though although whenever however otherwise therefore anymore maybe perhaps else instead unless except despite according regarding like
enough quite rather almost nearly really actually simply exactly directly mostly mainly further furthermore besides together apart away back forward
ahead along alone otherwise elsewhere meanwhile hereby thus hence whereas whatever whichever whoever wherever
manage manages managed managing occur occurs occurred occurring encounter encounters encountered encountering specify specifies specified specifying
configure configures configured configuration configurations notification notifications notify notifies notified event events action actions range ranges
instance instances property properties verification verifications database databases repository repositories resource resources source sources
format formats formatted setup security store stores stored retrieve retrieves retrieved undone undo undoing enable enables enabled disable disables
disabled external internal hostname display displays displayed order orders ordered purchase purchases purchased fetch fetches fetched assign assigns
assigned title titles section sections invitation invitations system systems integration integrations note notes preview previews tracking confirmation
confirmations backup backups pending control controls controlled location locations understand understands understood appear appears appeared
instruction instructions offer offers offered install installs installed installation context contexts remain remains remained method methods panel
comment comments deletion terms entry entries feedback question questions command commands omit omitted higher usage perform performs performed
project projects prompt prompts reference references present presents presented schedule schedules scheduled improve improves improved input inputs due
subject subjects place places placed route routes environment environments registration archived archive together resolve resolves resolved raised
raise duration tools tool size sizes count counts counted creation prevent prevents prevented local destination skip skips skipped history agent
agents strict say says said clear clears cleared separated separate relevant protected protect protects ignore ignores ignored original duplicate
duplicates replace replaces replaced future organisation organisations organization organizations card cards term channel channels approval hidden
trigger triggers triggered directory directories editor exactly plus delivered deliver delivers delivery
ability about accessible account accurate across activity additional additionally advice affect affects affected after agree agrees agreed
allow alternative amount amounts annual another anymore appropriate area areas argument arguments around arrive arrives arrived article associated
assume assumes assumed attached attach attaches attachment attachments attempt attempted attempting audit author authors available average avoid avoids
avoided aware background balance base based basic basis become before begin behalf being believe belongs benefit benefits best better beyond bill
billing bit blank blocked board both bottom brand break breaks broken browse browsing build builds built bulk business busy button buy
calendar called cancel capacity care careful carefully carry case cases category categories cause caused certificate change charge charges chat
check choice choices circumstances claim claims class clean clear clearly click closed code collect collection column columns combination combine
comes comfortable commit common community company compare compatible complete completely complex compliance component components condition conditions
configure confirm conflict consent consider considered consistent constraint contain content continue contract contribute convenient conversation
convert correct cost costs could count country course cover covered create credit current currently customer data database date deadline deal decide
decision deep define defined delay deliver demand depend depends deploy deployment describe described description design designed desired detail
detailed detect detected determine develop developer developers development difference different digital direct direction disable discard discover
discussion display distinct divide document does domain double down draft drop due duplicate duration during each earlier easily easy edge education
effect effective effort either elsewhere email embedded emergency empty enable encrypted encryption end ended engine enough ensure enter entire entirely
entry equal error errors especially essential establish estimate even event ever every exact example examples exceed exceeded exceeds excellent exception
exchange exclude execute exist existing expect expected expensive experience experiencing expert explain explained explicit export express extend
extension extra extremely face fact factor fall familiar fast faster feature features fee feedback few fewer field figure filter final finally
financial fine firm fit fix fixed flag flexible flow focus follow following force foreign form formal former forward found frequently friend friends
front full fully function functions fund further future gap gather general generally generate generated generic given global goal goals good
government grant great group growth guarantee guess guide guidelines handle happen happened happens hard hardware head health hear heavy help helpful
hidden hide high highest highly history hit hold hole home honest hope hosted hosting however human idea ideal identify ignore image images immediate
impact implement implemented important improve include included including income incorrect increase increased indeed independent indicate indicates
individual industry inform information initial initially injury inner input insert inside insight install instant instead insufficient intend
intended interact interest interested interface internal international interval introduce invalid invoice involve involved issue item items itself
join journey keep kind knowledge known label labels lack language languages large largest last late later latest launch layer lead leader learn
learned least leave legal length less lesson let letter level library license licence life light likely limit limited line lines link linked list
listed little live loaded loading local locate locked long longer look lost lot low lower machine main maintain major make manage manager many map
margin market match matches material matter maximum may meaning measure media medium meet meeting member memory mention menu merge message met
method middle might mind minimum minor minute mismatch missing mistake mix mobile mode model modern modify module monitor month monthly more most
move movement multiple must name namely native natural nearby necessary need needed negative network never new next nobody normal normally note
nothing notice noticed notified number numeric object objective obtain obvious occasion occur offer office official often once online only open
operate operation operations opinion opportunity option optional order ordinary organization original other otherwise outcome output outside overall
overview owner package page paid pair panel parameter parent part partial partially particular parties partner parts party pass passed passing past
path pattern pause payment people per percent perfect perform performance perhaps period permanent permission permit person personal phase phone
phrase physical pick piece place plain plan planned platform play please plus point policy poor popular portal position positive possible post
potential power practical practice prefer preferred prepare prepared presence present preserve press pressure pretty prevent previous previously
price primary principle print prior priority privacy private problem procedure proceed process produce product production professional profile
program progress project promise proper properly property propose protect protocol prove provide provided provider public publish published pull
purchase purpose push put quality quantity quarter query question quick quickly quite quote random range rare rate rather raw reach read reading
ready real reality realize really reason reasonable receive recent recently recipient recognize recommend recommended record recover recovery reduce
refer reference reflect refresh refuse regard regardless region register regular regularly related relation relationship relative release relevant
reliable remain remaining remember remote remove repeat replace reply report represent request require required requirement requirements research
reserve reset resolve resource respect respond response responsible rest restore restrict restricted restriction result results retain retrieve
return reuse reveal review revise right rights risk role roll room root round route routine row rule rules run safe safely safety same save say
scale schedule scheme scope screen script search season second secondary section secure security see seek seem select selected selection self
send senior sense sensitive sent separate sequence series serious serve server service session set settle several severe shall shape share
shared sharing sheet shift short shortly should show shown side sign signal signature significant silent similar simple simply since single site
situation size skill slight slightly slow small smart social software solid solution solve some soon sorry sort sound source space speak special
specific specifically specify speed spend split spot spread stable staff stage standard start started state statement static status stay step
still stop storage store strategy stream strength strict strong structure student study style subject submit submitted substantial succeed
success successful successfully such sudden suddenly suffer sufficient suggest suggestion suitable sum summary supply support sure surface
surprise survey suspect switch symbol system table take taken target task team technical technology temporary tend term terms test text than
thank theme then theory there therefore thing think third those though thought threat three threshold through throughout tight time timeout
timestamp tiny tip title today together token tomorrow tool top topic total touch toward track trade traffic train transfer transform
transition translate transmit travel treat trend trial trigger trouble true trust truth try turn type typical typically ultimately unable
under understand unexpected unfortunately unique unit unknown unless unlike unlikely until unusual update upgrade upload upper upon urgent
usage use used useful user usual usually valid validate validation value values variable variety various vary vendor verify version via
view violation virtual visible visit visual vital wait walk want warn warning way weak weekly weight welcome well whatever whenever whether
which while whole whom whose wide widely will willing window wish within without wonder word work worked worker working workflow world worry
worth would write written wrong year yearly yet zone
`;

// Contractions and the one-word forms above are written out; these closed sets
// are the only affixes the strict rule below strips.
const WORD_SET = new Set(`${WORDS} ${MORE}`.split(/\s+/).filter(Boolean));

const SUFFIXES = ['s', 'es', 'ed', 'd', 'ing', 'ly'];

/**
 * Is `lower` (ASCII letters only, already lower-cased) an ordinary message
 * word? Listed, or a listed stem of at least three letters plus one of -s, -es,
 * -ed, -d, -ing, -ly (with the dropped `e` or the doubled consonant restored).
 * @param {string} lower
 * @returns {boolean}
 */
function isKnownWord(lower) {
  if (WORD_SET.has(lower)) return true;
  for (const suf of SUFFIXES) {
    if (!lower.endsWith(suf) || lower.length - suf.length < 3) continue;
    const stem = lower.slice(0, lower.length - suf.length);
    if (WORD_SET.has(stem) || WORD_SET.has(`${stem}e`)) return true;
    if ((suf === 'ed' || suf === 'ing') && /(.)\1$/.test(stem) && WORD_SET.has(stem.slice(0, -1))) return true;
    if (suf === 'ly' && stem.endsWith('i') && WORD_SET.has(`${stem.slice(0, -1)}y`)) return true;
    if (suf === 'es' && stem.endsWith('i') && WORD_SET.has(`${stem.slice(0, -1)}y`)) return true;
    if (suf === 'ed' && stem.endsWith('i') && WORD_SET.has(`${stem.slice(0, -1)}y`)) return true;
  }
  return false;
}

// Function words: a sentence for a person carries them at a real rate; a word list does not.
const FUNCTION_WORDS = new Set(('the a an is are was were be been to of and or but not no do does did your you we it its this that these those '
  + 'for in on at by with from as if so than then too use used please check must should can could will would has have had may might '
  + 'into out up over under before after again once here there when where which who what why how all any each other more most').split(' '));

const MIN_TOKENS = 3;
const FUNCTION_QUARTER = 4;
const PREFIXES = new Set(['re', 'un', 'non', 'pre', 'e', 'co', 'sub', 'multi', 'self', 'two', 'one', 'log', 'sign']);
const EDGE_TRAIL = /[.,!?;:'"()[\]…“”‘’«»]+$/;
const EDGE_LEAD = /^[.,!?;:'"()[\]…“”‘’«»]+/;
// A symbol on its own carries no key material.
const LONE_SYMBOLS = new Set(['/', '&', '-', '–', '—', '•', '+', '|']);
// A file extension from this closed list ("the .p8 key"): it cannot hide entropy.
const EXTENSION_TOKEN = /^\.(?:p8|p12|pem|pfx|key|crt|cer|json|env)$/;
// An interpolation placeholder is a slot for text, not text: `{name}`, `${name}`, `{{name}}`, `%s`, `%d`, `:name`, `{0}`.
// The name is letters only and must itself be an ordinary word.
const PLACEHOLDER = /^(?:\$?\{([A-Za-z]{1,24})\}|\{\{([A-Za-z]{1,24})\}\}|:([A-Za-z]{1,24})|%[sd]|\{\d{1,2}\})$/;
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const WORD_SHAPE = /^(?:[A-Z]?[a-z]+|[A-Z]+)$/;

function wordOk(part) {
  return WORD_SHAPE.test(part) && isKnownWord(part.toLowerCase());
}

/** `don't`, `user's`, `sign-in`, `re-enter`: letters only, one apostrophe or one hyphen, both sides known. */
function joinedWordOk(token) {
  const lower = token.toLowerCase().replace(/’/g, "'");
  if (WORD_SET.has(lower)) return true;
  const poss = /^([a-z]+)'s$/.exec(lower);
  if (poss) return wordOk(poss[1]);
  const hy = /^([A-Za-z]+)-([A-Za-z]+)$/.exec(token);
  if (hy) return [hy[1], hy[2]].every((x) => PREFIXES.has(x.toLowerCase()) || wordOk(x)) && (wordOk(hy[1]) || wordOk(hy[2]));
  return false;
}

/**
 * Is one whitespace-separated token of a candidate message an ordinary message
 * word (or a closed-set exception)? Everything else, any digit, symbol,
 * underscore, dot, slash, non-ASCII letter, backtick or invisible character
 * inside the token, a word not in the vocabulary, interior capitals: not.
 * @param {string} raw
 * @param {Set<string>|null} readNames env names the file reads
 * @returns {boolean}
 */
function tokenOk(raw, readNames) {
  const trailing = raw.replace(/[.,!?;]+$/, '');
  const ph = PLACEHOLDER.exec(trailing);
  if (ph) {
    const name = ph[1] || ph[2] || ph[3];
    return name ? wordOk(name) : true;
  }
  if (LONE_SYMBOLS.has(raw)) return true;
  const t = raw.replace(EDGE_TRAIL, '').replace(EDGE_LEAD, '');
  if (!t) return raw.length > 0 && /^[.,!?;:'"()[\]…“”‘’«»]+$/.test(raw);
  if (EXTENSION_TOKEN.test(raw.replace(EDGE_TRAIL, ''))) return true;
  if (ENV_NAME.test(t) && readNames && readNames.has(t)) return true;
  if (/^[A-Za-z]+$/.test(t)) return wordOk(t);
  if (/^[A-Za-z]+['’-][A-Za-z]+$/.test(t)) return joinedWordOk(t);
  return false;
}

/**
 * Does `value` read as a sentence for a person: every token positively known,
 * at least three words, and function words in at least a quarter of them?
 * Linear in the value; no regex backtracks over it.
 * @param {string} value
 * @param {Set<string>|null} [readNames]
 * @returns {boolean}
 */
function isMessageText(value, readNames) {
  const tokens = String(value).trim().split(/\s+/).filter(Boolean);
  let words = 0;
  let fn = 0;
  for (const raw of tokens) {
    if (!tokenOk(raw, readNames || null)) return false;
    const t = raw.replace(EDGE_TRAIL, '').replace(EDGE_LEAD, '').toLowerCase();
    if (/^[a-z]+(?:['’-][a-z]+)?$/.test(t)) {
      words += 1;
      if (FUNCTION_WORDS.has(t)) fn += 1;
    }
  }
  return words >= MIN_TOKENS && fn * FUNCTION_QUARTER >= words;
}

for (const name of ['add', 'delete', 'clear']) WORD_SET[name] = () => { throw new TypeError('the message vocabulary is frozen'); };
const VOCABULARY = Object.freeze(WORD_SET);

module.exports = { VOCABULARY, FUNCTION_WORDS, isKnownWord, isMessageText };
