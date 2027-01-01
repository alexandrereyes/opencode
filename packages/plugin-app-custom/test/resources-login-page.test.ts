import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { pageScript } from "../src/resources/adapters/login-page"
import { PageFields } from "../src/resources/adapters/login"
import { Schema } from "effect"

/**
 * The scripts the browse adapter runs in a page about logins, on markup like real sites': which fields are a login and
 * which only look like one. happy-dom lays nothing out, so every element has a size but the `hidden` ones.
 */
function open(url: string, html: string) {
  const window = new Window({ url })
  window.Element.prototype.getBoundingClientRect = function () {
    return new window.DOMRect(10, 10, this.closest("[hidden]") ? 0 : 200, this.closest("[hidden]") ? 0 : 40)
  }
  window.document.write(html)
  const world = {}
  // The isolated world: a global object of its own over the page's DOM.
  const run = (expression: string) =>
    new Function(
      "globalThis",
      "document",
      "location",
      "Node",
      "HTMLInputElement",
      "Event",
      "scrollX",
      "scrollY",
      `return (${expression})`,
    )(world, window.document, window.location, window.Node, window.HTMLInputElement, window.Event, 0, 0) as unknown
  const read = () => Schema.decodeUnknownSync(PageFields)(run(pageScript()))
  const input = (selector: string) => {
    const found = window.document.querySelector(selector)
    if (!(found instanceof window.HTMLInputElement)) throw new Error(`No input at ${selector}`)
    return found
  }
  return { window, run, read, input }
}

const classic = `<form><input name=email type=email><input name=pass type=password><button>Entrar</button></form>`
const newsletter = `<form class=newsletter><input id=news name=email type=email placeholder="Seu e-mail"><button>Assinar</button></form>`

