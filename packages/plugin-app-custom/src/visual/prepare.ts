import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"

export const visualLimits = {
  maxTitleLength: 200,
  minHeight: 80,
  maxHeight: 2000,
  maxInlineHtmlBytes: 512_000,
  maxFileHtmlBytes: 5 * 1024 * 1024,
  maxImageBytes: 5 * 1024 * 1024,
  maxDocumentBytes: 12 * 1024 * 1024,
} as const

export type PrepareVisualInput = {
  readonly title: string
  readonly html?: string
  readonly path?: string
  readonly height: number
}

export type PreparedVisual = {
  readonly title: string
  readonly height: number
  readonly html: string
}

const themeFallbackCss = `:root {
  color-scheme: dark;
  --background: #111318;
  --foreground: #eceef2;
  --card: #181b22;
  --card-foreground: #eceef2;
  --muted: #222631;
  --muted-foreground: #9ba3b4;
  --border: #2c3140;
  --accent: #4c8dff;
  --accent-foreground: #ffffff;
  --success: #34c77b;
  --warning: #f5b942;
  --destructive: #f05a5a;
  --info: #4fb3ff;
  --code-background: #161920;
  --code-foreground: #dde2ec;
  --chart-1: #5b9bff;
  --chart-2: #34c77b;
  --chart-3: #f5b942;
  --chart-4: #b57bff;
  --chart-5: #f06595;
  --chart-6: #3bc9db;
  --radius: 10px;
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
  --font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: light) {
  :root {
    color-scheme: light;
    --background: #ffffff;
    --foreground: #14171f;
    --card: #f5f6f9;
    --card-foreground: #14171f;
    --muted: #eceff4;
    --muted-foreground: #5c6578;
    --border: #d9dee8;
    --accent: #2563eb;
    --accent-foreground: #ffffff;
    --success: #16a34a;
    --warning: #d97706;
    --destructive: #dc2626;
    --info: #0284c7;
    --code-background: #f3f4f6;
    --code-foreground: #1f2430;
    --chart-1: #2563eb;
    --chart-2: #16a34a;
    --chart-3: #d97706;
    --chart-4: #7c3aed;
    --chart-5: #db2777;
    --chart-6: #0891b2;
  }
}`

const baseCss = `html {
  box-sizing: border-box;
  padding: 4px;
  background: transparent;
  color: var(--foreground);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  -webkit-text-size-adjust: 100%;
  overflow-x: hidden;
  scrollbar-width: none;
  height: auto !important;
  min-height: 0 !important;
}
html::-webkit-scrollbar {
  display: none;
}
body {
  display: flow-root;
  margin: 0;
  background: transparent;
  height: auto !important;
  min-height: 0 !important;
}
*, *::before, *::after {
  box-sizing: inherit;
}
code, kbd, pre, samp {
  font-family: var(--font-mono);
}
:where(:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
:where(img:not(a[href] img, button img)) {
  cursor: zoom-in;
}
img, canvas, svg {
  max-width: 100%;
}`

