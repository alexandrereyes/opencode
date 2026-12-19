import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { optional } from "@opencode/schema/schema"
import { Tool } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"
import type { Context } from "../context.js"
import { prepareVisual, visualLimits } from "./prepare.js"
import { Visual } from "./rpc.js"
import { makeVisualStore } from "./store.js"

export const toolName = "visual_render"

export const renderMessage =
  "Visual rendered directly in the conversation. Do not reference its placement or presence, describe its controls or layout, or repeat data it already displays. Write only brief takeaways, assumptions, or answers not covered in the visual; any figure cited in text must match the HTML verbatim."

export const description = [
  "Render a self-contained HTML visual inline in the conversation.",
  "Use it for charts showing trends, distributions, or multi-metric comparisons, KPI dashboards, mockups, timelines, or interactive widgets that prose, a short Markdown table, or simple Mermaid cannot communicate as clearly.",
  "Do not use it when a short Markdown table or simple Mermaid suffices, or when the user needs an image file to export or send outside the app.",
  "Keep the document self-contained and offline: inline all <style> and <script> code without external CDN scripts, fonts, or images. Local images referenced by absolute path in <img src> are embedded as data: URIs when published.",
  "Prefer <svg> styled with CSS variables for charts. The app can switch light and dark themes live and dispatches a `myagents:themechange` CustomEvent on `window` with `{ appearance, variables }` in `event.detail`; whenever you draw on `<canvas>` or read CSS variables from JS via `getComputedStyle`, put rendering in a function called both on initial load and on `window.addEventListener('myagents:themechange', ...)`.",
  "Layout and theme: design mobile-first for ~360px width scaling up to ~680px directly on the conversation background. Keep html, body, and the outer container transparent with no outer card, border, title banner, or page side padding; apply padding and var(--radius) only to inner panels that need their own surface.",
  "Prevent horizontal overflow on narrow screens: use responsive grids (`repeat(auto-fit, minmax(110px, 1fr))` or `minmax(0, 1fr)` with `min-width: 0`) and fluid typography or wrapping for large numbers so cards and values never clip. Size `<svg>` `viewBox` to the narrow width (~340–380) or scale text sizes so rendered labels stay readable (at least ~11px at 360px width).",
  "Use :root CSS variables instead of hard-coded colors: --background, --foreground, --card, --card-foreground, --muted, --muted-foreground, --border, --accent, --accent-foreground, --success, --warning, --destructive, --info, --code-background, --code-foreground, --chart-1 through --chart-6, --radius, --font-sans, --font-mono. Never place fixed `#fff` or `#000` labels over `--chart-*` fills; place labels outside segments or on high-contrast surfaces using theme tokens.",
  "Let content determine height; give charts a fixed pixel height and never use viewport height units (vh, svh, lvh, dvh, vb) or height: 100% on html or body.",
].join(" ")

export const Input = Schema.Struct({
  title: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(visualLimits.maxTitleLength),
    Schema.makeFilter((value) => value.trim().length > 0 || "title must not be blank"),
  ).annotate({
    description: `Short descriptive title for the visual (1 to ${visualLimits.maxTitleLength} characters).`,
  }),
  html: optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(visualLimits.maxInlineHtmlBytes)).annotate({
      description: `Self-contained HTML document or fragment (up to ${visualLimits.maxInlineHtmlBytes} bytes). Provide either html or path, never both.`,
    }),
  ),
  path: optional(
    Schema.String.check(Schema.isMinLength(1)).annotate({
      description:
        "Absolute path to an existing .html or .htm file on disk (up to 5 MiB) starting with <!doctype html> or <html>. Provide either html or path, never both.",
    }),
  ),
  height: Schema.Int.check(
    Schema.isBetween({ minimum: visualLimits.minHeight, maximum: visualLimits.maxHeight }),
  ).annotate({
    description: `Estimated initial content height in CSS pixels (integer from ${visualLimits.minHeight} to ${visualLimits.maxHeight}).`,
  }),
})
export type Input = typeof Input.Type

export const Output = Schema.Struct({
  visualID: Schema.String,
  title: Schema.String,
  height: Schema.Int,
  message: Schema.String,
})
export type Output = typeof Output.Type

export type VisualStore = ReturnType<typeof makeVisualStore>

export const registerVisual = Effect.fn("Visual.register")(function* (ctx: Context, store: VisualStore = makeVisualStore()) {
  yield* store.prune().pipe(Effect.ignore, Effect.forkScoped)
  yield* ctx.rpc
    .register(Visual.Definition, {
      get: (input, context) =>
        store.get(input.id).pipe(
          Effect.flatMap((doc) =>
            doc ? Effect.succeed(doc) : Effect.fail(context.error("not_found", `Visual not found: ${input.id}`, { id: input.id })),
          ),
        ),
    })
    .pipe(Effect.orDie)
  yield* ctx.tool.transform((editor) => registerTool(editor, store))
})

export function registerTool(editor: ToolEditor, store: VisualStore) {
  editor.add({
    name: toolName,
    description,
    input: standard(Input),
    output: standard(Output),
    options: { codemode: false },
    execute: (input) => executeVisualRender(input, store),
  })
}

export const executeVisualRender = Effect.fn("Visual.execute")(function* (input: Input, store: VisualStore) {
  const prepared = yield* prepareVisual(input)
  const saved = yield* store.put(prepared).pipe(
    Effect.mapError((cause) =>
      new Tool.Error({
        message: `Failed to persist visual: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
    ),
  )
  return {
    output: {
      visualID: saved.id,
      title: saved.title,
      height: saved.height,
      message: renderMessage,
    },
    content: renderMessage,
    metadata: {
      visual: {
        id: saved.id,
        title: saved.title,
        height: saved.height,
      },
    },
  }
})

function standard<A>(schema: Schema.Codec<A, unknown>) {
  return {
    "~standard": {
      ...Schema.toStandardSchemaV1(schema)["~standard"],
      ...Schema.toStandardJSONSchemaV1(schema)["~standard"],
    },
  }
}
