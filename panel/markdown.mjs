// @ts-check

const AVATAR_DATA_URI_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/
const BARE_URL_RE =
  /https?:\/\/[^\s<>"')\]`\uff08\uff09\u3010\u3011\u300a\u300b\u300c\u300d\u300e\u300f\uff0c\u3002\uff1b\uff1a\uff01\uff1f\u3001]+/g

/**
 * Strictly escapes HTML special characters to prevent XSS injection.
 * @param {unknown} raw
 * @returns {string}
 */
export function escapeHtml(raw) {
  const str = typeof raw === 'string' ? raw : raw == null ? '' : String(raw)
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Whitelists only `http:` and `https:` external URLs.
 * @param {unknown} rawUrl
 * @returns {string | null}
 */
export function sanitizeExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return null
  }
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return null
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * Validates raster Base64 data URIs for Bot avatars (rejects `javascript:`, `svg+xml`, etc.).
 * @param {unknown} rawUri
 * @returns {string | null}
 */
export function sanitizeAvatarDataUri(rawUri) {
  if (typeof rawUri !== 'string') {
    return null
  }
  const trimmed = rawUri.trim()
  if (!AVATAR_DATA_URI_RE.test(trimmed)) {
    return null
  }
  return trimmed.replace(/\s+/g, '')
}

/**
 * Renders inline Markdown tokens on plain text with strict HTML escaping.
 * @param {string} rawText
 * @returns {string}
 */
function renderInlinePlainSegment(rawText) {
  if (!rawText) {
    return ''
  }
  /** @type {string[]} */
  const linkPlaceholders = []

  // Extract Markdown links [label](url) (including one level of bracketed task tags like [[PROJ-12] Title](item:12)).
  let withLinks = rawText.replace(
    /\[((?:[^\[\]]|\[[^\[\]]*\])+)\]\(([^)\s]+)\)/g,
    (_m, label, rawHref) => {
      const safeUrl = sanitizeExternalUrl(rawHref)
      const token = `\u0000L${linkPlaceholders.length}\u0000`
      if (safeUrl) {
        linkPlaceholders.push(
          `<a href="#" class="md-link" data-action="open-external" data-url="${escapeHtml(safeUrl)}" title="${escapeHtml(safeUrl)}">${escapeHtml(label)}</a>`
        )
      } else {
        linkPlaceholders.push(escapeHtml(label))
      }
      return token
    }
  )

  // Extract bare http(s) URLs outside already-tokenized Markdown links.
  withLinks = withLinks.replace(BARE_URL_RE, (matchedUrl) => {
    const cleaned = matchedUrl.replace(/[.,;:!?`）》】」』，。；：！？、]+$/, '')
    const trailing = matchedUrl.slice(cleaned.length)
    const safeUrl = sanitizeExternalUrl(cleaned)
    if (!safeUrl) {
      return matchedUrl
    }
    const token = `\u0000L${linkPlaceholders.length}\u0000`
    linkPlaceholders.push(
      `<a href="#" class="md-link" data-action="open-external" data-url="${escapeHtml(safeUrl)}" title="${escapeHtml(safeUrl)}">${escapeHtml(cleaned)}</a>`
    )
    return `${token}${trailing}`
  })

  // Escape all remaining characters so any raw HTML tags (<script>, <img onerror>, etc.) become inert text.
  let escaped = escapeHtml(withLinks)

  // Bold & italic on escaped text.
  escaped = escaped.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  escaped = escaped.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')

  // Restore sanitized link HTML tokens.
  return escaped.replace(/\u0000L(\d+)\u0000/g, (_m, idxStr) => {
    const idx = Number(idxStr)
    return linkPlaceholders[idx] ?? ''
  })
}

/**
 * Formats inline code spans and delegates non-code spans to `renderInlinePlainSegment`.
 * @param {string} line
 * @returns {string}
 */
export function formatInlineMarkdown(line) {
  if (!line) {
    return ''
  }
  let normalized = line
  const backtickCount = (normalized.match(/`/g) || []).length
  if (backtickCount % 2 === 1 && /`[^`\s]{1,40}$/.test(normalized)) {
    normalized = `${normalized}\``
  }
  const parts = normalized.split(/(`[^`]+`)/g)
  let out = ''
  for (const part of parts) {
    if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
      out += `<code class="md-code">${escapeHtml(part.slice(1, -1))}</code>`
    } else {
      out += renderInlinePlainSegment(part)
    }
  }
  return out
}

/**
 * Safely renders basic GitHub-flavored Markdown (headings, bold, italic, inline/fenced code,
 * lists, blockquotes, horizontal rules, sanitized links, and line breaks) with zero XSS exposure.
 * @param {string | null | undefined} rawMarkdown
 * @returns {string}
 */
export function renderSafeMarkdown(rawMarkdown) {
  if (typeof rawMarkdown !== 'string' || !rawMarkdown.trim()) {
    return ''
  }

  const lines = rawMarkdown.replace(/\r\n/g, '\n').split('\n')
  /** @type {string[]} */
  const blocks = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i++
      continue
    }

    // Fenced code block ```
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim()
      /** @type {string[]} */
      const codeLines = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) {
        i++
      }
      const langAttr = lang ? ` data-lang="${escapeHtml(lang)}"` : ''
      blocks.push(`<pre class="md-pre"${langAttr}><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
      continue
    }

    // Horizontal rule
    if (/^(?:---|\*\*\*|___)$/.test(trimmed)) {
      blocks.push('<hr class="md-hr" />')
      i++
      continue
    }

    // Heading (# to ####)
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      const level = Math.min(6, headingMatch[1].length + 2)
      blocks.push(`<h${level} class="md-h">${formatInlineMarkdown(headingMatch[2].trim())}</h${level}>`)
      i++
      continue
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      /** @type {string[]} */
      const quoteLines = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      blocks.push(
        `<blockquote class="md-quote">${quoteLines.map((ql) => formatInlineMarkdown(ql)).join('<br />')}</blockquote>`
      )
      continue
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      /** @type {string[]} */
      const items = []
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(`<li>${formatInlineMarkdown(lines[i].trim().replace(/^[-*+]\s+/, ''))}</li>`)
        i++
      }
      blocks.push(`<ul class="md-list">${items.join('')}</ul>`)
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      /** @type {string[]} */
      const items = []
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${formatInlineMarkdown(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`)
        i++
      }
      blocks.push(`<ol class="md-list">${items.join('')}</ol>`)
      continue
    }

    // Paragraph (coalesce consecutive plain lines)
    /** @type {string[]} */
    const paraLines = []
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].trim().startsWith('```') &&
      !/^(#{1,4})\s+/.test(lines[i].trim()) &&
      !lines[i].trim().startsWith('>') &&
      !/^[-*+]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim()) &&
      !/^(?:---|\*\*\*|___)$/.test(lines[i].trim())
    ) {
      paraLines.push(formatInlineMarkdown(lines[i].trim()))
      i++
    }
    if (paraLines.length > 0) {
      blocks.push(`<p class="md-p">${paraLines.join('<br />')}</p>`)
    }
  }

  return blocks.join('')
}