const bootstrapScript = `(function(){
  var hasThemeListener = false;
  var initialThemeApplied = false;

  if (typeof window.addEventListener === "function") {
    var origAddEventListener = window.addEventListener;
    window.addEventListener = function(type, listener) {
      if (type === "myagents:themechange" && listener) {
        hasThemeListener = true;
      }
      return origAddEventListener.apply(this || window, arguments);
    };
  }

  function post(payload) {
    try {
      var h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.myagentsVisual;
      if (h && typeof h.postMessage === "function") h.postMessage(payload);
    } catch (_) {}
  }

  function applyThemeInternal(theme, isInitial) {
    if (!theme || typeof theme !== "object") return "applied";
    var appearance = theme.appearance === "light" ? "light" : theme.appearance === "dark" ? "dark" : null;
    if (!appearance) return "applied";
    var vars = theme.variables && typeof theme.variables === "object" ? theme.variables : {};
    var decls = ["color-scheme:" + appearance];
    var keys = Object.keys(vars);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (!/^--[a-z0-9-]+$/.test(k)) continue;
      var raw = vars[k];
      if (typeof raw !== "string") continue;
      var val = raw.replace(/[;{}<>]/g, "").trim();
      if (!val) continue;
      decls.push(k + ":" + val);
    }
    var style = document.getElementById("myagents-theme");
    if (!style) {
      style = document.createElement("style");
      style.id = "myagents-theme";
      (document.head || document.documentElement).appendChild(style);
    }
    style.textContent = ":root{" + decls.join(";") + ";}";
    if (isInitial) {
      initialThemeApplied = true;
      return "applied";
    }
    try {
      window.dispatchEvent(new CustomEvent("myagents:themechange", { detail: { appearance: appearance, variables: vars } }));
    } catch (_) {}
    var hasCanvas = typeof document.querySelector === "function" && document.querySelector("canvas") !== null;
    if (hasCanvas && !hasThemeListener) return "reload";
    return "applied";
  }

  function applyTheme(theme) {
    return applyThemeInternal(theme, false);
  }

  window.__myAgentsApplyTheme = applyTheme;
  if (window.__myAgentsInitialTheme && !initialThemeApplied) {
    applyThemeInternal(window.__myAgentsInitialTheme, true);
  }

  window.addEventListener("message", function(event) {
    var data = event && event.data;
    if (data && typeof data === "object" && data.type === "myagents.theme") applyTheme(data);
  });

  var lastHeight = 0;
  var scheduled = false;

  function measureNow() {
    scheduled = false;
    var body = document.body;
    var root = document.documentElement;
    if (!body || !root) return;
    var cs = window.getComputedStyle(root);
    var padTop = parseFloat(cs.paddingTop) || 0;
    var padBottom = parseFloat(cs.paddingBottom) || 0;
    var bodyHeight = Math.max(body.scrollHeight, body.getBoundingClientRect().height);
    var height = Math.ceil(padTop + padBottom + bodyHeight);
    if (height > 0 && height !== lastHeight) {
      lastHeight = height;
      post({ type: "size", height: height });
    }
  }

  function measure() {
    if (scheduled) return;
    scheduled = true;
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(measureNow);
    } else {
      measureNow();
    }
  }

  var observing = false;
  function startObserving() {
    if (observing || !document.body) return;
    observing = true;
    if (typeof ResizeObserver === "function") {
      var ro = new ResizeObserver(measure);
      ro.observe(document.body);
      if (document.documentElement) ro.observe(document.documentElement);
    }
    measureNow();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startObserving);
  } else {
    startObserving();
  }
  window.addEventListener("load", measure);
  window.addEventListener("resize", measure);
  if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === "function") {
    document.fonts.ready.then(measure);
  }

  document.addEventListener("click", function(event) {
    if (!event.isTrusted) return;
    var target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    var anchor = target.closest("a[href]");
    if (anchor) {
      var rawHref = (anchor.getAttribute("href") || "").trim();
      if (!rawHref || rawHref.charAt(0) === "#") return;
      try {
        var url = new URL(rawHref, window.location.href);
        if (url.protocol !== "http:" && url.protocol !== "https:") return;
        var samePage =
          url.origin === window.location.origin &&
          url.pathname === window.location.pathname &&
          url.search === window.location.search &&
          url.hash !== "";
        if (samePage) return;
        event.preventDefault();
        post({ type: "link", url: url.href });
      } catch (_) {}
      return;
    }

    var img = target.closest("img");
    if (!img || img.closest("a[href], button")) return;
    var src = img.currentSrc || img.getAttribute("src") || "";
    if (src.indexOf("data:image/") !== 0) return;
    var nodes = document.querySelectorAll("img");
    var images = [];
    var index = -1;
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (node.closest("a[href], button")) continue;
      var nodeSrc = node.currentSrc || node.getAttribute("src") || "";
      if (nodeSrc.indexOf("data:image/") !== 0) continue;
      if (node === img) index = images.length;
      var name = (node.getAttribute("alt") || node.getAttribute("title") || "").trim();
      images.push({ src: nodeSrc, name: name });
    }
    if (index < 0) return;
    post({ type: "image", src: src, name: images[index].name, images: images, index: index });
  }, true);
})();`

const viewportHeightUnit = /(?<![a-zA-Z0-9_-])(?:\d+(?:\.\d+)?|\.\d+)\s*(?:vh|svh|lvh|dvh|vb)(?![a-zA-Z0-9_-])/i
const templateViewportHeightUnit = /\$\{[^}]*\}\s*(?:vh|svh|lvh|dvh|vb)(?![a-zA-Z0-9_-])/i
const inertRawTextTags = new Set(["textarea", "title", "xmp", "iframe", "noscript", "noembed", "noframes"])

