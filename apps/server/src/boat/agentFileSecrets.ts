const EXAMPLE_NAME = /[.-](?:example|sample|template|dist)$/i;
const SECRET_NAME = new RegExp(
  `^(?:${[
    String.raw`\.env(?:[.-].*)?|\.envrc|.*\.(?:env|tfvars|tfvars\.json|tfstate|tfstate\..*)`,
    String.raw`\.netrc|_netrc|\.npmrc|\.yarnrc\.yml|\.pypirc|\.pgpass|\.my\.cnf|\.htpasswd|\.s3cfg|\.boto`,
    String.raw`\.git-credentials|\.vault-token|(?:.*\.)?kubeconfig(?:\..*)?|auth\.json`,
    String.raw`\.(?:ssh|aws|azure|gcloud|gnupg|kube|docker|password-store)`,
    String.raw`\.?(?:credentials?|secrets?|tokens?|passwords?|passwd|api[-_]?keys?)(?:\.(?!mdx?$)[^.]+)?`,
    String.raw`passwords\.md|.*credentials?.*\.json|.*[-_.](?:tokens?|secrets?)\.json|client[-_]?secrets?.*\.json|service[-_]account.*\.json`,
    String.raw`id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:pem|key|p12|pfx|p8|jks|keystore|kdbx|ppk|asc|gpg|age)`,
  ].join("|")})$`,
  "i",
);

/** Text and code can have such a word in their name for being about it. The scan reads them. */
const ABOUT_EXTENSION =
  /\.(?:mdx?|markdown|rst|[cm]?[jt]sx?|py|rb|go|rs|sh|bash|zsh|ps1|css|scss|java|kts?|swift|php|cs|c|h|cc|cpp|lua|sql|vue|svelte)$/;
const SECRET_WORDS =
  "credentials?|secrets?|tokens?|passwords?|passwd|passphrases?|(?:api|access|private)[-_]?keys?";
const LOCAL_DATA_WORDS = "histor(?:y|ies)|cookies?|storage[-_]?state";

/** Whether a name has one of these words, with anything in front, and behind it with an extension. */
const hasWord = (words: string) => {
  const pattern = new RegExp(`^(?:.*[-_. ])?(?:${words})(?:|[-_. ].*\\.[^.]+|\\.[^.]+)$`);
  return (name: string) => {
    const spaced = name.replaceAll(/([a-z\d])([A-Z])/g, "$1-$2").toLowerCase();
    return pattern.test(spaced) && !ABOUT_EXTENSION.test(spaced);
  };
};
const hasSecretWord = hasWord(SECRET_WORDS);
const hasLocalDataWord = hasWord(LOCAL_DATA_WORDS);

/** Whether a file or a folder of this name holds a sign-in or a key by convention. */
export const isSecretFileName = (name: string) =>
  (SECRET_NAME.test(name) || hasSecretWord(name)) && !EXAMPLE_NAME.test(name);

const LOCAL_DATA_NAME =
  /(?:\.(?:db3?|sqlite\d?|mdb|ldb|log|jsonl|ndjson|har|dump|bak)(?:[-.](?:wal|shm|journal|gz|\d+))*|^login data.*|^local state|^settings\.local\.json)$/i;

/** Whether a file of this name is what a program wrote for itself, such as a chat or a session. */
export const isLocalDataName = (name: string) =>
  LOCAL_DATA_NAME.test(name) || hasLocalDataWord(name);

