// Shared by the Next server, the standalone SSE utilities, and the CJS MITM process.
const MASK = "[REDACTED]";
const MAX_DEPTH = 48;
const nativeStack = Object.getOwnPropertyDescriptor(new Error(), "stack")?.get;
const stackFormatter = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace")?.value;
const secretValue = /-----BEGIN [\w -]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w -]*PRIVATE KEY-----|$)|\b(?:Bearer|Basic)\s+(?!\[REDACTED\])[^\s"',;}]+|\b(?:sk-[\w-]+|AIza[\w-]+|gh[pousr]_[\w-]+|github_pat_[\w-]+|eyJ[\w-]*\.[\w-]*(?:\.[\w-]*){1,3})|(?<![\w])[a-f0-9]{24}(?![\w])/gi;
const absoluteUrl = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>\x60|]+|(?<![\w:/])\/\/[^\s"'<>\x60|]+/gi;
const relativeUrl = /(?<![\w:/])\/(?!\/)[^\s"'<>\x60|]+/g;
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

function secretField(key) {
  const normalized = decoded(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  return sensitiveNames.some(pattern => pattern.test(normalized));
}

// Preserve path text and origin while removing userinfo, query, and fragment.
// Inspect escaped path segments for recognizable values without decoding normal paths.
function safePath(input) {
  let hideNext = false;
  return input.split("/").map(segment => {
    const plain = decoded(segment);
    const safe = plain.replace(secretValue, MASK);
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

function redactText(value, depth, seen) {
  if (/^\s*[[{"]/.test(value)) {
    try { return JSON.stringify(visit(JSON.parse(value), depth + 1, seen)); } catch { /* free text */ }
  }
  const text = value.replace(absoluteUrl, withoutUrlSecrets).replace(relativeUrl, withoutUrlSecrets);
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
  return (safe + text.slice(offset)).replace(secretValue, MASK);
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
      return Object.fromEntries(Array.from(Headers.prototype.entries.call(value), ([k, v]) =>
        [k, secretField(k) ? MASK : visit(v, depth + 1, seen)]));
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
      out.push([redactText(key, depth, seen), secretField(key) || otp || (!nativeErrorStack && !Object.hasOwn(descriptor, "value"))
        ? MASK : visit(val, depth + 1, seen)]);
    }
    return Object.fromEntries(out);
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

module.exports = { redactLogValue, logText, logTarget };