export const prepareVisual = Effect.fn("Visual.prepare")(function* (input: PrepareVisualInput) {
  const title = input.title.trim()
  if (title.length === 0 || title.length > visualLimits.maxTitleLength) {
    return yield* new Tool.Error({
      message: `Visual title must be between 1 and ${visualLimits.maxTitleLength} non-whitespace characters.`,
    })
  }

  const height = Math.min(visualLimits.maxHeight, Math.max(visualLimits.minHeight, Math.round(input.height)))

  const hasHtml = input.html !== undefined
  const hasPath = input.path !== undefined
  if (hasHtml === hasPath) {
    return yield* new Tool.Error({
      message: "Provide either 'html' or 'path', not both and not neither.",
    })
  }

  const rawHtml = hasPath ? yield* readHtmlFile(input.path!) : yield* validateInlineHtml(input.html!)

  const scan = scanDocument(rawHtml)
  const offendingUnit = findForbiddenViewportUnit(scan)
  if (offendingUnit) {
    return yield* new Tool.Error({
      message: `Viewport height unit "${offendingUnit}" is not allowed in inline visuals because the container resizes to fit its content. Use content-driven height or fixed pixel heights (px) instead.`,
    })
  }

  // Inject head bootstrap before inlining local images so the head scan never traverses multi-megabyte base64 data.
  const bootstrapped = injectBootstrap(rawHtml, scan)
  const finalHtml = yield* inlineLocalImages(bootstrapped)

  const finalBytes = Buffer.byteLength(finalHtml, "utf8")
  if (finalBytes > visualLimits.maxDocumentBytes) {
    return yield* new Tool.Error({
      message: `Prepared visual is ${(finalBytes / 1024 / 1024).toFixed(1)} MiB after inlining images, exceeding the ${visualLimits.maxDocumentBytes / 1024 / 1024} MiB limit. Reduce image sizes or count.`,
    })
  }

  return { title, height, html: finalHtml } satisfies PreparedVisual
})

const validateInlineHtml = Effect.fnUntraced(function* (html: string) {
  const bytes = Buffer.byteLength(html, "utf8")
  if (bytes === 0 || html.trim().length === 0) {
    return yield* new Tool.Error({ message: "'html' must not be empty." })
  }
  if (bytes > visualLimits.maxInlineHtmlBytes) {
    return yield* new Tool.Error({
      message: `'html' is ${bytes} bytes, exceeding the ${visualLimits.maxInlineHtmlBytes}-byte inline limit. Write the document to an .html file and pass 'path', or reduce its size.`,
    })
  }
  return html
})

const readHtmlFile = Effect.fnUntraced(function* (filePath: string) {
  if (!path.isAbsolute(filePath)) {
    return yield* new Tool.Error({ message: `'path' must be an absolute path to an .html or .htm file: ${filePath}` })
  }
  if (!/\.html?$/i.test(filePath)) {
    return yield* new Tool.Error({ message: `'path' must end with .html or .htm: ${filePath}` })
  }

  const stat = yield* Effect.tryPromise(() => fs.stat(filePath)).pipe(
    Effect.mapError(() => new Tool.Error({ message: `HTML file not found or unreadable: ${filePath}` })),
  )
  if (!stat.isFile()) {
    return yield* new Tool.Error({ message: `Path is not a regular file: ${filePath}` })
  }
  if (stat.size === 0) {
    return yield* new Tool.Error({ message: `HTML file is empty: ${filePath}` })
  }
  if (stat.size > visualLimits.maxFileHtmlBytes) {
    return yield* new Tool.Error({
      message: `HTML file is ${(stat.size / 1024 / 1024).toFixed(1)} MiB, exceeding the ${visualLimits.maxFileHtmlBytes / 1024 / 1024} MiB limit: ${filePath}`,
    })
  }

  const raw = yield* Effect.tryPromise(() => Bun.file(filePath).text()).pipe(
    Effect.mapError(() => new Tool.Error({ message: `Could not read HTML file: ${filePath}` })),
  )
  const leading = raw.replace(/^\uFEFF/, "").trimStart()
  if (!/^<!doctype\s+html\b|^<html(?=[\s/>]|$)/i.test(leading)) {
    return yield* new Tool.Error({
      message: `File must be a complete HTML document starting with <!doctype html> or <html>: ${filePath}`,
    })
  }
  return raw
})

