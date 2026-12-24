import { NonNegativeInt, PositiveInt } from "@opencode/schema/schema"
import { Schema } from "effect"
import { UrlParams } from "effect/http"

const Text = Schema.String.check(Schema.isPattern(/\S/))
const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)).annotate({ description: "YYYY-MM-DD" })
const Domain = Schema.String.check(
  Schema.isMaxLength(253),
  Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i),
  Schema.makeFilter((host) => !/\.(?:localhost|local|internal|home\.arpa|lan|onion|invalid|test)$/i.test(host)),
)
const isDomain = Schema.is(Domain)
const Page = Schema.String.check(
  Schema.makeFilter((value) => {
    const url = URL.parse(value)
    return (
      (url &&
        /^https?:\/\/[^/\\?#@\s]+(?:[/?#][^\s\\]*)?$/i.test(value) &&
        !url.username &&
        !url.password &&
        isDomain(url.hostname)) ||
      "Use a public HTTP(S) URL with a domain name and no credentials."
    )
  }),
).annotate({ description: "Public HTTP(S) page or PDF URL without credentials, access tokens or signatures." })

const sensitive = [
  ...UrlParams.CurrentRedactedNames.defaultValue(),
  /^(?:api[-_]?key|key|code|auth|authorization|password|passwd|secret|client[-_]?secret|session(?:[-_]?id)?)$/i,
  /^(?:.*[-_]|access|refresh|id|auth|session)?token$/i,
]

// Permissions match the URL as written. Preserve the encoding of public parameters and use the same URL on the wire.
export function pageURL(value: string) {
  const page = value.split("#", 1)[0]
  const index = page.indexOf("?")
  if (index === -1) return page
  const query = page
    .slice(index + 1)
    .split("&")
    .filter((pair) => !UrlParams.isRedactedName(new URLSearchParams(pair).keys().next().value ?? "", sensitive))
    .join("&")
  return page.slice(0, index) + (query ? `?${query}` : "")
}

export const Input = Schema.Struct({
  command: Schema.Union([
    Schema.Struct({
      kind: Schema.Literals(["search_query", "image_query", "literature_search_query"]),
      q: Text,
      domains: Schema.optionalKey(Schema.Array(Domain).check(Schema.isMinLength(1))).annotate({
        description: "Restrict results to these domain names, without schemes or paths.",
      }),
      recency: Schema.optionalKey(PositiveInt).annotate({ description: "Limit to this many recent days." }),
    }),
    Schema.Struct({
      kind: Schema.Literal("open"),
      url: Page,
      lineno: Schema.optionalKey(NonNegativeInt).annotate({ description: "Center the text around this line number." }),
    }),
    Schema.Struct({ kind: Schema.Literal("find"), url: Page, pattern: Text }),
    Schema.Struct({
      kind: Schema.Literal("weather"),
      location: Text.annotate({ description: "Country, area, city" }),
      start: Schema.optionalKey(Day),
      duration: Schema.optionalKey(PositiveInt).annotate({ description: "Days of forecast." }),
    }),
    Schema.Struct({
      kind: Schema.Literal("finance"),
      ticker: Text,
      type: Schema.Literals(["equity", "fund", "crypto", "index"]),
      market: Schema.optionalKey(Schema.String).annotate({
        description: "ISO alpha-3 country, OTC or empty for crypto.",
      }),
    }),
    Schema.Struct({
      kind: Schema.Literal("sports"),
      fn: Schema.Literals(["schedule", "standings"]),
      league: Schema.Literals(["nba", "wnba", "nfl", "nhl", "mlb", "epl", "ncaamb", "ncaawb", "ipl"]),
      team: Schema.optionalKey(Text).annotate({ description: "Broadcast abbreviation." }),
      opponent: Schema.optionalKey(Text),
      date_from: Schema.optionalKey(Day),
      date_to: Schema.optionalKey(Day),
      num_games: Schema.optionalKey(PositiveInt),
      locale: Schema.optionalKey(Text),
    }),
  ]),
  response_length: Schema.optionalKey(Schema.Literals(["short", "medium", "long"])).annotate({
    description: "Amount of text to return. Defaults to medium.",
  }),
})

const shortBudget = {
  search_query: 1500,
  literature_search_query: 1500,
  image_query: 1000,
  open: 1500,
  find: 1000,
  weather: 1000,
  finance: 500,
  sports: 1000,
}

export function budget(input: typeof Input.Type) {
  const scale = { short: 1, medium: 2, long: 4 }
  return shortBudget[input.command.kind] * scale[input.response_length ?? "medium"]
}

export function operation(command: typeof Input.Type.command) {
  switch (command.kind) {
    case "open":
      return { open: [{ ref_id: command.url, lineno: command.lineno }] }
    case "find":
      return { find: [{ ref_id: command.url, pattern: command.pattern }] }
    case "sports": {
      // The service requires the discriminator. Keep the nullable filters from the validated wire format.
      const { kind, ...filters } = command
      return {
        [kind]: [
          {
            tool: "sports",
            team: null,
            opponent: null,
            date_from: null,
            date_to: null,
            num_games: null,
            locale: null,
            ...filters,
          },
        ],
      }
    }
    case "weather":
      return {
        weather: [{ location: command.location, start: command.start ?? null, duration: command.duration ?? null }],
      }
    case "finance":
      return { finance: [{ ticker: command.ticker, type: command.type, market: command.market ?? null }] }
    default: {
      const { kind, ...args } = command
      return { [kind]: [args] }
    }
  }
}
