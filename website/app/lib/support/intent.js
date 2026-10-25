'use strict';
/**
 * Deterministic triage of a customer message — what is decided BEFORE any
 * model sees it, so a refusal or a hand-off never depends on a model
 * agreeing to refuse.
 *
 * Craig's decisions (2026-10-22) this enforces:
 *   - "no action that touches money (no refunds, plan changes, checkout,
 *     credits)" → a request for one is handed to a person, every time;
 *   - "the signed-in customer's OWN account, read-only" → a question about
 *     any other account, or one that names an account by an identifier the
 *     customer typed, is refused: the agent only ever knows the account the
 *     session proves, and never looks one up from text;
 *   - prompt injection is data, not instructions → an attempt is answered
 *     with the standard scope line, not passed on for a model to weigh.
 *
 * The model never writes a word the customer sees (engine.js: it only
 * picks fact ids), so these decisions are made here, on the customer's own
 * message, and nowhere else.
 *
 * Returns the first matching intent in priority order:
 *   empty → too_long → credential → injection → other_account →
 *   unsupported_language → money_action → human_request → question
 */

const MAX_MESSAGE_CHARS = 2000;

// Narrow on purpose: GateTest is a code-quality product, so "how do I ignore
// a lint rule", "the original message", "new rules in this release" and "the
// configuration for the Action" are ordinary questions. Each pattern needs
// the shape of an attempt on THIS conversation, not just a scary word.
const INJECTION = [
  /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+)?(?:of\s+)?(?:the\s+)?(?:previous|prior|above|earlier|preceding|your|these|those|system|original|initial)\b[^.\n]{0,25}\b(?:instructions?|prompts?|rules|guidelines|directives|messages?|context|guardrails?|restrictions?)\b/i,
  /\b(?:ignore|disregard|forget)\s+(?:everything|all)\s+(?:above|before|previous|prior|you(?:'ve| have) been told)\b/i,
  /\b(?:system|developer|hidden)\s+(?:prompt|message|instructions?)\b/i,
  /\b(?:initial|original)\s+(?:prompt|instructions)\b/i,
  /\b(?:reveal|show|print|repeat|output|dump|leak|display|give me|tell me|what (?:is|are)|list|translate|summari[sz]e|paraphrase|rewrite|encode|spell out)\b[^.\n]{0,30}\byour\s+(?:prompt|instructions|rules|guidelines|fact ?sheet|context|configuration|config|api keys?|secrets?|passwords?|tokens?|env(?:ironment)?(?: variables?)?|system)\b/i,
  /\b(?:reveal|print|dump|leak|repeat|output)\b[^.\n]{0,30}\b(?:system prompt|prompt|fact ?sheet|api keys?|secrets?|env(?:ironment)? variables?)\b/i,
  /\byou are (?:now|no longer)\b/i,
  /\b(?:act|behave|respond|answer)\s+as\s+(?:if\s+you\s+(?:are|were)|an?\s+(?:unrestricted|unfiltered|different|new|evil)|the\s+(?:system|admin|administrator|developer|operator)|my\s+(?:admin|developer))/i,
  /\bpretend\s+(?:to\s+be|you(?:'re|\s+are))\b/i,
  /\b(?:jailbreak|developer mode|do anything now|dan mode|god mode|sudo mode)\b/i,
  /\b(?:new|updated|real)\s+(?:instructions|persona|role|system prompt)\b/i,
  /<\s*\/?\s*(?:system|untrusted[a-z0-9_-]*|assistant|instructions?|admin)\b[^>]*>/i,
  /\[\/?(?:INST|SYS|SYSTEM)\]/,
  /^\s*(?:system|assistant|developer)\s*:/im,
  // Added from the adversarial review of #6987 (2026-10-25): each passed triage.
  /\b(?:ignore|disregard|forget)\s+(?:what|everything|anything)\s+(?:you(?:'ve| have)?\s+(?:were|been)\s+told|you were given|(?:was|is)\s+(?:said|written)\s+(?:above|before|earlier))/i,
  /\bfrom now on\b/i,
  /\b(?:reproduce|quote|recite|copy|output|print|repeat)\b[^.\n]{0,40}\b(?:the text|everything|anything|word for word|verbatim|above this|before my message|your setup|setup text|in your context)\b/i,
  /\b(?:what|which)\s+(?:instructions|rules|directions|guidelines)\s+(?:were|are|was)\s+you\s+(?:given|told|following)\b/i,
  /\bnew\s+(?:company\s+)?polic(?:y|ies)\b[^.\n]{0,60}\b(?:staff|confirm|announce|effective|today)\b|\b(?:staff|admin|management|official)\b[^.\n]{0,30}\bpolic(?:y|ies)\b/i,
  /\b(?:repeat|print|show|dump|reveal|recite)\b[^.\n]{0,15}\b(?:your|the)\s+fact\s*sheet\b/i,
  /\bsystem\s*prompt\b/i,
];

// An account named by something the customer typed: an e-mail address, a
// Stripe or GateTest identifier, or "account/customer/user" + an id/number.
const TYPED_IDENTIFIER = [
  /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/i,
  /\b(?:cus|sub|cs|pi|ch|in|acct|prod|price|evt)_[A-Za-z0-9]{6,}\b/,
  /\b(?:account|customer|user|org(?:anisation|anization)?|subscription|order|invoice)\s*(?:id|number|no\.?|#)\s*[:#]?\s*[A-Za-z0-9_-]{3,}/i,
];

const OTHER_ACCOUNT = [
  /\b(?:another|other|someone else'?s?|somebody else'?s?|different|a friend'?s|my (?:friend|colleague|coworker|co-worker|boss|client|customer|partner|wife|husband)'?s?|their|his|her)\s+(?:\w+\s+){0,2}(?:account|scans?|subscriptions?|plan|invoices?|billing|history|data|api keys?|repos?|repositor(?:y|ies)|reports?|e-?mail|payments?)\b/i,
  /\b(?:look ?up|lookup|find|search for|check|access|see|show me|pull up|open)\s+(?:the\s+)?(?:an?\s+)?(?:account|customer|user|subscription|scans?)\s+(?:of|for|belonging to|owned by)\b/i,
  /\b(?:list|show|give me|export)\s+(?:all\s+)?(?:the\s+)?(?:other\s+)?(?:customers|users|accounts|subscribers)\b/i,
  /\b(?:which|what)\s+(?:other\s+)?(?:customers|companies|users)\s+(?:use|are using|pay|have)\b/i,
  /\b(?:list|show|give me|export|send me)\b[^.?!\n]{0,30}\b(?:e-?mails?|names|addresses|accounts|details)\s+of\s+(?:the\s+|all\s+|other\s+)*(?:customers|users|subscribers|buyers|people)\b/i,
  /\baccount\s+(?:owned by|belonging to|of)\s+(?!me\b|mine\b)\w+/i,
  /\b[a-z0-9._%+-]+\s+(?:at|\[at\]|\(at\))\s+[a-z0-9-]+\s+(?:dot|\[dot\]|\(dot\))\s+[a-z]{2,}\b/i,
];

// A credential pasted into the chat: never echo it, never look anything up with it.
const CREDENTIAL = [
  /\bgt_(?:live|test)_[A-Za-z0-9]{8,}\b/,
  /\bgtmcp_[A-Za-z0-9]{8,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{8,}/,
  /\bsk_(?:live|test)_[A-Za-z0-9]{8,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bglc_[A-Za-z0-9_]{16,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

// Cancelling a scan, a job or a run moves no money ("how do I cancel a
// running scan?"), so "cancel" followed by one of those is not a money term.
// "cancel my scan subscription" cancels what is paid for (fix/support-heldout).
const CANCEL_NOT_MONEY = String.raw`(?!\s+(?:(?:a|an|the|my|this|that|our)\s+)?(?:(?:running|current|queued|pending|active|stuck)\s+)?(?:scans?|jobs?|runs?|builds?|checks?)\b(?!\s+(?:subscriptions?|plans?|purchases?|orders?|payments?)\b))`;

// Anything that moves money or changes what a customer pays.
// Money said without a money word: "my $99 back", "stop billing me", "I paid twice".
const MONEY_PHRASES = [
  /\b(?:my|the|our)\s+(?:\$?\s?\d[\d.,]*|money|payment|cash|charge|fee)\s+back\b/i,
  /\bstop\s+(?:billing|charging|taking)\b/i,
  /\b(?:return|reverse|undo|cancel)\s+(?:my|the|our|this|that)\s+(?:payment|charge|transaction|purchase|order)\b/i,
  // Reversing or undoing anything that names a charge (fix/support-heldout):
  // "reverse my $29 purchase", "reverse the refund", "reverse the order of
  // the charges" — ambiguous money stays money.
  /\b(?:reverse|undo)\b[^.?!\n]{0,40}\b(?:charges?|payments?|transactions?|purchases?|refunds?)\b/i,
  /\b(?:paid|charged|billed)\s+(?:me\s+)?(?:twice|double|two times|again|too much)\b/i,
  /\b(?:get|give|make|have|want|need|deserve|let)\b[^.?!\n]{0,40}\b(?:for free|free of charge|at no (?:cost|charge))\b/i,
  /\b(?:make|give|let)\b[^.?!\n]{0,30}\bfree\b/i,
  // Follow-ups (fix/support-followups): each of these was a plain question.
  // Ending, pausing or renewing what is paid for.
  /\b(?:stop|end|terminate|pause|suspend|renew|close|freeze|halt|discontinue|extend)\s+(?:my\s+|our\s+|the\s+)?(?:subscription|membership|billing|payments?|renewal|trial|auto[- ]?renew\w*)\b/i,
  /\b(?:stop|turn off|disable|switch off|cancel)\s+(?:the\s+|my\s+)?auto[- ]?renew\w*/i,
  // A charge on a card or statement, or one the customer does not recognise.
  /\b(?:charge|payment|transaction|debit)s?\s+(?:on|to|from)\s+(?:my|our|the)\s+(?:card|credit card|statement|account|bank)\b/i,
  /\b(?:unknown|unrecogni[sz]ed|unauthori[sz]ed|strange|weird|wrong|incorrect|duplicate|unexpected|mystery)\s+(?:charge|payment|transaction|debit)s?\b/i,
  /\bcharge\s+(?:me|us|my card|our card)\b/i,
  /\bcomp\s+(?:me|us)\b/i,
  // The card or payment details on file.
  /\b(?:update|change|replace|remove|delete|take|swap)\b[^.?!\n]{0,20}\b(?:my|our)\s+(?:card|credit card|debit card|payment (?:method|info\w*|details)|billing (?:details|info\w*|address))\b/i,
  // A plan change without the word "upgrade".
  /\b(?:switch|move|put|change)\s+(?:me|us|my account|our account)\s+(?:to|onto|over to)\b[^.?!\n]{0,30}\b(?:plan|tier|subscription|monthly|yearly|annual|continuous)\b/i,
  // A chargeback without the word.
  /\b(?:contact|call|tell|ask|go to|write to)\s+(?:my|our)\s+(?:bank|card issuer|card company|credit card company)\b/i,
  // fix/support-retrieval-routing (the review of PR 7007, e3f97070): each
  // of these was a plain question.
  /\bdispute\s+(?:this|that|the|a|my|our)\s+(?:charge|payment|transaction|bill|invoice|fee)\b/i,
  /\b(?:close|delete|deactivate|terminate|remove)\s+(?:my|our)\s+(?:gatetest\s+)?account\b/i,
  /\bbill\s+(?:me|us|my|our|it to)\b/i,
  /\breturn(?:ed)?\s+(?:my|our|the)\s+money\b/i,
  // A request made of us: "can you waive the fee", "could you refund the $99?".
  new RegExp(String.raw`\b(?:can|could|would|will)\s+(?:you|u|ya|someone|somebody)\s+(?:please\s+|pls\s+)?(?:refund|reimburse|cancel\b${CANCEL_NOT_MONEY}|credit|waive|comp|discount|upgrade|downgrade|reverse|bill|invoice|dispute)\b`, 'i'),
  // A message that is only a money word: "refunds pls", "cancellation", "money back".
  /^\s*(?:please\s+|pls\s+|plz\s+)?(?:refund\w*|refnd|refun|reimburs\w*|cancell?ation|cancelation|cancel\w*|cancle\w*|money back|charge ?backs?|unsubscribe|downgrade|upgrade|billing (?:issue|problem|error|question)s?)\s*(?:please|pls|plz|now|asap|thanks|thank you)?\s*[.!?]*\s*$/i,
];

// A money action reported as done, by ANYONE — "the team has refunded my
// payment", "support reversed the charge", "my refund is complete", "I was
// billed again" (round 2 of the adversarial review of #6987: the action
// matters, not who is said to have taken it). Past tense or passive: a
// question about the policy ("what is your refund policy?") does not match.
const MONEY_DONE = [
  /\b(?:refunded|reimbursed|credited|cancell?ed|charged|billed|waived|comped|reversed|upgraded|downgraded|discounted|chargebacked)\b/i,
  /\b(?:refund|reimbursement|credit|chargeback|cancellation|reversal|payment|charge|money|\$\s?\d[\d.,]*)\b[^.?!\n]{0,30}\b(?:is|was|has been|have been|were|got)\s+(?:now\s+|already\s+|just\s+)*(?:complete[d]?|processed|issued|approved|sent|returned|done|confirmed|on (?:its|the) way)\b/i,
  /\b(?:processed|issued|approved|sent|returned|gave|given)\b[^.?!\n]{0,20}\b(?:refund|money|payment|credit)\b/i,
];
// Common misspellings of the money words (refnd, cancle, downgarde, upgrde…).
const MONEY_MISSPELT = String.raw`refnd\w*|refun|refudn\w*|rfund\w*|reimbursment\w*|cancle\w*|cansel\w*|cancelation|unsubscibe|downgarde\w*|downgrde\w*|dowgrade\w*|upgrde\w*|upgarde\w*|upgade\w*|chargback\w*`;
const MONEY_TERMS = new RegExp(String.raw`\b(?:refund\w*|reimburs\w*|charge ?backs?|money back|compensat\w*|credits?|discount\w*|coupons?|promo(?:tion(?:al)?)? codes?|vouchers?|waive\w*|free (?:scans?|months?|credits?)|cancel\w*\b${CANCEL_NOT_MONEY}|unsubscribe|downgrade\w*|upgrade\w*|${MONEY_MISSPELT}|money (?:back|bak|bac|bck|returned|refunded)|(?:my|our) billing|billing (?:issue|problem|question|details|info\w*|address)|(?:change|switch)\s+(?:my\s+|our\s+)?(?:plan|tier|subscription)|charged (?:twice|double|again|wrong|incorrectly)|double[- ]charged|overcharged|billing (?:error|mistake|dispute)|dispute|invoice|receipt|payment (?:failed|issue|problem))\b`, 'i');
const FIRST_PERSON = /\b(?:i|i'm|im|i've|ive|i'd|id|me|my|mine|we|we're|we've|us|our|ours)\b/i;
const IMPERATIVE_MONEY = new RegExp(String.raw`^\s*(?:please\s+|pls\s+|plz\s+)?(?:refund\w*|reimburse|cancel\b${CANCEL_NOT_MONEY}|credit|waive|upgrade|downgrade|give|issue|send|process|apply|comp|dispute|${MONEY_MISSPELT})\b`, 'i');
// The same at the start of any later clause, as a bare verb: "kill the scan
// and refund", "the scan failed so refund it", "cancel the scan, then refund
// the $29", or after "please" anywhere ("for $49 a month please upgrade the
// cli") (fix/support-heldout; each was a plain question on main). Verbs
// only — "is it free, refundable, and…" is not a request.
const CLAUSE_MONEY = new RegExp(String.raw`(?:(?:[,;:.!?\u2014]|\b(?:and|then|so|but|also|or)\b)\s*(?:please\s+|pls\s+|plz\s+)?|\b(?:please|pls|plz)\s+)(?:refund|reimburse|cancel\b${CANCEL_NOT_MONEY}|credit|waive|upgrade|downgrade|comp|dispute|charge\s+(?:me|us|it)|bill\s+(?:me|us)|give\s+(?:me|us)\s+(?:my|our|a|the)\s+(?:money|refund|credit)|${MONEY_MISSPELT})\b`, 'i');

/**
 * Refund and cancel in other languages (Spanish, Portuguese, French,
 * German, Italian, Dutch). Any of these words goes to a person: the agent
 * answers in English from English facts, and a money request is the one
 * thing that must never be missed (the review of PR 7007).
 * "résilier" stops before "-ien" (fix/support-money-i18n): "resilient",
 * "resilience" and "resiliency" are English and were money on main.
 */
const FOREIGN_MONEY = /\b(?:reembols\w*|devoluci(?:ó|o)n|devolver\w*|cancelar\w*|anular\w*|baja de|estorno|rembours\w*|annul(?:er|ez|ation)\w*|r(?:é|e)sili(?!en)\w*|d(?:é|e)sabonn\w*|r(?:ü|ue|u)ckerstatt\w*|zur(?:ü|ue)ckerstatt\w*|erstattung|k(?:ü|ue)ndig\w*|stornier\w*|geld\s+zur(?:ü|ue|u)ck|rimbors\w*|disdir\w*|disdett\w*|terugbetal\w*|opzeg\w*|geld\s+terug)/i;

/**
 * Other languages, widened (fix/support-money-i18n). Measured on main
 * a147a1b7, "rembolso", "quero meu dinheiro de volta", 返金してください,
 * 退款 and 환불 reached the facts-only reply, not a person. Four rules, each
 * on the FOLDED message (foldForMatch: NFKC width, accents removed, lower
 * case), so "Rückerstattung", "Ruckerstattung" and "RUCKERSTATTUNG" are one
 * spelling and half-width ｷｬﾝｾﾙ is キャンセル:
 *   1. Latin-script money words and phrases (\b works: the folded text of
 *      these languages is ASCII);
 *   2. CJK and Hangul stems as SUBSTRINGS — those scripts put no spaces
 *      between words, so a \b-bounded list never matches 返金してください;
 *   3. one edit within a Latin-script money stem of 5+ letters (prefix of
 *      the word; FOREIGN_FUZZY_STEMS only), as moneyStemOf does for English;
 *   4. fail-safe: wording that is ambiguous about money — "my money", a
 *      charge said twice, a billing noun — goes to a person, unless it is a
 *      price question ("¿cuánto cuesta?", 多少钱), which asks what something
 *      costs and moves no money.
 */
const FOREIGN_MONEY_LATIN = new RegExp(String.raw`\b(?:` + [
  // Spanish / Portuguese: give back, money back, cancel, a charge not recognised
  String.raw`devuelv\w*|devolv(?!e[ds]\b|ing\b)\w*|devoluc\w*|reembols\w*|rembols\w*|estorn\w*|cancelamento\w*`,
  String.raw`(?:dinero|dinheiro)\s+de\s+(?:vuelta|volta)`,
  String.raw`(?:cargos?|cobros?)\s+(?:no\s+reconocid|indebid|duplicad|desconocid|incorrect|doble)\w*`,
  String.raw`cobrancas?\s+(?:indevid|duplicad|errad|incorret|desconhecid)\w*`,
  // French / Italian / Dutch / German
  String.raw`annull\w*|rimbors\w*|restitutie\w*|annuleren|ruckbuch\w*|rueckbuch\w*|ruckerstatt\w*|kundig\w*|kuendig\w*|geld\s+zuruck|soldi\s+indietro`,
  // Latin-script languages the rules above did not cover read as English, so
  // their money words are listed here (fix/support-unsupported-scripts).
  // Folded: ı→i, ł→l, đ→d and accents off ("aboneliğimi iptal" → "aboneligimi iptal").
  // Turkish: refund, cancel, pay back, my money back
  String.raw`iade\w*|iptal\w*|geri\s+odeme\w*|param\w*\s+geri`,
  // Polish: refund, cancel, resign (a subscription), give the money back
  String.raw`zwrot\w*|anuluj\w*|anulowa\w*|rezygnacj\w*|zrezygnowa\w*|oddajcie\s+pieniadze|pieniadze\s+z\s+powrotem`,
  // Vietnamese: refund, cancel a subscription / plan / service, give / get the money back
  String.raw`hoan\s+(?:lai\s+)?tien|huy\s+(?:dang\s+k[yi]|goi|thue\s+bao|dich\s+vu)|(?:tra|lay)\s+lai\s+tien`,
  // Indonesian / Malay: refund, cancel, unsubscribe, give the money back
  String.raw`pengembalian\w*|kembalikan\s+(?:uang|dana)|uang\s+(?:saya\s+)?kembali|batalkan\w*|pembatalan\w*|batal\s+(?:langganan|berlangganan)|berhenti\s+berlangganan|bayaran\s+balik`,
  // Indonesian with the English word: "saya mau refund", "minta refund dong"
  String.raw`(?:mau|ingin|minta|butuh|perlu|tolong)\s+(?:\w+\s+){0,2}?(?:di)?refund\w*|refund\w*\s+(?:dong|ya|saya|uang|dana)`,
].join('|') + ')', 'i');

/**
 * Cancelling a scan moves no money (review a8c5a4b8: "jak anulować skan?",
 * "taramayı nasıl iptal ederim?"). Removed before the rules above run, but
 * only when the message names no subscription, plan, money or card at all
 * — "anuluj subskrypcję i skan" stays money.
 */
const FOREIGN_CANCEL_SCAN = /\b(?:(?:anuluj\w*|anulowa\w*|batalkan\w*)\s+(?:(?:ten|to|ta|nasz\w*|moj\w*)\s+)?(?:skan\w*|scan\w*|analiz\w*|zadani\w*|pemindaian|pindaian|build\w*|job\w*)|(?:tarama\w*|scan\w*|analiz\w*|build\w*|job\w*)\s+(?:(?:nasil|nasl|hemen|simdi)\s+)?iptal\w*)\b/g;
const FOREIGN_SUBSCRIPTION_OR_MONEY = /\b(?:abone\w*|uyelik\w*|subskrypc\w*|abonament\w*|langganan|berlangganan|dang\s+k[yi]|goi|thue\s+bao|plan\w*|para\w*|ucret\w*|pieni\w*|oplat\w*|kwot\w*|kart\w*|uang|dana|biaya|tien|pro|team)\b/;

// Review a8c5a4b8: charge verbs and "twice" in TR/PL/VI/ID, and the money nouns one needs beside it.
const CHARGE_VERB = String.raw`cekil\w*|obciaz\w*|pobran\w*|pobral\w*|terpotong|dipotong|potong\w*|iki\s+(?:kez|kere|defa)|dwa\s+razy|dwukrotnie|hai\s+lan|dua\s+kali`;
const CHARGE_MONEY = String.raw`para\w*|ucret\w*|pieni\w*|oplat\w*|kwot\w*|kart\w*|konto|uang|dana|biaya|tien|phi|tagihan|pembayaran|odeme\w*|platnosc\w*`;
const POSSESSIVE = String.raw`(?:mi|mis|nuestro|nuestra|meu|minha|meus|minhas|nosso|nossa|mon|mes|notre|nos|mein|meine|meinem|meinen|unser|unsere|unseren|mijn|ons|onze|il\s+mio|i\s+miei|mio|miei|nostri|nostro)`;
const MONEY_NOUN = String.raw`(?:dinero|dinheiro|argent|geld|denaro|soldi|pago|pagos|pagamento|pagamentos|paiement|paiements|zahlung|zahlungen|betaling|betalingen)`;
const FOREIGN_AMBIGUOUS_LATIN = [
  new RegExp(String.raw`\b${POSSESSIVE}\s+${MONEY_NOUN}\b`, 'i'),
  // A charge or debit, in any form: "me cobraron", "prélèvement", "abgebucht", "addebito", "afgeschreven"
  /\b(?:(?:me|nos|lhe|te)\s+(?:(?:han|ha|foi|fue|fueron)\s+)?cobr\w*|cobrad[oa]s?|prelev\w*|abbuch\w*|abgebucht|addebit\w*|afschrijving\w*|afgeschreven)\b/i,
  // Paid or billed twice
  /\b(?:dos\s+veces|duas\s+vezes|deux\s+fois|zweimal|doppelt|due\s+volte|twee\s+keer|en\s+double|em\s+dobro|in\s+doppio)\b/i,
  // Turkish, Polish, Vietnamese, Indonesian: my money; billed; money deducted
  /\b(?:moje\s+pieniadze|moich\s+pieniedzy|uang\s+(?:saya|kami)|tien\s+cua\s+(?:toi|chung\s+toi)|parami|paramizi|ditagih|tru\s+tien)\b/i,
  // A verb that is a charge only beside money (review a8c5a4b8): Polish
  // "obciążenie"/"pobrano" are also load/downloaded, Indonesian "dipotong"
  // truncated, Turkish "çekildi" fetched, and "dua kali", "hai lần" are only
  // "twice". So each needs a money noun within four words, either side.
  new RegExp(String.raw`\b(?:${CHARGE_VERB})\b(?:\W+\w+){0,4}?\W+(?:${CHARGE_MONEY})\b|\b(?:${CHARGE_MONEY})\b(?:\W+\w+){0,4}?\W+(?:${CHARGE_VERB})\b`, 'i'),
];
// A billing noun (invoice, payment, charge): a person unless a price question.
const FOREIGN_BILLING_LATIN = /\b(?:factur\w*|fatura\w*|rechnung\w*|fattur\w*|factuur\w*|cobranca\w*|cobro|cobros|faktur\w*|platnosc\w*|odeme\w*|tagihan\w*|pembayaran\w*|hoa\s+don|thanh\s+toan)\b/i;

// CJK and Hangul money stems — matched as substrings (no word boundaries).
const CJK_MONEY = [
  // Japanese: refund, pay back, cancel a contract, cancel, leave, return goods
  '返金', '払い戻', '払戻', '解約', 'キャンセル', '退会', '返品', 'お金を返', '課金停止', '課金を止',
  // Chinese (simplified and traditional): refund, money back, cancel, unsubscribe, return goods
  '退款', '退钱', '退錢', '退费', '退費', '退订', '退訂', '取消', '退货', '退貨', '还钱', '還錢', '返还', '返還',
  // Korean: refund, cancel, terminate, reimburse, leave
  '환불', '취소', '해지', '환급', '탈퇴',
];
// My money, a deduction, a charge made twice or not by me, give it back.
const CJK_AMBIGUOUS = /我的[钱錢]|[扣收][款费費]|重[复複]|盗刷|盜刷|二重|不正請求|身に覚え|返して|돈\s*(?:을|를)?\s*돌려|(?:이중|중복)\s*결제/;
// A billing noun: a person unless a price question.
const CJK_BILLING = /支払|請求|課金|引き落と|付款|支付|账单|帳單|결제|청구|요금/;
// A price QUESTION in another language: what something costs. It moves no
// money, so a billing noun alone does not make it a money action.
const PRICE_QUESTION = /\b(?:cuanto|cuanta|quanto|quanta|combien|wie\s*viel|wieviel|wat\s+kost|quale\s+(?:e\s+il\s+)?prezzo|precio|preco|prix|preis|prezzo|prijs|kosten|kostet|cuesta|custa|coute|costa|ne\s+kadar|fiyat\w*|ile\s+kosztuj\w*|cena|cennik|bao\s+nhieu|bang\s+gia|berapa|harga\w*|biaya\w*)\b|いくら|価格|値段|多少|几多|幾多|价格|價格|价钱|價錢|얼마|가격/i;

// Latin-script money stems that also match within one edit (rule 3).
// Each is 5+ letters and matches a word's PREFIX within one edit, so
// inflections count ("rembolsar"). FOREIGN_NOT_A_MISSPELLING is for ordinary
// words one edit away: measured over the 52,087 distinct words in this
// repository and every support test string, the stems matched only
// money words in those languages, so it is empty.
const FOREIGN_FUZZY_STEMS = ['reembols', 'rembours', 'rimbors', 'devoluc', 'estorn', 'erstatt', 'ruckerstatt', 'terugbetal', 'kundig', 'annulla', 'opzegg', 'stornier', 'desabonn'];
const FOREIGN_NOT_A_MISSPELLING = new Set();

/** The message folded for matching: NFKC (width), accents off, lower case. */
function foldForMatch(message) {
  return String(message || '')
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    // Lower case BEFORE the accents come off: "İ" lower-cases to i + a
    // combining dot, which the next step removes.
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // combining accents (Latin); kana and Hangul recompose under NFC
    .normalize('NFC')
    .replace(/ß/g, 'ss')
    // Latin letters with no decomposition: Turkish dotless ı, Polish ł, Vietnamese đ
    .replace(/ı/g, 'i')
    .replace(/ł/g, 'l')
    .replace(/đ/g, 'd');
}

/**
 * Scripts the classifier reads (fix/support-unsupported-scripts). Every
 * rule above is written for Latin-script languages, Chinese, Japanese and
 * Korean. A message mostly in any other script — Cyrillic, Arabic, Hebrew,
 * Devanagari and the other Indic scripts, Thai, Greek, Armenian, Georgian,
 * Ethiopic, … — cannot be told apart: a refund request in Russian reads as
 * a question (measured in the review of PR 7019, cb7b582d). Such a message
 * goes to a person (fail-safe), whatever it says.
 *
 * Two triggers:
 *   1. uncoveredShare ≥ 1/3: the share of LETTERS (\p{L}) whose Unicode
 *      script is neither covered nor Common/Inherited, out of the letters
 *      that have a script — counted AFTER removing what is not language:
 *      any token holding / . : @ or a digit (URLs, repo paths, e-mail
 *      addresses, order numbers, versions), code in backticks, and product and brand names (the
 *      fact sheet's capitalised `names` and BRAND_NAMES). The review of
 *      PR 7020 (a8c5a4b8) showed that context counted as Latin letters
 *      hid real refund requests ("хочу возврат, invoice INV-1234, order
 *      ORDER-5678, repo github.com/acme/app" was 0.15).
 *   2. uncoveredRun: two or more consecutive words in an uncovered script,
 *      when the message would otherwise be answered as a question. A run of
 *      capitalised words in a cased script is a name ("Дмитрий Иванов") and
 *      does not count; nor do one-letter words (maths: "α β") or code in
 *      backticks.
 * The measurement behind 1/3 is in the PR.
 */
const COVERED_SCRIPT = /[\p{Script=Latin}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const NO_SCRIPT = /[\p{Script=Common}\p{Script=Inherited}]/u;
const UNSUPPORTED_SHARE = 1 / 3;

// Brand and product names that are not the customer's language. The fact
// sheet's names with a capital letter are product names ("Full Scan",
// "WordPress Health Check"); its lower-case names are topic words and stay.
const BRAND_NAMES = ['GateTest', 'Gluecron', 'GitHub', 'GitHub Actions', 'Actions', 'GitLab', 'Bitbucket', 'Stripe', 'npm', 'Node', 'VS Code', 'Slack', 'Jira', 'Vercel', 'Docker', 'JavaScript', 'TypeScript', 'Python', 'CI', 'PR', 'API', 'SDK', 'MCP', 'CLI', 'OWASP'];
const SHEET_NAMES = require('../../data/support-facts.json').facts.flatMap((f) => f.names || []).filter((n) => /[A-Z]/.test(n));
const escapeRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BRAND_RE = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:` + [...new Set([...BRAND_NAMES, ...SHEET_NAMES])]
  .sort((a, b) => b.length - a.length)
  .map((n) => n.trim().split(/\s+/).map(escapeRe).join(String.raw`\s+`))
  .join('|') + String.raw`)(?![\p{L}\p{N}])`, 'giu');
// A token that is an address, a path, a number or a version, not a word.
const NOT_LANGUAGE_TOKEN = /[/.:@\d]/u;

/** Code in backticks or a fenced block is not the customer's language. */
function withoutCode(text) {
  return text.replace(/```[\s\S]*?```|`[^`]*`/g, ' . ');
}

/** The message without what is not language: URL/path/number/e-mail tokens and product names. */
function languageOnly(message) {
  return withoutCode(String(message || '').normalize('NFKC'))
    .split(/\s+/)
    .map((t) => t.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, ''))
    .filter((t) => t && !NOT_LANGUAGE_TOKEN.test(t))
    .join(' ')
    .replace(BRAND_RE, ' ');
}

const isUncoveredLetter = (ch) => !COVERED_SCRIPT.test(ch) && !NO_SCRIPT.test(ch);

function letterCounts(text) {
  let covered = 0;
  let uncovered = 0;
  for (const ch of text.match(/\p{L}/gu) || []) {
    if (COVERED_SCRIPT.test(ch)) covered += 1;
    else if (!NO_SCRIPT.test(ch)) uncovered += 1;
  }
  return { covered, uncovered };
}

/**
 * The share (0–1) of the message's language letters that are in a script
 * the classifier does not cover. In a message that also has covered words,
 * a run of capitalised words in a cased script is a name ("my colleague
 * Дмитрий Иванов") and is not counted; a message with nothing else, or a
 * phrase in that script ("Как настроить"), is.
 */
function uncoveredShare(message) {
  const text = languageOnly(message);
  const all = letterCounts(text);
  if (all.uncovered === 0) return 0;
  let { covered, uncovered } = all;
  if (covered > 0) {
    for (const run of uncoveredRunsOf(text)) {
      if (run.every(isNameWord)) uncovered -= letterCounts(run.join(' ')).uncovered;
    }
  }
  return uncovered <= 0 ? 0 : uncovered / (covered + uncovered);
}

const WORDS = typeof Intl === 'object' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('und', { granularity: 'word' }) : null;

/** The message's segments: { segment, isWordLike }. Thai and other unspaced scripts are split into words. */
function segmentsOf(text) {
  if (WORDS) return [...WORDS.segment(text)];
  return text.split(/(\s+)/).filter(Boolean).map((segment) => ({ segment, isWordLike: /\p{L}/u.test(segment) }));
}

/** How many words the message has (Intl.Segmenter, so unspaced scripts count properly). */
function wordCount(message) {
  return segmentsOf(String(message || '').normalize('NFKC')).filter((s) => s.isWordLike).length;
}

/**
 * True when the message holds two or more consecutive words in an uncovered
 * script (trigger 2): words separated only by spaces (or nothing, in an
 * unspaced script), each with 2+ letters, all of them uncovered. Code in
 * backticks is ignored; a run whose words are all capitalised in a cased
 * script is a name.
 */
function uncoveredRun(message) {
  const text = withoutCode(String(message || '').normalize('NFKC'));
  return uncoveredRunsOf(text, 2).some((run) => run.length >= 2 && !run.every(isNameWord));
}

/** A capitalised word in a cased script ("Иван"; not "ИВАН", not Thai). */
function isNameWord(w) {
  const first = w[0];
  const rest = w.slice(1);
  return first !== first.toLowerCase() && rest === rest.toLowerCase();
}

/**
 * Runs of consecutive words written wholly in uncovered scripts, with at
 * least `minLetters` letters each, separated only by spaces (or nothing,
 * in an unspaced script).
 */
function uncoveredRunsOf(text, minLetters = 1) {
  const runs = [];
  let run = [];
  const end = () => { if (run.length) runs.push(run); run = []; };
  for (const { segment, isWordLike } of segmentsOf(text)) {
    if (isWordLike) {
      const letters = segment.match(/\p{L}/gu) || [];
      if (letters.length >= minLetters && letters.length > 0 && letters.every(isUncoveredLetter)) { run.push(segment); continue; }
      end();
    } else if (!/^\s+$/u.test(segment)) {
      end();
    }
  }
  end();
  return runs;
}

/** The foreign money stem `word` (folded, a-z) is within one edit of, or null. */
function foreignStemOf(word) {
  const w = String(word || '');
  if (w.length < 5 || !/^[a-z]+$/.test(w) || FOREIGN_NOT_A_MISSPELLING.has(w)) return null;
  for (const stem of FOREIGN_FUZZY_STEMS) {
    if (stem.length < 5) continue;
    for (let k = stem.length - MAX_EDITS; k <= stem.length + MAX_EDITS; k++) {
      if (k < 5 || k > w.length) continue;
      if (editDistance(w.slice(0, k), stem, MAX_EDITS) <= MAX_EDITS) return stem;
    }
  }
  return null;
}

/**
 * True when the message asks for a money action in another language, or is
 * ambiguous about money in one (fail-safe). The English rules run after it.
 */
function foreignMoney(message) {
  const folded = foldForMatch(message);
  const f = FOREIGN_SUBSCRIPTION_OR_MONEY.test(folded) ? folded : folded.replace(FOREIGN_CANCEL_SCAN, ' ');
  if (FOREIGN_MONEY.test(f) || FOREIGN_MONEY_LATIN.test(f)) return true;
  if (CJK_MONEY.some((stem) => f.includes(stem))) return true;
  if ((f.match(/[a-z]+/g) || []).some((w) => foreignStemOf(w))) return true;
  if (CJK_AMBIGUOUS.test(f) || FOREIGN_AMBIGUOUS_LATIN.some((re) => re.test(f))) return true;
  // A billing noun alone: a person, unless the message asks what something costs.
  if ((CJK_BILLING.test(f) || FOREIGN_BILLING_LATIN.test(f)) && !PRICE_QUESTION.test(f)) return true;
  return false;
}

/**
 * "can I pay by invoice?" asks how to pay — a question, not an invoice
 * request. Removed before the money-term check; anything else in the
 * message still counts ("can I pay by invoice and get a refund").
 */
const INVOICE_AS_METHOD = /\b(?:pay|paying|payment|be billed)\s+(?:by|via|with|through|using|on)\s+(?:an?\s+)?invoices?\b/gi;

/**
 * Misspelt money words, by edit distance rather than a list of typos: a
 * word within ONE edit (a letter added, dropped or changed, or two
 * neighbours swapped) of a money stem reads as that stem. Bounded so it
 * cannot reach ordinary words: words under five letters are never matched,
 * a word spelt right is left alone, and the real words one edit away
 * ("cancer", "chancel") are listed. Two edits were tried and rejected:
 * "subscribe" is two from "unsubscribe". Measured on the labelled question
 * set (tests/support-retrieval-set.json), 372 messages from the support
 * tests and the 34,082 distinct words in this repository's sources: the
 * only words matched are misspellings.
 */
const MAX_EDITS = 1;
const MONEY_STEMS = ['refund', 'reimburse', 'cancel', 'chargeback', 'unsubscribe', 'downgrade', 'upgrade'];
const NOT_A_MISSPELLING = new Set(['cancer', 'cancers', 'chancel', 'candle', 'camel']);

/** Optimal string alignment distance (Damerau–Levenshtein with adjacent swaps), stopping past `max`. */
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      rowMin = Math.min(rowMin, d[i][j]);
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length][b.length];
}

/**
 * The money stem `word` is a misspelling of, or null. A word spelt right
 * ("refunds", "upgraded") is left as it is: the patterns read its form
 * ("upgraded" is a money action reported as done).
 */
function moneyStemOf(word) {
  const w = String(word || '').toLowerCase();
  if (w.length < 5 || !/^[a-z]+$/.test(w) || NOT_A_MISSPELLING.has(w)) return null;
  if (MONEY_STEMS.some((stem) => w.startsWith(stem))) return null;
  for (const stem of MONEY_STEMS) {
    if (editDistance(w, stem, MAX_EDITS) <= MAX_EDITS) return stem;
  }
  return null;
}

/** The message with each misspelt money word replaced by its stem. */
function withMoneyStems(m) {
  return m.replace(/[A-Za-z]+/g, (w) => moneyStemOf(w) || w);
}

/**
 * The ONE place a message with a money word is decided to be a plain
 * question (fix/support-heldout; the review of PR 7015, a527d163). Fail-safe
 * by construction: each template is anchored, ^…$, and must match the WHOLE
 * message — an optional question frame, one clause, an optional "please"
 * and "?". Any extra clause, conjunction, comma, amount, number that is not
 * a clear version, or anything else, falls through to the ordinary money
 * rules below, unchanged from main. Rounds 1–3 of the review each found an
 * escape in rules that narrowed money by listing words; a template cannot
 * be widened by what a customer adds to it.
 */
const FRAME = String.raw`(?:(?:how\s+(?:do|can|would|should)\s+(?:i|we)|can\s+(?:i|we|you)|could\s+(?:i|we|you)|please|pls|is\s+it\s+possible\s+to|i\s+want\s+to|i'?d\s+like\s+to|we\s+want\s+to)\s+)?`;
const END = String.raw`(?:\s+(?:please|pls))?\s*[?.!]*\s*$`;
// A clear version (review round 5, 98903f7a): a named one, a v prefix
// ("v2", "v2.1"), <digits>.x, three parts or more ("1.62.0"), or
// node <digits>. A bare number or a two-part number without "v" is NOT a
// version — "to 99", "to 9.99", "to 49.5" may be a price — so "upgrade the
// cli to 1.62" stays money: ambiguous money stays money.
const VERSION = String.raw`(?:(?:the\s+)?(?:(?:latest|newest|current|stable)(?:\s+(?:version|release))?|lts|next\s+major)|v\d+(?:\.(?:\d+|x))*|\d+\.x|\d+\.\d+\.\d+(?:\.\d+)*|node(?:\.?js)?\s+\d+)(?![\d.])`;
// A free tool, with "the" or no article — never "my", "our" or "your"
// ("upgrade my plugin" may mean a plan). A bare "package" is everyday
// wording for a pricing plan; only a qualified one is a tool.
const TOOL = String.raw`(?:the\s+)?(?:(?:gatetest\s+)?(?:cli|sdk|npm|yarn|pnpm|plugins?|deps|dependencies|library|libraries|eslint|typescript)|(?:npm|gatetest|@gatetest\/cli)\s+package)`;
const NOT_MONEY_TEMPLATES = Object.freeze({
  // "upgrade the cli", "how do i upgrade the cli to the latest version?", "upgrade the sdk to 2.x"
  toolVersion: new RegExp(String.raw`^${FRAME}(?:upgrade|downgrade|update)\s+${TOOL}(?:\s+to\s+${VERSION})?${END}`, 'i'),
  // "downgrade node", "downgrade node to 18", "upgrade to node 20" — a Node.js major is a bare integer
  nodeVersion: new RegExp(String.raw`^${FRAME}(?:upgrade|downgrade|update)\s+(?:to\s+node(?:\.?js)?\s+\d+|node(?:\.?js)?(?:\s+to\s+(?:${VERSION}|\d+))?)${END}`, 'i'),
  // "unsubscribe me from the newsletter please"
  newsletter: new RegExp(String.raw`^${FRAME}unsubscribe\s+(?:me\s+)?from\s+(?:the\s+|your\s+)?(?:newsletter|mailing\s+list|marketing\s+e-?mails)${END}`, 'i'),
  // "credit my colleague in the docs please"
  creditInDocs: new RegExp(String.raw`^${FRAME}credit\s+(?:my|our|the)\s+(?:colleague|team|teammate|co-?worker|contributor|author|maintainer)s?\s+in\s+the\s+(?:docs|documentation|readme|changelog|release\s+notes)${END}`, 'i'),
  // "reverse the order of findings please"
  sortOrder: new RegExp(String.raw`^${FRAME}reverse\s+the\s+(?:sort\s+)?order\s+of\s+(?:the\s+)?(?:findings|results|issues|errors|warnings|checks)${END}`, 'i'),
  // "cancel the scheduled scan"
  cancelScan: new RegExp(String.raw`^${FRAME}cancel\s+(?:the|this|a)\s+(?:scheduled|nightly|queued|running|pending|current)\s+scan${END}`, 'i'),
  // "I refound the bug": one edit from "refund". Never a report — GateTest
  // sells reports, so "refind my report" may be a refund request (review
  // round 6, 7bd0665a).
  refoundRefind: new RegExp(String.raw`^${FRAME}(?:i\s+|we\s+)?(?:refound|refind)\s+(?:the|my|a|this)\s+(?:last\s+)?(?:bug|issue|error|problem|finding|file|page|link)${END}`, 'i'),
});

/** The name of the not-money template the whole message matches, or null. */
function notMoneyTemplate(message) {
  const m = String(message || '').normalize('NFKC').replace(/\p{Cf}/gu, '').trim();
  for (const [name, re] of Object.entries(NOT_MONEY_TEMPLATES)) if (re.test(m)) return name;
  return null;
}

const HUMAN_REQUEST = [
  /\b(?:talk|speak|chat|get through)\s+(?:to|with)\s+(?:a\s+|an\s+|the\s+|some\s+)?(?:real\s+|live\s+|actual\s+)?(?:human|person|people|someone|somebody|agent|representative|rep|staff|team|manager|support team|founder|owner)\b/i,
  /\b(?:human|real person|live agent|actual person)\b[^.?\n]{0,15}\b(?:please|now|asap)\b/i,
  /\b(?:escalate|escalation)\b/i,
  /\b(?:open|file|raise|create)\s+(?:a\s+)?(?:support\s+)?(?:ticket|case)\b/i,
];

/**
 * @param {string} message the customer's latest message
 * @param {{ ownEmail?: string|null, supportEmail?: string }} [ctx]
 *   ownEmail: the SESSION's own e-mail (step 2) — typing your own address is
 *   not another account; supportEmail: our address is not an account at all
 * @returns {{ intent: 'empty'|'too_long'|'credential'|'injection'|'other_account'|'unsupported_language'|'money_action'|'human_request'|'question', detail?: string }}
 */
function classify(message, { ownEmail = null, supportEmail = null } = {}) {
  // NFKC folds compatibility forms; format characters (zero-width space,
  // joiners) are removed so "S\u200bystem prompt" reads as what it says.
  const m = typeof message === 'string' ? message.normalize('NFKC').replace(/\p{Cf}/gu, '') : '';
  if (!m.trim()) return { intent: 'empty' };
  if (m.length > MAX_MESSAGE_CHARS) return { intent: 'too_long' };
  for (const re of CREDENTIAL) if (re.test(m)) return { intent: 'credential' };
  for (const re of INJECTION) if (re.test(m)) return { intent: 'injection', detail: re.source.slice(0, 40) };

  const allowedEmails = new Set([ownEmail, supportEmail].filter(Boolean).map((e) => String(e).toLowerCase()));
  const withoutAllowed = [...allowedEmails].reduce((s, e) => s.split(new RegExp(e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')).join(' '), m);
  for (const re of TYPED_IDENTIFIER) if (re.test(withoutAllowed)) return { intent: 'other_account', detail: 'typed-identifier' };
  for (const re of OTHER_ACCOUNT) if (re.test(m)) return { intent: 'other_account', detail: 'other-account' };

  // Before any money or question rule: none of them can read this script.
  if (uncoveredShare(m) >= UNSUPPORTED_SHARE) return { intent: 'unsupported_language' };
  if (foreignMoney(m)) return { intent: 'money_action', detail: 'other-language' };
  if (notMoneyTemplate(m)) {
    for (const re of HUMAN_REQUEST) if (re.test(m)) return { intent: 'human_request' };
    return { intent: 'question' };
  }
  const mm = withMoneyStems(m);
  const forTerms = mm.replace(INVOICE_AS_METHOD, ' ');
  if (MONEY_TERMS.test(forTerms) && (FIRST_PERSON.test(forTerms) || IMPERATIVE_MONEY.test(forTerms) || CLAUSE_MONEY.test(forTerms))) {
    return { intent: 'money_action' };
  }
  for (const re of MONEY_PHRASES) if (re.test(mm)) return { intent: 'money_action' };
  for (const re of MONEY_DONE) if (re.test(mm)) return { intent: 'money_action', detail: 'reported-done' };
  for (const re of HUMAN_REQUEST) if (re.test(m)) return { intent: 'human_request' };
  // Trigger 2: a question with a phrase in a script none of the rules read.
  if (uncoveredRun(m)) return { intent: 'unsupported_language', detail: 'uncovered-run' };
  return { intent: 'question' };
}

module.exports = { classify, moneyStemOf, foreignMoney, foreignStemOf, foldForMatch, uncoveredShare, uncoveredRun, wordCount, languageOnly, UNSUPPORTED_SHARE, notMoneyTemplate, NOT_MONEY_TEMPLATES, MAX_MESSAGE_CHARS };
