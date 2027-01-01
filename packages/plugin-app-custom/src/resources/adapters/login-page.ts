/**
 * What the browse adapter runs in a page (browse's isolated world) about logins: which fields ask for a user name, a
 * password or a code, where they are, and emptying what Alexandre typed there. Nothing here ever returns a field's
 * value. Each document is read on its own: an iframe that has the focus is named in `inner`, and read in its turn.
 *
 * What the page keeps between the scripts (`globalThis.__opencodeLogin`, which the page's own world cannot see) are
 * the elements themselves: the login's fields as last read, and the ones that received a secret.
 */

/** Words as the rules compare them: no accents, camelCase and punctuation split. */
const helpers = `
  const kept = (globalThis.__opencodeLogin ??= { fields: {}, boxes: [], secrets: new Set() })
  const words = (...parts) => " " + parts.filter((part) => typeof part === "string").join(" ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ") + " "
  const deepActive = () => {
    let element = document.activeElement
    while (element && element.shadowRoot && element.shadowRoot.activeElement) element = element.shadowRoot.activeElement
    return element
  }
  const auto = (element) => (element.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/)
  const isPassword = (element) =>
    element.tagName === "INPUT" && (element.type === "password" || auto(element).some((token) => /^(current|new)-password$/.test(token)))
`

/**
 * Reads the document: the focused element, as the viewer's keyboard needs it, and its login, if it asks for one.
 * Without `sticky`, a login counts only where Alexandre would expect it: the focus is in it, or nothing has the focus
 * and the page (or the dialog it is in) is about signing in.
 */