type ParsedAttr = {
  readonly name: string
  readonly value: string
  readonly valueStart: number
  readonly valueEnd: number
  readonly quoted: boolean
}

type DocumentScan = {
  readonly doctypeEnd?: number
  readonly htmlOpenEnd?: number
  readonly headOpenEnd?: number
  readonly hasCharsetMeta: boolean
  readonly hasViewportMeta: boolean
  readonly styleBlocks: readonly string[]
  readonly styleAttrs: readonly string[]
  readonly scriptBlocks: readonly string[]
}

function scanDocument(html: string): DocumentScan {
  let doctypeEnd: number | undefined
  let htmlOpenEnd: number | undefined
  let headOpenEnd: number | undefined
  let hasCharsetMeta = false
  let hasViewportMeta = false
  const styleBlocks: string[] = []
  const styleAttrs: string[] = []
  const scriptBlocks: string[] = []

  let templateDepth = 0
  let i = 0
  const len = html.length

  while (i < len) {
    const lt = html.indexOf("<", i)
    if (lt < 0) break

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4)
      i = end < 0 ? len : end + 3
      continue
    }

    if (html.startsWith("<!", lt)) {
      const gt = html.indexOf(">", lt + 2)
      if (gt < 0) break
      if (templateDepth === 0 && doctypeEnd === undefined && /^<!doctype\s+html\b/i.test(html.slice(lt, gt + 1))) {
        doctypeEnd = gt + 1
      }
      i = gt + 1
      continue
    }

    if (html.startsWith("<?", lt)) {
      const gt = html.indexOf(">", lt + 2)
      i = gt < 0 ? len : gt + 1
      continue
    }

    const parsed = parseTag(html, lt)
    if (!parsed) {
      i = lt + 1
      continue
    }

    if (parsed.closing) {
      if (parsed.name === "template" && templateDepth > 0) templateDepth -= 1
      i = parsed.end
      continue
    }

    if (parsed.name === "script") {
      const close = findRawTextEnd(html, parsed.end, "script")
      if (templateDepth === 0) scriptBlocks.push(html.slice(parsed.end, close.contentEnd))
      i = close.tagEnd
      continue
    }

    if (parsed.name === "style") {
      const close = findRawTextEnd(html, parsed.end, "style")
      if (templateDepth === 0) styleBlocks.push(html.slice(parsed.end, close.contentEnd))
      i = close.tagEnd
      continue
    }

    if (parsed.name === "template") {
      if (!parsed.selfClosing) templateDepth += 1
      i = parsed.end
      continue
    }

    if (inertRawTextTags.has(parsed.name)) {
      if (templateDepth === 0) {
        for (const attr of parsed.attrs) {
          if (attr.name === "style" && attr.value.length > 0) styleAttrs.push(decodeBasicEntities(attr.value))
        }
      }
      i = findRawTextEnd(html, parsed.end, parsed.name).tagEnd
      continue
    }

    if (templateDepth === 0) {
      if (parsed.name === "html" && htmlOpenEnd === undefined) htmlOpenEnd = parsed.end
      if (parsed.name === "head" && headOpenEnd === undefined) headOpenEnd = parsed.end
      if (parsed.name === "meta") {
        const hasCharset = parsed.attrs.some((attr) => attr.name === "charset")
        if (hasCharset) hasCharsetMeta = true
        const metaName = parsed.attrs.find((attr) => attr.name === "name")
        if (metaName && metaName.value.trim().toLowerCase() === "viewport") hasViewportMeta = true
      }
      for (const attr of parsed.attrs) {
        if (attr.name === "style" && attr.value.length > 0) styleAttrs.push(decodeBasicEntities(attr.value))
      }
    }

    i = parsed.end
  }

  return {
    doctypeEnd,
    htmlOpenEnd,
    headOpenEnd,
    hasCharsetMeta,
    hasViewportMeta,
    styleBlocks,
    styleAttrs,
    scriptBlocks,
  }
}

function findForbiddenViewportUnit(scan: DocumentScan): string | undefined {
  for (const css of scan.styleBlocks) {
    const found = viewportHeightUnit.exec(stripCssComments(css))
    if (found) return found[0]
  }
  for (const styleAttr of scan.styleAttrs) {
    const found = viewportHeightUnit.exec(stripCssComments(styleAttr))
    if (found) return found[0]
  }
  for (const script of scan.scriptBlocks) {
    for (const literal of extractJsStrings(script)) {
      const cleaned = stripCssComments(literal.value)
      const found = viewportHeightUnit.exec(cleaned)
      if (found) return found[0]
      if (literal.template) {
        const templateFound = templateViewportHeightUnit.exec(cleaned)
        if (templateFound) return templateFound[0]
      }
    }
  }
  return undefined
}

