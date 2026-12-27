/**
 * Allowlist sanitizer for admin-published Terms / Privacy HTML (GitHub #26).
 *
 * The public /privacy and /terms pages render this HTML with
 * dangerouslySetInnerHTML to every visitor, logged out included. Only an admin
 * can publish, but a phished admin session (or any future lower-trust editor
 * role) would otherwise be able to serve script to everyone. So the HTML is
 * cleaned twice: on publish, so what is stored is already safe, and on read,
 * so versions published before this existed are covered too.
 *
 * The allowlist is what the published policies actually use (section, div,
 * h2/h4, p, ul/ol/li, strong/em, br, plus class for the .legal-doc styling)
 * and a little headroom for ordinary document markup. Links are limited to
 * http, https and mailto, so no javascript: URLs.
 */
const sanitizeHtml = require('sanitize-html');

const OPTIONS = {
  allowedTags: [
    'section', 'div', 'span', 'p', 'br', 'hr',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'ul', 'ol', 'li', 'strong', 'b', 'em', 'i', 'u', 'small',
    'blockquote', 'code', 'a',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
  ],
  allowedAttributes: {
    '*': ['class'],
    a: ['href', 'title', 'target', 'rel'],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowProtocolRelative: false,
  transformTags: {
    // A link opened in a new tab must not hand the opener to the new page.
    a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer' }, true),
  },
};

function sanitizeLegalHtml(html) {
  if (typeof html !== 'string') return '';
  return sanitizeHtml(html, OPTIONS);
}

module.exports = { sanitizeLegalHtml };
