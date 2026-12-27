// Allow-list HTML sanitizer for LLM-generated HTML (SENT-W52-14).
//
// The input is parsed into an inert document with DOMParser (scripts do not
// execute and resources are not fetched), the tree is walked, and only
// allow-listed tags and attributes survive. Tags outside the allow-list are
// either dropped together with their content (script/style/svg/iframe/...)
// or unwrapped (unknown benign tags). URLs are allow-listed to
// http(s)/mailto/in-page fragment/same-origin paths, and inline styles are
// reduced to a small set of inert presentational properties.
//
// No dependency is required (no DOMPurify). If no DOM implementation exists
// (e.g. a non-browser runtime) the input is escaped and returned as text so
// raw markup is never returned.

const ALLOWED_TAGS = new Set([
  'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'col', 'colgroup',
  'dd', 'del', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'footer',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'i', 'ins', 'li',
  'mark', 'ol', 'p', 'pre', 's', 'section', 'small', 'span', 'strong', 'sub',
  'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
]);

// Elements removed together with their whole subtree. Anything not in
// ALLOWED_TAGS and not listed here is unwrapped (children kept and sanitized).
const DROP_WITH_CONTENT = new Set([
  'applet', 'area', 'audio', 'base', 'basefont', 'bgsound', 'button', 'canvas',
  'dialog', 'embed', 'fieldset', 'form', 'frame', 'frameset', 'head', 'iframe',
  'img', 'input', 'keygen', 'label', 'link', 'map', 'marquee', 'math', 'meta',
  'noembed', 'noframes', 'noscript', 'object', 'optgroup', 'option', 'param',
  'picture', 'plaintext', 'portal', 'script', 'select', 'source', 'style', 'svg',
  'template', 'textarea', 'title', 'track', 'video', 'xmp',
]);

const ALLOWED_URL_PROTOCOLS = ['http:', 'https:', 'mailto:'];

const ALLOWED_STYLE_PROPS = new Set([
  'background-color', 'border', 'border-bottom', 'border-collapse', 'border-color',
  'border-left', 'border-radius', 'border-right', 'border-style', 'border-top',
  'border-width', 'color', 'font-size', 'font-style', 'font-weight',
  'letter-spacing', 'line-height', 'margin', 'margin-bottom', 'margin-left',
  'margin-right', 'margin-top', 'max-width', 'padding', 'padding-bottom',
  'padding-left', 'padding-right', 'padding-top', 'text-align', 'text-decoration',
  'text-transform', 'vertical-align', 'white-space', 'width',
]);

const MAX_STYLE_VALUE_LENGTH = 100;
const STYLE_VALUE_RE = /^[a-zA-Z0-9\s#%.,()\-+]+$/;
const UNSAFE_STYLE_RE = /url\s*\(|expression\s*\(|javascript\s*:|@import|behavior\s*:|-moz-binding|var\s*\(|env\s*\(|attr\s*\(|image-set\s*\(/i;

const escapeHtml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const sanitizeUrl = (rawValue) => {
  if (typeof rawValue !== 'string') return null;
  // Browsers ignore control characters and surrounding whitespace when
  // resolving a URL, so strip them before deciding on the scheme.
  const cleaned = rawValue.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim();
  if (!cleaned) return null;
  const schemeMatch = cleaned.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (schemeMatch) {
    return ALLOWED_URL_PROTOCOLS.includes(`${schemeMatch[1].toLowerCase()}:`) ? cleaned : null;
  }
  // Scheme-less: allow in-page fragments and same-origin absolute paths only
  // (reject protocol-relative '//host', backslash variants such as '/\evil.com'
  // which browsers normalise to '//evil.com', and bare relative paths).
  if (cleaned.includes('\\')) return null;
  if (cleaned.startsWith('#')) return cleaned;
  if (cleaned.startsWith('/') && !cleaned.startsWith('//')) return cleaned;
  return null;
};

const sanitizeStyle = (rawValue) => {
  if (typeof rawValue !== 'string') return '';
  const declarations = [];
  for (const declaration of rawValue.split(';')) {
    const separator = declaration.indexOf(':');
    if (separator === -1) continue;
    const prop = declaration.slice(0, separator).trim().toLowerCase();
    const value = declaration.slice(separator + 1).trim();
    if (!prop || !value) continue;
    if (!ALLOWED_STYLE_PROPS.has(prop)) continue;
    if (value.length > MAX_STYLE_VALUE_LENGTH) continue;
    if (UNSAFE_STYLE_RE.test(value)) continue;
    if (!STYLE_VALUE_RE.test(value)) continue;
    declarations.push(`${prop}: ${value}`);
  }
  return declarations.join('; ');
};

const sanitizeAttributes = (el, tag) => {
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase();
    if (tag === 'a' && name === 'href') {
      const safeUrl = sanitizeUrl(attr.value);
      if (safeUrl) el.setAttribute('href', safeUrl);
      else el.removeAttribute(attr.name);
      continue;
    }
    if ((tag === 'td' || tag === 'th') && (name === 'colspan' || name === 'rowspan')) {
      if (/^\d{1,3}$/.test(attr.value.trim()) && Number(attr.value) > 0) {
        el.setAttribute(name, attr.value.trim());
      } else {
        el.removeAttribute(attr.name);
      }
      continue;
    }
    if (tag === 'th' && name === 'scope') {
      const scope = attr.value.trim().toLowerCase();
      if (['row', 'col', 'rowgroup', 'colgroup'].includes(scope)) el.setAttribute('scope', scope);
      else el.removeAttribute(attr.name);
      continue;
    }
    if (name === 'title') continue;
    if (name === 'style') {
      const safeStyle = sanitizeStyle(attr.value);
      if (safeStyle) el.setAttribute('style', safeStyle);
      else el.removeAttribute(attr.name);
      continue;
    }
    // Everything else (on*, src, srcset, formaction, srcdoc, xlink:href, ...) is removed.
    el.removeAttribute(attr.name);
  }
};

const sanitizeChildren = (parent) => {
  for (const node of Array.from(parent.childNodes)) {
    if (node.nodeType === 1) {
      const tag = (node.localName || node.tagName || '').toLowerCase();
      if (DROP_WITH_CONTENT.has(tag)) {
        node.remove();
        continue;
      }
      sanitizeChildren(node);
      if (!ALLOWED_TAGS.has(tag)) {
        // Unwrap: keep the sanitized children, drop the element itself.
        while (node.firstChild) parent.insertBefore(node.firstChild, node);
        node.remove();
        continue;
      }
      sanitizeAttributes(node, tag);
    } else if (node.nodeType !== 3) {
      // Drop comments, CDATA and processing instructions.
      node.remove();
    }
  }
};

export function sanitizeHtml(html) {
  if (!html || typeof html !== "string") return "";
  if (typeof DOMParser === "undefined") {
    // No DOM available: never return raw markup.
    return escapeHtml(html);
  }
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (!doc || !doc.body) return escapeHtml(html);
  sanitizeChildren(doc.body);
  return doc.body.innerHTML;
}