function stripCssComments(css: string): string {
  let out = ""
  let i = 0
  const len = css.length

  while (i < len) {
    const ch = css[i]
    if (ch === '"' || ch === "'") {
      const start = i
      i += 1
      while (i < len) {
        if (css[i] === "\\") {
          i += 2
          continue
        }
        if (css[i] === ch) {
          i += 1
          break
        }
        i += 1
      }
      out += css.slice(start, i)
      continue
    }
    if (ch === "/" && css[i + 1] === "*") {
      const close = css.indexOf("*/", i + 2)
      out += " "
      i = close < 0 ? len : close + 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

type JsStringLiteral = { readonly value: string; readonly template: boolean }

function extractJsStrings(source: string): JsStringLiteral[] {
  const results: JsStringLiteral[] = []
  let i = 0
  const len = source.length
  let canStartRegex = true

  while (i < len) {
    const ch = source[i]

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1
      continue
    }

    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2)
      i = nl < 0 ? len : nl + 1
      continue
    }

    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2)
      i = close < 0 ? len : close + 2
      continue
    }

    if (ch === "/" && canStartRegex) {
      i = skipRegexLiteral(source, i)
      canStartRegex = false
      continue
    }

    if (ch === '"' || ch === "'") {
      const start = i + 1
      i += 1
      while (i < len && source[i] !== "\n" && source[i] !== "\r") {
        if (source[i] === "\\") {
          i += 2
          continue
        }
        if (source[i] === ch) {
          results.push({ value: source.slice(start, i), template: false })
          i += 1
          break
        }
        i += 1
      }
      canStartRegex = false
      continue
    }

    if (ch === "`") {
      const start = i + 1
      i += 1
      while (i < len) {
        if (source[i] === "\\") {
          i += 2
          continue
        }
        if (source[i] === "`") {
          results.push({ value: source.slice(start, i), template: true })
          i += 1
          break
        }
        i += 1
      }
      canStartRegex = false
      continue
    }

    if (isIdentifierStart(ch)) {
      const start = i
      i += 1
      while (i < len && isIdentifierPart(source[i])) i += 1
      const word = source.slice(start, i)
      canStartRegex =
        word === "return" ||
        word === "case" ||
        word === "throw" ||
        word === "typeof" ||
        word === "void" ||
        word === "delete" ||
        word === "in" ||
        word === "instanceof" ||
        word === "new" ||
        word === "of" ||
        word === "else" ||
        word === "do" ||
        word === "yield" ||
        word === "await"
      continue
    }

    canStartRegex = "([{:;,=!?&|^~+-*%<>".includes(ch)
    i += 1
  }

  return results
}

function skipRegexLiteral(source: string, start: number): number {
  let i = start + 1
  let inClass = false
  const len = source.length
  while (i < len && source[i] !== "\n" && source[i] !== "\r") {
    if (source[i] === "\\") {
      i += 2
      continue
    }
    if (source[i] === "[") {
      inClass = true
      i += 1
      continue
    }
    if (source[i] === "]") {
      inClass = false
      i += 1
      continue
    }
    if (source[i] === "/" && !inClass) {
      i += 1
      while (i < len && /[a-z]/i.test(source[i])) i += 1
      return i
    }
    i += 1
  }
  return start + 1
}

function isIdentifierStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$"
}

function isIdentifierPart(ch: string): boolean {
  return isIdentifierStart(ch) || (ch >= "0" && ch <= "9")
}

