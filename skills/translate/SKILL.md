---
name: translate
description: Translates a published presentation into another language — its slide text and its narration — and publishes the translation as a new presentation, leaving the original as it is. Use when asked to translate a presentation, a deck, a slideshow or a talk, or to make one in Spanish, Japanese or another language.
---

# Translate

A translation is a new presentation made from an original one: the same
slides and pictures, its words and narration in another language, narrated
in a voice that speaks it. The original is never changed.

This skill needs the `present` skill, which pulls, narrates and publishes.
Below, `present.mjs` means `scripts/present.mjs` in that skill's folder.

## 1. Pull the original

```sh
node present.mjs pull --presentation <the original's id> --version <N> --dir <empty directory>
```

It writes the original's `index.html`, `context.md` and `assets/` into that
directory. Name the original by its id, and translate the version you were
asked for by passing its number as `--version`. That version is read even if
the original was republished since. When `pull` says the version can't be
read, stop and say so: never translate another version in its place. Read the
slides and the narration before you change anything. Pull only to read: the
`republish` command it prints would replace the original, so never run it.

## 2. Translate

Translate every piece of text a viewer sees or hears, and nothing else:

- each slide's visible text, its narration and its speaker notes;
- the `<title>` and the presentation's title;
- `alt` text, captions and the words inside diagrams written as text.

Keep the HTML, the layout, the pictures and the order of slides exactly as
they are. Leave names, product names, code, commands and URLs untranslated.
Write numbers, dates and units the way a native reader of that language
writes them. Translate `context.md` too, so the translation's background
reads in its own language.

Keep each slide's narration about as long as the original's, so the slide
holds the screen for about as long.

## 3. Narrate and publish as a new presentation

Run the `present` skill's text and pronunciation checks, then `publish`, from
the translated directory, as that skill describes. Choose a voice that speaks
the language: each engine in `bisque-voice engines --json` lists the
languages its voices speak. Pass any id and visibility you were given
(`--presentation-id`, `--visibility`) exactly as given.

Give it the original's title in the new language. Publish it new, never over
the original: no `--slug` of the original's, and never the original's id.

## Languages

`choices/languages.json` lists the languages a translation is offered in:
every language a narration voice speaks, each once. When a voice that speaks
a new language is added, rebuild it:

```sh
node scripts/list-languages.mjs > choices/languages.json
```

`bisque.yaml` beside this file declares the Translate button a host can show
on a presentation; harnesses that read only `SKILL.md` can ignore it.
