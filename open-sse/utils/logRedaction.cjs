// Shared by the Next server, the standalone SSE utilities, and the CJS MITM process.
const MASK = "[REDACTED]";
const MAX_DEPTH = 48;
const nativeStack = Object.getOwnPropertyDescriptor(new Error(), "stack")?.get;
const stackFormatter = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace")?.value;
const secretValue = /-----BEGIN [\w -]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w -]*PRIVATE KEY-----|$)|\b(?:Bearer|Basic)\s+(?!\[REDACTED\])[^\s"',;}]+|\b(?:xox[baprs]-[\w-]+|sk-[\w-]+|AIza[\w-]+|gh[pousr]_[\w-]+|github_pat_[\w-]+|eyJ[\w-]*\.[\w-]*(?:\.[\w-]*){1,3})|(?<![\w])[a-f0-9]{24}(?![\w])/gi;
const embeddedSecret = /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{10,}|AIza[\w-]{30,}|(?:AKIA|ASIA)[a-z0-9]{16}|eyJ[\w-]{8,}(?:\.[\w-]{4,}){2}/gi;
const absoluteUrl = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>\x60|]+|(?<![\w:/])\/\/[^\s"'<>\x60|]+/gi;
const relativeUrl = /(?<![\w:/])\/(?!\/)[^\s"'<>\x60|]+/g;
const email = /(?<![\w.!#$%&'*+\-=?^`{|}~])[\w.!#$%&'*+\-=?^`{|}~]+@[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,}/gi;
const unsafeLabel = /[<>\\?#\x00-\x1f\x7f]|:\/\/|(?:^|[\s/])(?:\/{1,2}|\.{1,2}\/|~\/|[a-z]:\/|(?:data|mailto|otpauth(?:-migration)?):)/i;
// Dated model labels use short digit runs. Mask long mixed opaque suffixes.
const opaqueSuffix = /(?:^|[\s/@._-])(?=[a-z\d]{16,}(?![a-z\d]))(?=[a-z\d]*[a-z])[a-z\d]*\d{10,}(?![a-z\d])/i;
const labelField = /^(?:(?:raw|requested|routed|resolved|upstream|actual|pricing)?model(?:id|name|version)?|(?:previous)?responseid|(?:request|connection|session)?id|pricing(?:ref|reference|key)|tariff(?:ref|reference|key)|ref|combo)$/;
const pathSecret = /^(?:apikey|accesstoken|refreshtoken|proxytoken|recoverycode|resetpassword|password|secret)$/;
const authField = /(?:authorization|cookie)$/i;
const labeledField = /(?<![\w-])([a-z_][\w.-]{0,95}(?:[ \t]+(?:api[ \t]+key|key|code|codes|token|secret|assertion|verifier|response|password)){0,2})(["']?[ \t]*[:=][ \t]*)/gi;
const sensitiveNames = [
  /(?:authorization|cookie|passphrase|password|passwd|credentials?)$/,
  /(?:apikeys?|privatekey|keyciphertext|accesskeyid|secret)$/,
  /(?:token|(?:access|refresh|proxy|session)tokens)$/,
  /(?:authorization|cookie|passphrase|password|credential|apikey|privatekey|token|secret)(?:value|raw|hash|digest|ciphertext|encrypted|header|encoded|base64)$/,
  /(?:recovery(?:code|key|value|token|secret)?s?|backupcodes?|totp(?:code|secret)?|otp(?:code|secret)?)$/,
  /(?:codeverifier|authorizationcode|authcode|devicecode|usercode|sessionid|callbackproof|samlresponse|clientassertion)$/,
  /(?:proxy(?:auth|user|username))$/,
  /^(?:auth|xauth|bearer|jwt|pwd|codes|adminfactor|pendingfactor|samlassertion|oauthstate|newkey|currentkey)$/,
];

function decoded(text) {
  try { return decodeURIComponent(text); } catch { return text; }
}

function fieldName(key) {
  return decoded(key).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function secretField(key) {
  return sensitiveNames.some(pattern => pattern.test(fieldName(key)));
}

function logLabel(value) {
  if (typeof value !== "string") return MASK;
  const plain = decoded(value);
  return unsafeLabel.test(plain) || opaqueSuffix.test(plain) || plain.search(email) !== -1 ||
    redactSecrets(plain) !== plain ? MASK : value;
}

function redactLineLabels(value) {
  // Chat and stream summaries embed model identifiers in otherwise free-form lines.
  const hidden = new Set();
  function modelLabel(label) {
    const safe = logLabel(label);
    if (label !== safe) {
      hidden.add(label);
      const slash = label.indexOf("/");
      if (slash > 0 && logLabel(label.slice(slash + 1)) === MASK) hidden.add(label.slice(slash + 1));
    }
    return safe;
  }
  const result = value
    .replace(/(\bPOST )([^\r\n]+?)( → )([^\r\n]+?)(?= · |$)/gm,
      (_match, prefix, requested, arrow, routed) => prefix + modelLabel(requested) + arrow + modelLabel(routed))
    .replace(/(\b(?:ERROR|BLOCKED) \d+ · |\b(?:TOKEN REFRESHED|ABORTED) · | · (?=[^\r\n]+ · \d+ms$))([^\r\n]+?)(?= · |$)/gm,
      (_match, prefix, model) => prefix + modelLabel(model))
    .replace(/(\] (?:✗|⚡) )([^\r\n]+?)(?= · (?:ABORTED|ERROR:))/g,
      (_match, prefix, model) => prefix + modelLabel(model))
    .replace(/(\b[A-Z][A-Z0-9_-]* \| )([^\r\n]+?)(?= \| (?:\d+ msgs|conn=|blocked pipe:))/gi,
      (_match, prefix, model) => prefix + logLabel(model))
    .replace(/(\[DBG:CTRL\] )([^\r\n]+?)(?= \| disconnect=)/g, (_match, prefix, model) => prefix + logLabel(model))
    .replace(/(\b(?:Trying model \d+\/\d+: |(?:[Mm]odel|Panel) |empty-peek error on |smart-router selected |Judging \d+ answers with ))([^\r\n]+?)(?= (?:succeeded|returned|failed|rejected|transient|threw|timed|dropped|ok|unparseable|\(confidence:)|, returning|$)/gm,
      (_match, prefix, model) => prefix + logLabel(model))
    .replace(/(\b(?:Combo|model|session) ")([^"\r\n]*)(")/gi,
      (_match, prefix, label, quote) => prefix + logLabel(label) + quote)
    .replace(/(\b(?:fallback to order: |panel=\d+ )\[)([^\r\n]*?)(\])(?= \||$)/gm,
      (_match, prefix, labels, bracket) => prefix + labels.split(", ").map(logLabel).join(", ") + bracket);
  // A provider error can repeat the same model in its diagnostic text.
  let safe = result;
  for (const label of hidden) safe = safe.replaceAll(label, MASK);
  return safe;
}

function redactLabelFields(value) {
  const fields = /(?<![\w./@-])([\w.-]+)["']?[ \t]*[:=][ \t]*/g;
  const unquotedLabel = /[^\s,;|}\]]+/y;
  let offset = 0;
  let result = "";
  for (let match; (match = fields.exec(value)); ) {
    if (!labelField.test(fieldName(match[1].split(".").at(-1)))) continue;
    const start = fields.lastIndex;
    if (value[start] === "[" || value[start] === "{") continue;
    const quote = /^["']/.test(value[start] || "") ? value[start] : "";
    unquotedLabel.lastIndex = start;
    const end = quote ? valueEnd(value, start, match[1]) : start + (unquotedLabel.exec(value)?.[0].length ?? 0);
    const raw = value.slice(start, end);
    const label = quote ? raw.slice(1, raw.endsWith(quote) ? -1 : undefined) : raw;
    fields.lastIndex = end;
    if (logLabel(label) === label) continue;
    result += value.slice(offset, start) + quote + MASK + quote;
    offset = end;
  }
  return result + value.slice(offset);
}

// Preserve path text and origin while removing userinfo, query, and fragment.
// Inspect escaped path segments for recognizable values without decoding normal paths.
function safePath(input) {
  let hideNext = false;
  return input.split("/").map(segment => {
    const plain = decoded(segment);
    const safe = plain.replace(secretValue, MASK).replace(embeddedSecret, MASK);
    const result = (hideNext && segment) || plain !== safe ? MASK : segment;
    hideNext = pathSecret.test(plain.toLowerCase().replace(/[-_]/g, ""));
    return result;
  }).join("/");
}

function withoutUrlSecrets(url) {
  if (/^otpauth(?:-migration)?:/i.test(url)) return MASK;
  const head = url.split(/[?#]/, 1)[0];
  const prefix = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.exec(head)?.[0];
  if (!prefix) return safePath(head);
  const slash = head.indexOf("/", prefix.length);
  const end = slash === -1 ? head.length : slash;
  const authority = head.slice(prefix.length, end);
  return prefix + authority.slice(authority.lastIndexOf("@") + 1) + safePath(head.slice(end));
}

function valueEnd(text, start, key) {
  if (text.startsWith(MASK, start)) return start + MASK.length;
  const first = text[start];
  if (first === '"' || first === "'" || first === "{" || first === "[") {
    let depth = 0;
    let quote = "";
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) {
          quote = "";
          if (depth === 0) return i + 1;
        }
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === "{" || c === "[") {
        depth++;
      } else if ((c === "}" || c === "]") && --depth === 0) {
        return i + 1;
      }
    }
    return text.length; // A partial structured value has no trustworthy boundary.
  }
  const end = authField.test(key) ? /[\r\n]/g : /[\r\n}|\])]|[ \t,&;]+(?=[\w.-]+[ \t]*[:=])/g;
  end.lastIndex = start;
  return end.exec(text)?.index ?? text.length;
}

function redactSecrets(text) {
  // Do assignments before value patterns so schemes and cookie pairs are consumed together.
  const fields = new RegExp(labeledField);
  let offset = 0;
  let safe = "";
  for (let match; (match = fields.exec(text)); ) {
    const [, key] = match;
    if (!secretField(key) && !(key.toLowerCase() === "code" && /^(?:"|')?\d{6}(?!\d)/.test(text.slice(fields.lastIndex)))) continue;
    const quote = /^['"]/.test(text[fields.lastIndex] || "") ? text[fields.lastIndex] : "";
    safe += text.slice(offset, fields.lastIndex) + quote + MASK + quote;
    offset = fields.lastIndex = valueEnd(text, fields.lastIndex, key);
  }
  return (safe + text.slice(offset)).replace(secretValue, MASK).replace(embeddedSecret, MASK);
}

function redactText(value, depth, seen) {
  if (/^\s*[[{"]/.test(value)) {
    try { return JSON.stringify(visit(JSON.parse(value), depth + 1, seen)); } catch { /* free text */ }
  }
  const text = redactLabelFields(redactLineLabels(value)).replace(absoluteUrl, withoutUrlSecrets).replace(relativeUrl, withoutUrlSecrets);
  return redactSecrets(text).replace(email, MASK);
}

// Different labels can redact to the same key. Keep their counts separate.
function distinctEntries(entries) {
  const result = Object.create(null);
  let ordinal = 0;
  for (const [key, value] of entries) {
    let label = key;
    while (Object.hasOwn(result, label)) label = MASK + " " + (++ordinal);
    result[label] = value;
  }
  return { ...result };
}

function visit(value, depth, seen) {
  if (depth > MAX_DEPTH) return MASK;
  if (typeof value === "string") return redactText(value, depth, seen);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return MASK;
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (typeof URL === "function" && value instanceof URL)
      return withoutUrlSecrets(URL.prototype.toString.call(value));
    if (typeof Headers === "function" && value instanceof Headers)
      return distinctEntries(Array.from(Headers.prototype.entries.call(value), ([k, v]) =>
        [logLabel(k), secretField(k) ? MASK : visit(v, depth + 1, seen)]));
    if (typeof ArrayBuffer === "function" && (ArrayBuffer.isView(value) || value instanceof ArrayBuffer))
      return MASK;
    if (value instanceof Date) return Date.prototype.toJSON.call(value);

    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Array.isArray(value)) {
      const length = descriptors.length.value;
      const result = new Array(length);
      for (const k of Object.keys(descriptors)) {
        if (!/^(?:0|[1-9]\d*)$/.test(k)) continue;
        const mask = length === 2 && k === "1" && typeof descriptors[0]?.value === "string" &&
          /^[\w-]+$/.test(descriptors[0].value) && secretField(descriptors[0].value);
        result[k] = mask || !Object.hasOwn(descriptors[k], "value") ? MASK : visit(descriptors[k].value, depth + 1, seen);
      }
      return result;
    }

    const error = value instanceof Error;
    const authCode = !error && Object.keys(descriptors).some(k =>
      /^(?:password|codeverifier|callbackproof|samlresponse|redirecturi)$/i.test(k.replace(/[-_]/g, "")));
    const out = [];
    if (error && !Object.hasOwn(descriptors, "name")) {
      // Built-in error names are usually inherited. Do not call a custom getter.
      const name = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(value), "name")?.value;
      out.push(["name", typeof name === "string" ? redactText(name, depth, seen) : "Error"]);
    }
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!descriptor.enumerable && !(error && /^(?:name|message|stack|cause|errors|code)$/.test(key))) continue;
      // Newer Node versions expose stack through a shared native accessor.
      // Preserve it only when the error's labels and stack formatter are plain.
      const nativeErrorStack = error && key === "stack" && !!nativeStack && descriptor.get === nativeStack &&
        Object.getOwnPropertyDescriptor(Error, "prepareStackTrace")?.value === stackFormatter &&
        !descriptors.name?.get && !descriptors.message?.get &&
        !Object.getOwnPropertyDescriptor(Object.getPrototypeOf(value), "name")?.get &&
        !Object.getOwnPropertyDescriptor(Object.getPrototypeOf(value), "message")?.get;
      const val = nativeErrorStack ? nativeStack.call(value) : descriptor.value;
      const otp = key === "code" && (authCode ||
        /^(?:\d{6}|[a-f0-9]{24})$/i.test(typeof val === "string" || typeof val === "number" ? String(val) : ""));
      const safeKey = logLabel(key) === MASK ? MASK : redactText(key, depth, seen);
      const isLabel = labelField.test(fieldName(key));
      const hidden = secretField(key) || otp || (!nativeErrorStack && !Object.hasOwn(descriptor, "value")) ||
        (isLabel && val && typeof val === "object");
      const safeValue = hidden ? MASK : isLabel && typeof val === "string" ? logLabel(val) : visit(val, depth + 1, seen);
      out.push([safeKey, safeValue]);
    }
    return distinctEntries(out);
  } catch {
    return MASK;
  } finally {
    seen.delete(value);
  }
}

function redactLogValue(value) {
  return visit(value, 0, new WeakSet());
}

function logText(value) {
  const safe = redactLogValue(value);
  return typeof safe === "string" ? safe : JSON.stringify(safe) ?? "";
}

function logTarget(value) {
  return logText(typeof value === "string" ? withoutUrlSecrets(value) : value);
}

module.exports = { redactLogValue, logText, logTarget, logLabel };