function injectBootstrap(html: string, scan: DocumentScan): string {
  const parts: string[] = []
  if (!scan.hasCharsetMeta) parts.push('<meta charset="utf-8">')
  if (!scan.hasViewportMeta) parts.push('<meta name="viewport" content="width=device-width, initial-scale=1">')
  parts.push(`<style id="myagents-theme">\n${themeFallbackCss}\n</style>`)
  parts.push(`<style id="myagents-base">\n${baseCss}\n</style>`)
  parts.push(`<script id="myagents-bootstrap">\n${bootstrapScript}\n</script>`)
  const injection = parts.join("\n")

  if (scan.headOpenEnd !== undefined) {
    return `${html.slice(0, scan.headOpenEnd)}\n${injection}${html.slice(scan.headOpenEnd)}`
  }
  if (scan.htmlOpenEnd !== undefined) {
    return `${html.slice(0, scan.htmlOpenEnd)}\n<head>\n${injection}\n</head>${html.slice(scan.htmlOpenEnd)}`
  }
  if (scan.doctypeEnd !== undefined) {
    const doctype = html.slice(0, scan.doctypeEnd)
    const rest = html.slice(scan.doctypeEnd)
    return `${doctype}\n<html>\n<head>\n${injection}\n</head>\n<body>\n${rest}\n</body>\n</html>`
  }
  return `<!doctype html>\n<html>\n<head>\n${injection}\n</head>\n<body>\n${html}\n</body>\n</html>`
}

type LocalImageRef = {
  readonly attr: ParsedAttr
  readonly rawSrc: string
  readonly filePath?: string
  readonly invalidReason?: string
}

const inlineLocalImages = Effect.fnUntraced(function* (html: string) {
  const refs = collectLocalImageRefs(html)
  if (refs.length === 0) return html

  const uniquePaths = [...new Set(refs.map((ref) => ref.filePath).filter((p): p is string => p !== undefined))]
  const resolved = new Map<string, string>()
  const failures: string[] = []

  for (const ref of refs) {
    if (ref.invalidReason) failures.push(`${ref.rawSrc} (${ref.invalidReason})`)
  }

  for (const filePath of uniquePaths) {
    const result = yield* Effect.promise(() => loadLocalImageDataUri(filePath))
    if (result.ok) {
      resolved.set(filePath, result.uri)
      continue
    }
    failures.push(`${filePath} (${result.reason})`)
  }

  if (failures.length > 0) {
    return yield* new Tool.Error({
      message: `Could not inline local image(s): ${failures.join("; ")}.`,
    })
  }

  let output = ""
  let cursor = 0
  for (const ref of refs) {
    const uri = ref.filePath ? resolved.get(ref.filePath) : undefined
    if (!uri) continue
    output += html.slice(cursor, ref.attr.valueStart)
    output += ref.attr.quoted ? uri : `"${uri}"`
    cursor = ref.attr.valueEnd
  }
  output += html.slice(cursor)
  return output
})

function collectLocalImageRefs(html: string): LocalImageRef[] {
  const refs: LocalImageRef[] = []
  let templateDepth = 0
  let i = 0
  const len = html.length

  while (i < len) {
    const lt = html.indexOf("<", i)
    if (lt < 0) break

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4)
      i = end < 0 ? len : end + 3
      continue
    }
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const gt = html.indexOf(">", lt + 2)
      i = gt < 0 ? len : gt + 1
      continue
    }

    const parsed = parseTag(html, lt)
    if (!parsed) {
      i = lt + 1
      continue
    }

    if (parsed.closing) {
      if (parsed.name === "template" && templateDepth > 0) templateDepth -= 1
      i = parsed.end
      continue
    }

    if (parsed.name === "script" || parsed.name === "style" || inertRawTextTags.has(parsed.name)) {
      i = findRawTextEnd(html, parsed.end, parsed.name).tagEnd
      continue
    }

    if (parsed.name === "template") {
      if (!parsed.selfClosing) templateDepth += 1
      i = parsed.end
      continue
    }

    if (templateDepth === 0 && parsed.name === "img") {
      const srcAttr = parsed.attrs.find((attr) => attr.name === "src")
      if (srcAttr) {
        const rawSrc = decodeBasicEntities(srcAttr.value).trim()
        const local = classifyLocalImageSrc(rawSrc)
        if (local) refs.push({ attr: srcAttr, rawSrc, ...local })
      }
    }

    i = parsed.end
  }

  return refs
}

function classifyLocalImageSrc(src: string): { filePath?: string; invalidReason?: string } | undefined {
  if (src.length === 0) return undefined
  if (src.startsWith("/") && !src.startsWith("//")) return { filePath: src }
  if (/^file:\/\//i.test(src)) {
    try {
      return { filePath: fileURLToPath(src) }
    } catch {
      return { invalidReason: "invalid file URL" }
    }
  }
  return undefined
}