/** Where, the markup, the focused field (none: nothing has the focus), the keyboard it gets and the login's fields. */
const pages: [string, string, string, string | undefined, string | undefined, string[]][] = [
  [
    "a name field with nothing but its name (Mercado Livre)",
    "https://www.mercadolivre.com/jms/mlb/lgz/login/identification",
    `<h1>Digite seu e-mail ou telefone para iniciar sessão</h1><form class=identification-form><label for=u>E-mail ou telefone</label><input id=u name=identifier maxlength=120><button type=submit>Continuar</button><button>Criar conta</button></form>`,
    "#u",
    "username",
    ["username"],
  ],
  [
    "the same one before anything is tapped",
    "https://www.mercadolivre.com/jms/mlb/lgz/login/identification",
    `<form><input name=identifier><button type=submit>Continuar</button></form>`,
    undefined,
    undefined,
    ["username"],
  ],
  [
    "a declared user name among other buttons (Google)",
    "https://accounts.google.com/v3/signin/identifier",
    `<form><input id=identifierId type=email autocomplete="username webauthn" aria-label="E-mail ou telefone"><button type=button>Esqueceu seu e-mail?</button><button type=button>Criar conta</button></form>`,
    "#identifierId",
    "username",
    ["username"],
  ],
  [
    "the password's own screen, its user name fixed",
    "https://conta.example/entrar/senha",
    `<form><input name=user value=ana readonly><input id=p type=password><button>Entrar</button></form>`,
    "#p",
    "password",
    ["password"],
  ],
  ["a whole login", "https://loja.example/entrar", classic, undefined, undefined, ["username", "password"]],
  [
    "a header's login, only once it is tapped",
    "https://noticias.example/",
    `<title>Notícias</title>${classic}`,
    undefined,
    undefined,
    [],
  ],
  [
    "a header's login, tapped",
    "https://noticias.example/",
    `<title>Notícias</title>${classic}`,
    "[name=email]",
    "username",
    ["username", "password"],
  ],
  [
    "a login dialog over any page",
    "https://noticias.example/",
    `<div role=dialog>${classic}</div>`,
    undefined,
    undefined,
    ["username", "password"],
  ],
  [
    "a search on a login page",
    "https://loja.example/login",
    `<form role=search><input id=q name=busca placeholder="Buscar produtos"></form>${classic}`,
    "#q",
    "text",
    [],
  ],
  ["a newsletter on a login page", "https://loja.example/login", newsletter + classic, "#news", "email", []],
  [
    "a newsletter next to a name field",
    "https://loja.example/login",
    `${newsletter}<form><input name=login></form>`,
    undefined,
    undefined,
    ["username"],
  ],
  [
    "a new account with two passwords",
    "https://loja.example/conta",
    `<form><input name=nome><input name=email type=email><input id=p type=password><input type=password></form>`,
    "#p",
    "password",
    [],
  ],
  [
    "a new account with one password",
    "https://loja.example/cadastro",
    `<form><input name=email type=email><input id=p type=password><button>Continuar</button></form>`,
    "#p",
    "password",
    [],
  ],
  [
    "a forgotten password",
    "https://loja.example/login/recuperar-senha",
    `<form><input id=e name=email type=email></form>`,
    "#e",
    "email",
    [],
  ],
  [
    "a contact form",
    "https://loja.example/contato",
    `<form><input id=e name=email type=email><textarea></textarea></form>`,
    "#e",
    "email",
    [],
  ],
  ["a field of any form", "https://loja.example/perfil", `<form><input id=c name=cidade></form>`, "#c", "text", []],
  [
    "a declared code",
    "https://loja.example/2fa",
    `<form><input id=c autocomplete=one-time-code></form>`,
    "#c",
    "one-time-code",
    ["code"],
  ],
  [
    "a code known by its name and size",
    "https://loja.example/validar",
    `<form><label for=c>Código de verificação</label><input id=c name=token maxlength=6></form>`,
    "#c",
    "one-time-code",
    ["code"],
  ],
  [
    "a code in boxes",
    "https://loja.example/validar",
    `<form>${"<input class=box maxlength=1 inputmode=numeric>".repeat(6)}</form>`,
    ".box",
    "one-time-code",
    ["code"],
  ],
  [
    "a coupon",
    "https://loja.example/carrinho",
    `<form><input id=c name=couponCode maxlength=8></form>`,
    "#c",
    "text",
    [],
  ],
  [
    "a postal code",
    "https://loja.example/entrega",
    `<form><input id=c name=cep placeholder="Código postal" maxlength=9></form>`,
    "#c",
    "text",
    [],
  ],
  [
    "a card's security code",
    "https://loja.example/pagamento",
    `<form><input name=cardnumber autocomplete=cc-number><input id=c type=password name=cvv maxlength=4></form>`,
    "#c",
    "password",
    [],
  ],
  [
    "a trap nobody sees",
    "https://loja.example/login",
    `<form><div hidden><input name=username></div><input name=login id=u><input type=password></form>`,
    "#u",
    "username",
    ["username", "password"],
  ],
]

test.each(pages)("%s", (_, url, html, focused, field, fields) => {
  const page = open(url, html)
  if (focused) page.input(focused).focus()
  const read = page.read()
  expect(read.focus).toMatchObject(field ? { editable: true, field } : { editable: false })
  expect(read.login?.fields ?? []).toEqual(fields as never)
  // Never a value, whatever the page holds.
  expect(read.origin).toBe(new URL(url).origin)
})

test("fields in web components are found, each at a selector browse resolves", () => {
  const page = open("https://loja.example/login", `<form><x-field id=a></x-field><x-field id=b></x-field></form>`)
  const inside = (id: string, html: string) => {
    const host = page.window.document.getElementById(id)
    if (!host) throw new Error("no host")
    host.attachShadow({ mode: "open" }).innerHTML = html
  }
  inside("a", `<p></p><div><input name=user></div>`)
  inside("b", `<div><input type=password></div>`)
  expect(page.read().login?.paths).toEqual({
    username:
      "html > body:nth-child(2) > form:nth-child(1) > x-field:nth-child(1) >> div:nth-child(2):not(* > *) > input:nth-child(1)",
    password:
      "html > body:nth-child(2) > form:nth-child(1) > x-field:nth-child(2) >> div:nth-child(1):not(* > *) > input:nth-child(1)",
  })
})