export const pageScript = (sticky = false) => `(() => {
  ${helpers}
  const LOGIN = /\\b(log ?in|log ?on|sign ?in|entrar|entre (com|na|no)|acess(ar|e|o)|identific\\w*|identif(y|ier)|auth\\w*|sso|oauth\\w*|sess(ion|ao)|iniciar sesion|connexion|anmelden)\\b/
  const WHO = /\\b(user\\w*|usuario|login\\w*|logon|identif\\w*|e ?mail|cpf|cnpj|account|conta|phone|telefone|celular|member|matricula|apelido|nickname)\\b/
  const SIGNUP = /\\b(cadastr\\w*|sign ?up|regist\\w*|create|criar|crie)\\b/
  const OTHER = /\\b(newsletter|subscri\\w*|unsubscribe|assin(e|ar|atura)|inscrev\\w*|inscric\\w*|search|busca\\w*|busque|pesquis\\w*|cupom|coupon|promo\\w*|contato|contact\\w*|forgot\\w*|reset\\w*|esquec\\w*|recuper\\w*|recover\\w*|convid\\w*|invit\\w*|share|coment\\w*|comment\\w*|checkout|shipping|entrega)\\b/
  const CARD = /\\b(cvv\\d?|cvc\\d?|csc|card|cartao|credit)\\b/
  const CODE = /\\b(otp|totp|2fa|mfa|one time|verificat\\w*|verificacao|pin|token|passcode|codigo|code|sms)\\b/
  const NOT_CODE = /\\b(postal|zip|cep|country|area|promo\\w*|coupon|cupom|gift|discount|desconto|referral|convite|produto|product|sku|barras|rastre\\w*|track\\w*)\\b/
  const NEW = /\\b(new|nova|novo|confirm\\w*|repeat|repita|repetir|retype)\\b/

  const up = (element) => element.parentElement || (element.getRootNode().host ?? null)
  const closest = (element, selector) => {
    for (let node = element; node; node = up(node)) if (node.matches(selector)) return node
    return null
  }
  const path = (element) => {
    const parts = []
    let node = element
    for (; node.parentElement; node = node.parentElement)
      parts.unshift(node.localName + ":nth-child(" + ([...node.parentElement.children].indexOf(node) + 1) + ")")
    const root = node.getRootNode()
    if (!root.host) return [node.localName, ...parts].join(" > ")
    // browse matches anywhere in a shadow root, and has no name for it: a child of it is what has no parent element.
    parts.unshift(node.localName + ":nth-child(" + ([...root.children].indexOf(node) + 1) + "):not(* > *)")
    return path(root.host) + " >> " + parts.join(" > ")
  }
  const visible = (element) => {
    const box = element.getBoundingClientRect()
    if (box.width < 3 || box.height < 3 || box.right + scrollX <= 0 || box.bottom + scrollY <= 0) return false
    return !element.checkVisibility || element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  }
  const inputs = []
  const collect = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (element.tagName === "INPUT" && visible(element)) inputs.push(element)
      if (element.shadowRoot) collect(element.shadowRoot)
    }
  }
  collect(document)

  const text = (element) => (element ? (element.innerText ?? element.textContent ?? "").trim().slice(0, 120) : "")
  const named = (element) => words(element.name, element.id)
  const described = (element) =>
    named(element) + words(element.placeholder, element.getAttribute("aria-label"), ...[...(element.labels ?? [])].map(text))
  const typed = (element) => ["text", "email", "tel", "number"].includes(element.type)
  const editable = (element) => !element.disabled && !element.readOnly
  const card = (element) => auto(element).some((token) => token.startsWith("cc-")) || CARD.test(described(element))
  const formOf = (element) => element.form ?? closest(element, "form")
  const formWords = (form) => {
    if (!form) return ""
    const submit = form.querySelector("button[type=submit], input[type=submit], button:not([type])")
    return words(form.getAttribute("name"), form.id, form.getAttribute("class"), form.getAttribute("action"), submit && (submit.value || text(submit)))
  }
  const page = words(
    location.hostname.split(".").slice(0, -2).join(" "), location.pathname, document.title,
    ...[...document.querySelectorAll("h1, h2, [role=heading]")].filter(visible).slice(0, 4).map(text),
  )
  const where = words(location.pathname)

  const codes = (scope) => {
    const boxes = scope.filter((element) => element.maxLength === 1 && (typed(element) || element.type === "password"))
    if (boxes.length >= 4) return boxes
    const one = scope.find((element) => {
      if (auto(element).includes("one-time-code")) return true
      if (!typed(element) && element.type !== "password") return false
      const short = (element.maxLength >= 4 && element.maxLength <= 10) || element.inputMode === "numeric" || element.type === "tel" || element.type === "number"
      return short && CODE.test(described(element)) && !NOT_CODE.test(described(element)) && !WHO.test(named(element)) && !card(element)
    })
    return one ? [one] : []
  }

  // One group per form; what is outside any form is one more.
  const scopes = Map.groupBy(inputs, formOf)
  const groups = [...scopes].flatMap(([form, scope]) => {
    const about = formWords(form)
    const code = codes(scope)
    const rest = scope.filter((element) => !code.includes(element) && !card(element))
    const passwords = rest.filter(isPassword)
    const names = rest.filter((element) => typed(element) && !isPassword(element))
    const base = { all: [...rest.filter((element) => isPassword(element) || typed(element)), ...code], explicit: false }
    if (passwords.length > 0) {
      const password = passwords[0]
      const fresh = passwords.length > 1 || auto(password).includes("new-password") || NEW.test(named(password))
      if (fresh || names.length > 3 || SIGNUP.test(where + about) || !editable(password)) return []
      const before = names.filter((element) => element.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING || element.getRootNode() !== password.getRootNode())
      const who = before.findLast((element) => auto(element).includes("username") || element.type === "email" || WHO.test(described(element))) ?? before.at(-1)
      return [{ ...base, username: who && editable(who) ? who : undefined, password, code: code[0], boxes: code }]
    }
    if (code.length > 0) return editable(code[0]) ? [{ ...base, all: code, code: code[0], boxes: code }] : []
    const who = names.filter(editable)
    if (who.length !== 1 || names.length > 2) return []
    const only = who[0]
    const explicit = auto(only).includes("username")
    if (SIGNUP.test(where + (explicit ? "" : about)) || OTHER.test(where + named(only))) return []
    if (!explicit && OTHER.test(about + described(only))) return []
    if (!explicit && !((only.type === "email" || WHO.test(described(only))) && LOGIN.test(page + about + named(only)))) return []
    return [{ ...base, all: [only], username: only, single: true }]
  })

  const active = deepActive()
  const frame = active && (active.tagName === "IFRAME" || active.tagName === "FRAME")
  const focus = (() => {
    if (!active) return { editable: false }
    if (frame) return { editable: true, field: "text" }
    if (active.isContentEditable) return { editable: true, field: "multiline" }
    const open = !active.disabled && !active.readOnly
    if (active.tagName === "TEXTAREA") return open ? { editable: true, field: "multiline" } : { editable: false }
    if (active.tagName !== "INPUT" || !open) return { editable: false }
    if (["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(active.type)) return { editable: false }
    const tokens = auto(active)
    if (isPassword(active)) return { editable: true, field: "password" }
    if (tokens.includes("one-time-code")) return { editable: true, field: "one-time-code" }
    if (tokens.includes("username")) return { editable: true, field: "username" }
    if (active.type === "email" || tokens.includes("email")) return { editable: true, field: "email" }
    if (["url", "tel", "number", "search"].includes(active.type)) return { editable: true, field: active.type }
    return { editable: true, field: "text" }
  })()

  // A lone name field counts only when no password is asked for elsewhere on the page.
  const real = groups.filter((group) => !group.single || !groups.some((other) => other.password))
  const mine = real.find((group) => group.all.includes(active))
  const asked = (group) => LOGIN.test(page) || (group.code && CODE.test(page)) || closest(group.all[0], "dialog, [role=dialog], [aria-modal=true]") !== null
  const group = mine ?? (${sticky} ? real[0] : !focus.editable ? real.find(asked) : undefined)
  if (mine) {
    if (active === mine.username) focus.field = "username"
    if (mine.boxes?.includes(active)) focus.field = "one-time-code"
  }
  const names = ["username", "password", "code"].filter((name) => group?.[name])
  kept.fields = Object.fromEntries(names.map((name) => [name, group[name]]))
  kept.boxes = group?.boxes ?? []
  return {
    origin: location.origin,
    focus,
    ...(frame ? { inner: path(active) } : {}),
    ...(names.length && /^https?:/.test(location.origin)
      ? { login: { fields: names, paths: Object.fromEntries(names.map((name) => [name, path(group[name])])), boxes: (group.boxes?.length ?? 0) > 1 } }
      : {}),
  }
})()`