async function loadLocalImageDataUri(
  filePath: string,
): Promise<{ readonly ok: true; readonly uri: string } | { readonly ok: false; readonly reason: string }> {
  const stat = await fs.stat(filePath).catch(() => undefined)
  if (!stat) return { ok: false, reason: "file not found" }
  if (!stat.isFile()) return { ok: false, reason: "not a regular file" }
  if (stat.size === 0) return { ok: false, reason: "file is empty" }
  if (stat.size > visualLimits.maxImageBytes) {
    return { ok: false, reason: `exceeds ${visualLimits.maxImageBytes / 1024 / 1024} MiB limit` }
  }

  const bytes = await Bun.file(filePath)
    .bytes()
    .catch(() => undefined)
  if (!bytes) return { ok: false, reason: "unreadable file" }

  const mime = detectImageMime(bytes)
  if (!mime) return { ok: false, reason: "not a supported image (PNG, JPEG, GIF, WebP, or SVG)" }

  return { ok: true, uri: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` }
}

export function detectImageMime(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png"
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg"
  }
  if (bytes.length >= 6) {
    const header = String.fromCharCode(...bytes.subarray(0, 6))
    if (header === "GIF87a" || header === "GIF89a") return "image/gif"
  }
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP"
  ) {
    return "image/webp"
  }
  if (isSvgBytes(bytes)) return "image/svg+xml"
  return undefined
}

function isSvgBytes(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 4096))
  if (sample.includes(0)) return false
  const text = new TextDecoder("utf-8", { fatal: false })
    .decode(sample)
    .replace(/^\uFEFF/, "")
    .trimStart()
  const stripped = text
    .replace(/^(?:\s*(?:<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->|<!doctype\s+svg[^>]*>))+/i, "")
    .trimStart()
  return /^<svg(?=[\s/>]|$)/i.test(stripped)
}

type ParsedTag = {
  readonly name: string
  readonly closing: boolean
  readonly selfClosing: boolean
  readonly attrs: readonly ParsedAttr[]
  readonly end: number
}

function parseTag(html: string, start: number): ParsedTag | undefined {
  const len = html.length
  let i = start + 1
  if (i >= len) return undefined

  const closing = html[i] === "/"
  if (closing) i += 1

  const nameStart = i
  while (i < len && /[a-zA-Z0-9:-]/.test(html[i])) i += 1
  if (i === nameStart) return undefined
  const name = html.slice(nameStart, i).toLowerCase()

  const attrs: ParsedAttr[] = []
  let selfClosing = false

  while (i < len) {
    while (i < len && /\s/.test(html[i])) i += 1
    if (i >= len) return undefined
    if (html[i] === ">") return { name, closing, selfClosing, attrs, end: i + 1 }
    if (html[i] === "/" && html[i + 1] === ">") {
      selfClosing = true
      return { name, closing, selfClosing, attrs, end: i + 2 }
    }

    const attrNameStart = i
    while (i < len && !/[\s=/>]/.test(html[i])) i += 1
    if (i === attrNameStart) {
      i += 1
      continue
    }
    const attrName = html.slice(attrNameStart, i).toLowerCase()

    while (i < len && /\s/.test(html[i])) i += 1
    if (html[i] !== "=") {
      attrs.push({ name: attrName, value: "", valueStart: i, valueEnd: i, quoted: false })
      continue
    }
    i += 1
    while (i < len && /\s/.test(html[i])) i += 1
    if (i >= len) return undefined

    const quote = html[i]
    if (quote === '"' || quote === "'") {
      const valueStart = i + 1
      const close = html.indexOf(quote, valueStart)
      if (close < 0) return undefined
      attrs.push({ name: attrName, value: html.slice(valueStart, close), valueStart, valueEnd: close, quoted: true })
      i = close + 1
      continue
    }

    const valueStart = i
    while (i < len && !/[\s>]/.test(html[i])) i += 1
    attrs.push({ name: attrName, value: html.slice(valueStart, i), valueStart, valueEnd: i, quoted: false })
  }

  return undefined
}

function findRawTextEnd(html: string, start: number, tagName: string) {
  const pattern = new RegExp(`</${tagName}\\s*>`, "ig")
  pattern.lastIndex = start
  const match = pattern.exec(html)
  if (!match) return { contentEnd: html.length, tagEnd: html.length }
  return { contentEnd: match.index, tagEnd: match.index + match[0].length }
}

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
}