/** Whether the text of a file is a database or a browser's cookies, whatever its name is. */
export function isLocalData(content: string) {
  // The start of a UTF-8 or UTF-16 file, as Latin-1 has it.
  const text = content.replaceAll("\0", "").replace(/^(?:\xef\xbb\xbf|\xff\xfe|\xfe\xff)/, "");
  return (
    text.startsWith("SQLite format 3") ||
    /^#(?: Netscape)? HTTP Cookie File/m.test(text) ||
    /^\S{1,300}\t(?:TRUE|FALSE)\t\S{1,300}\t(?:TRUE|FALSE)\t\d{1,20}\t\S/m.test(text) ||
    (/^\s{0,99}[[{]/.test(text) &&
      /"(?:httpOnly|hostOnly)"\s{0,9}:\s{0,9}(?:true|false)/.test(text) &&
      ['"domain"', '"name"', '"value"'].every((key) => text.includes(key)))
  );
}

const looksRandom = (value: string) =>
  /\d/.test(value) && /[a-z]/i.test(value) && new Set(value).size >= 10 && !/EXAMPLE/.test(value);
/** Some have no digit. */
const isMixedCase = (value: string) =>
  /[a-z]/.test(value) && /[A-Z]/.test(value) && new Set(value).size >= 10;
const isPassword = (value: string) =>
  /\d/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value);
const isUrlPassword = (value: string) => /\d/.test(value) && /[a-z]/i.test(value);
/** Not the name of a variable that holds it, and not a path on the web such as `/v1/api_keys`. */
const isRandomValue = (value: string) =>
  looksRandom(value) &&
  !/^\/(?:[a-z][a-z_-]*|v\d+)(?:\/(?:[a-z][a-z_-]*|v\d+))+\/?$/.test(value) &&
  !/^(?:process\.env|import\.meta\.env|Deno\.env|os\.environ|os\.getenv|env|secrets|vars)\.\w+$/.test(
    value,
  );
/** `name:password` in base64, which text such as `Basic Authentication` is not. */
const isBasicAuth = (value: string) =>
  /^[\x20-\x7e]+:[\x20-\x7e]+$/.test(Buffer.from(value, "base64").toString("latin1"));
const always = () => true;

const KEY_NAMES =
  "(?:api|access|account|auth|client|deploy|encryption|license|master|private|secret|service|session|shared|signing)[-_ ]?key|token|secret|passw(?:or)?d|passphrase|pwd|(?<![a-z])pass|credential";
/** Between a name and its value, also as Markdown writes it, bold, in backticks or in a table. */
const ASSIGNS = "[\"'`*_\\])]{0,4}\\s{0,8}(?:[:=|]|=>|:=)[*_]{0,3}\\s{0,8}[\"'`*_]{0,4}";

/**
 * Group 1 is what the check looks at. Text about keys has placeholders there, such as `xxxx`. A run
 * that something has to follow has a limit, so that one long line cannot take the scan forever.
 */
const SECRETS: ReadonlyArray<readonly [pattern: RegExp, check: (value: string) => boolean]> = [
  // Keys that start like no other text does.
  [/\bsk-(?:ant-|or-v1-|proj-|svcacct-|admin-)?([A-Za-z0-9_-]{32,})/g, looksRandom],
  [/\bgh[pousr]_([A-Za-z0-9]{36,})/g, looksRandom],
  [/\bgithub_pat_([A-Za-z0-9_]{50,})/g, looksRandom],
  [/\bgl(?:pat|oas|dt|rt|rtr|cbt|ptt|ft|imt|agent|soat|ffct|wt)-([\w.-]{20,})/g, looksRandom],
  [/\bxox[a-z]-([A-Za-z0-9%+/=-]{20,})/g, looksRandom],
  [/\bxapp-([A-Za-z0-9-]{20,})/g, looksRandom],
  [/\bhooks\.slack\.com\/(?:services|workflows|triggers)\/([\w/-]{20,})/g, looksRandom],
  [/\bdiscord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/(\d{5,30}\/[\w-]{30,})/g, looksRandom],
  [/(?<!\d)\d{8,10}:(AA[\w-]{32,})/g, looksRandom],
  [/\b(?:AKIA|ASIA)([0-9A-Z]{16})\b/g, looksRandom],
  [/\bAIza([\w-]{35})/g, looksRandom],
  [/\bya29\.([\w.-]{20,})/g, looksRandom],
  [/(?<![\w/])1\/\/0([\w-]{30,})/g, looksRandom],
  [/\bGOCSPX-([\w-]{20,})/g, looksRandom],
  [/\b(?:sk|rk|whsec)_(?:live_|test_)?([A-Za-z0-9]{24,})/g, looksRandom],
  [/\b(?:npm|gsk|r8|boat|dop_v1|lin_api|ntn|secret)_([A-Za-z0-9]{32,})/g, looksRandom],
  [/\b(?:phx|phc|rnd|vcp|fm2|nf[pcoub]|sbp|sntry[su])_([\w+/=-]{30,})/g, looksRandom],
  [/\bhf_([A-Za-z0-9]{30,})/g, isMixedCase],
  [/\bfigd_([\w-]{30,})/g, looksRandom],
  [/\bre_(\w{24,})/g, isPassword],
  [/\blsv2_(?:pt|sk)_(\w{30,})/g, looksRandom],
  [/\bpscale_(?:tkn|pw|oauth)_([\w.-]{30,})/g, looksRandom],
  [/\bnvapi-([\w-]{40,})/g, looksRandom],
  [/\bdp\.(?:pt|st|ct|sa|scim|audit)\.([\w.-]{30,})/g, looksRandom],
  [/\bNRAK-([A-Z0-9]{20,})/g, looksRandom],
  [/\bsb_secret_([\w-]{20,})/g, looksRandom],
  [/\bdckr_[po]at_([\w-]{20,})/g, looksRandom],
  [/\bshp(?:at|ca|pa|ss|ua|sa)_([A-Fa-f0-9]{32})/g, looksRandom],
  [/\bgl(?:c|sa)_([\w+/=]{30,})/g, looksRandom],
  [/\b(?:xai|pplx|tvly)-(?:dev-|prod-)?([\w-]{20,})/g, looksRandom],
  [/\bfc-([a-f0-9]{32})/g, looksRandom],
  [/\b(?:PMAK|CFPAT|pul)-([\w-]{30,})/g, looksRandom],
  [/\bpat([A-Za-z0-9]{14}\.[a-f0-9]{64})/g, looksRandom],
  [/\bAT(?:ATT|CTT|BB)([\w=-]{24,})/g, looksRandom],
  [/\bdapi([a-f0-9]{32})/g, looksRandom],
  [/\btskey-([\w-]{16,})/g, looksRandom],
  [/\bhv[sbr]\.([\w-]{20,})/g, looksRandom],
  [/\bops_(eyJ[\w+/=-]{40,})/g, looksRandom],
  [/\bA3-([A-Z0-9]{6}(?:-[A-Z0-9]{5,6}){4,5})/g, looksRandom],
  [/\bAGE-SECRET-KEY-(?:PQ-)?(1[A-Z0-9]{50,})/g, looksRandom],
  [/\bpypi-([\w-]{50,})/g, looksRandom],
  [/\bSG\.([\w-]{20,80}\.[\w-]{40,})/g, looksRandom],
  [/(?<![\w-])eyJ[\w-]{10,1000}\.(eyJ[\w-]{10,4000}\.[\w-]{10,})/g, looksRandom],
  [/(-----BEGIN [A-Z0-9 ]{0,30}PRIVATE KEY)/g, always],
  // The same in base64, as a Kubernetes file has it.
  [/(LS0tLS1CRUdJTi)/g, always],
  // Ways to hand over a sign-in.
  [/\bBearer\s{1,4}([\w.~+/-]{24,})/gi, looksRandom],
  [/\bBasic\s{1,4}([A-Za-z0-9+/]{8,400}={0,2})/gi, isBasicAuth],
  [/["']auth["']\s{0,4}:\s{0,4}["']([A-Za-z0-9+/]{8,400}={0,2})["']/gi, isBasicAuth],
  [/\b_auth(?:Token)?\s{0,4}=\s{0,4}["']?([\w+/=.-]{8,})/gi, isUrlPassword],
  [/:\/\/[^\s:/@"'`<>]{0,200}:([^\s/@"'`<>]{3,200})@/g, isUrlPassword],
  // A value next to a name that says what it is, in code, in a settings file or as an option.
  [new RegExp(`(?:${KEY_NAMES})s?${ASSIGNS}([\\w+=./-]{20,})`, "gi"), isRandomValue],
  [
    new RegExp(`--?(?:[a-z]+-)?(?:${KEY_NAMES})[ \\t]{1,4}["'\`]?([\\w+=./-]{20,})`, "gi"),
    isRandomValue,
  ],
  [
    new RegExp(
      `(?:passw(?:or)?d|passphrase|pwd|(?<![a-z])pass)${ASSIGNS}([^\\s"'\`*,;]{8,200})`,
      "gi",
    ),
    isPassword,
  ],
  // As in `dbPass`. Without upper and lower case it would be the end of a word such as `compass`.
  [
    new RegExp(`[a-z\\d]Pass${ASSIGNS}([^\\s"'\`*,;]{8,200})`, "g"),
    (value) => isPassword(value) || isRandomValue(value),
  ],
  // As `curl` takes it.
  [
    /\s(?:-[a-z]{0,5}u|--user)[\s=]{1,3}["']?(?!\+|https?:)[^\s"':]{1,100}:([^\s"'$<{][^\s"']{2,200})/gi,
    isUrlPassword,
  ],
];

/** Whether the text of a file holds something that looks like a key, a token or a password. */
export function hasSecret(content: string) {
  // UTF-16 has one in every second place.
  const text = content.replaceAll("\0", "");
  return SECRETS.some(([pattern, check]) =>
    text.matchAll(pattern).some(([, value]) => value !== undefined && check(value)),
  );
}