/**
 * Run on the element a login's value is about to go to, by its browse ref: whether it is still the field `pageScript`
 * found, on the same origin. Marks it as holding a secret first, so that it is emptied even if the typing is cut off.
 */
export const confirmScript = `(element, expected) => {
  ${helpers}
  if (location.origin !== expected.origin || kept.fields[expected.field] !== element || !element.isConnected) return false
  if (expected.field !== "username") kept.secrets.add(element)
  // A code in boxes goes on to the next ones.
  if (expected.field === "code") kept.boxes.forEach((box) => kept.secrets.add(box))
  return true
}`

/** Marks the focused field as holding a secret when it is a password: Alexandre types there with the keyboard. */
export const markScript = `(() => {
  ${helpers}
  const active = deepActive()
  if (!active || !isPassword(active)) return false
  kept.secrets.add(active)
  return true
})()`

/** How many marked fields still hold something; with `clear`, empties them as if Alexandre had deleted the text. */
export const sweepScript = (clear: boolean) => `(() => {
  ${helpers}
  const left = [...kept.secrets].filter((element) => element.isConnected && element.value !== "")
  if (!${clear}) return left.length
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set
  left.forEach((element) => {
    set.call(element, "")
    element.dispatchEvent(new Event("input", { bubbles: true }))
    element.dispatchEvent(new Event("change", { bubbles: true }))
  })
  kept.secrets.clear()
  return left.length
})()`
