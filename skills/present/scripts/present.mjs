#!/usr/bin/env node
/**
 * present.mjs — the mechanical half of the `present` skill.
 *
 * Everything here is the same on macOS, Linux and Windows because it is Node,
 * not shell: no curl quoting, no jq, no PowerShell/POSIX branch. Run it with
 * `node` (>=18, for global fetch) or `bun`.
 *
 *   node present.mjs doctor
 *   node present.mjs login   [--profile NAME]
 *   node present.mjs install-voice
 *   node present.mjs plan    --html index.html
 *   node present.mjs publish --html index.html [--voice kokoro:af_heart]
 *   node present.mjs publish --html index.html --dry-run
 *   node present.mjs publish --html index.html --keep-open [--presentation-id ID]
 *   node present.mjs resume  --presentation ID|WATCH_URL [--dir DIR]
 *   node present.mjs pull    --presentation ID|WATCH_URL [--version N] [--dir DIR] [--profile NAME]
 *   node present.mjs wait    --presentation ID --survey ID
 *   node present.mjs finish  --presentation ID
 *
 * `publish` opens the slides first at POST /v1/presentations and prints the
 * watch URL. For each slide in `needsAudio`, it synthesizes or reuses local
 * audio, uploads it, and PATCHes the slide before starting the next one.
 * Unchanged narration carries forward. Finally it POSTs :finalize.
 * The publish-narrated path below is only for servers without this API.
 *
 * So editing one slide of a twelve-slide presentation costs one slide of
 * synthesis, not twelve.
 *
 * The narration extractor below mirrors Bisque's server-side HTML presentation
 * parser character for character (tags dropped without inserting a space,
 * entities decoded once, `<<marker>>` runs replaced with a word break only when
 * they split a word). It has to: the server rejects a publish whose word-timing
 * count differs from its own whitespace-token count of the same narration,
 * because cue markers index that array by position.
 */

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { VOICE_PIN } from "./bisque-voice-pin.mjs";

const BASE = (process.env.BISQUE_BASE_URL || "https://bisque.cloud").replace(
  /\/+$/,
  "",
);

// ─── narration extraction (mirror of the server's HTML presentation parser) ─

const SENTINEL = "\u0000";

function findMatchingSectionEnd(region, start) {
  let depth = 0;
  let i = start;
  while (i < region.length) {
    if (region[i] === "<") {
      if (region.startsWith("<section", i)) {
        depth += 1;
        i += "<section".length;
        continue;
      }
      if (region.startsWith("</section>", i)) {
        depth -= 1;
        const after = i + "</section>".length;
        if (depth === 0) return after;
        i = after;
        continue;
      }
    }
    i += 1;
  }
  return region.length;
}

function extractSections(html) {
  const regionStart = html.indexOf('<div class="slides">');
  const region = regionStart === -1 ? html : html.slice(regionStart);
  const sections = [];
  let cursor = 0;
  while (cursor < region.length) {
    const openIdx = region.indexOf("<section", cursor);
    if (openIdx === -1) break;
    const endIdx = findMatchingSectionEnd(region, openIdx);
    sections.push(region.slice(openIdx, endIdx));
    cursor = endIdx;
  }
  return sections;
}

/** `<<…>>` → sentinel. Scanned BEFORE entity decode, so `&lt;&lt;x&gt;&gt;`
 *  is prose, exactly as the server sees it. */
function scanMarkers(raw) {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "<" && raw[i + 1] === "<") {
      const close = raw.indexOf(">>", i + 2);
      if (close !== -1) {
        out += SENTINEL;
        i = close + 2;
        continue;
      }
    }
    const cp = raw.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    out += ch;
    i += ch.length;
  }
  return out;
}

/** Tags that end a run of text, so `a<br>b` is two words rather than "ab".
 *  MUST stay identical to TEXT_BOUNDARY_TAGS in
 *  packages/presentation-format/src/html-build.ts: the server counts words the
 *  same way, and a disagreement gets the publish rejected. Inline tags are
 *  deliberately absent so `<em>word</em>s` stays one word. */
const TEXT_BOUNDARY_TAGS = new Set([
  "br",
  "hr",
  "p",
  "div",
  "section",
  "article",
  "aside",
  "header",
  "footer",
  "main",
  "nav",
  "figure",
  "figcaption",
  "blockquote",
  "pre",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "caption",
]);

function isTextBoundaryTag(tagBody) {
  const m = tagBody.match(/^\/?\s*([a-zA-Z][a-zA-Z0-9]*)/);
  return m !== null && TEXT_BOUNDARY_TAGS.has(m[1].toLowerCase());
}

function stripTags(input) {
  let out = "";
  let inTag = false;
  let tagBody = "";
  for (const ch of input) {
    if (ch === "<") {
      inTag = true;
      tagBody = "";
    } else if (ch === ">") {
      inTag = false;
      if (isTextBoundaryTag(tagBody)) out += " ";
    } else if (inTag) {
      tagBody += ch;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Narration is authored inside indented HTML, so the raw text carries
 *  newlines and long indent runs, and a removed cue marker leaves its
 *  surrounding spaces behind. Speech engines read those as pauses, which is
 *  heard as halting narration. Collapsing cannot change the word count, so
 *  client and server stay in agreement. */
function collapseWhitespace(input) {
  return input.replace(/\s+/g, " ").trim();
}

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** A sentinel inside a word splits it; between words it contributes nothing. */
function dropSentinels(input) {
  let out = "";
  let inWord = false;
  for (const ch of input) {
    if (ch === SENTINEL) {
      if (inWord) {
        out += " ";
        inWord = false;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      inWord = false;
      out += ch;
    } else {
      inWord = true;
      out += ch;
    }
  }
  return out;
}

/** The inside of a slide's `<aside class="notes">`, exactly as authored —
 *  tags, entities and cue markers all still in it. `null` when the slide has
 *  no notes. */
function rawNotesOf(section) {
  const open = '<aside class="notes">';
  const openIdx = section.indexOf(open);
  if (openIdx === -1) return null;
  const afterOpen = openIdx + open.length;
  const closeOffset = section.indexOf("</aside>", afterOpen);
  if (closeOffset === -1) return null;
  return section.slice(afterOpen, closeOffset);
}

function narrationOf(section) {
  const raw = rawNotesOf(section);
  if (raw === null) return "";
  const trimmed = decodeEntities(stripTags(scanMarkers(raw))).trim();
  if (trimmed === "") return "";
  return collapseWhitespace(dropSentinels(trimmed));
}

function slideKeyFor(i) {
  return `slide-${String(i).padStart(2, "0")}`;
}

/** Every narrated slide, in document order. A slide with no `<aside
 *  class="notes">` (or notes that are only cue markers) has no audio and is
 *  absent here — the same rule the server applies when it builds the plan. */
export function narrationPlan(html) {
  return extractSections(html)
    .map((section, i) => ({
      slideIndex: i,
      slideKey: slideKeyFor(i),
      text: narrationOf(section),
    }))
    .filter((s) => s.text !== "")
    .map((s) => ({
      ...s,
      // Count DISPLAY words. A pronunciation override is one word to a reader
      // and to the timings bisque-voice reports, but `[Qwen3](Qwen three)` is
      // two whitespace tokens raw — counting those rejects a valid publish
      // with a word-timing mismatch. Same rule as `stripPronunciation` in
      // packages/presentation-format; see docs/bisque-voice-pronunciation.md.
      wordCount: stripPronunciation(s.text).split(/\s+/).filter(Boolean).length,
    }));
}

/**
 * Replace every `[display](spoken)` override with the word a reader sees.
 *
 * Deliberately mirrors `parse_override` in opensource/bisque-voice/src/pronounce.rs
 * and `parsePronunciation` in packages/presentation-format: anything that does
 * not parse cleanly stays literal, so prose holding a bracket is never eaten,
 * and a body of empty slashes is an unfinished override rather than a marker.
 */
function stripPronunciation(text) {
  let out = "";
  let at = 0;
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("[", i);
    if (open === -1) break;
    const close = text.indexOf("]", open + 1);
    if (close === -1) break;
    if (text[close + 1] !== "(") {
      i = open + 1;
      continue;
    }
    const end = text.indexOf(")", close + 2);
    if (end === -1) break;
    const display = text.slice(open + 1, close);
    const body = text.slice(close + 2, end);
    const isIpa =
      body.startsWith("/") && body.endsWith("/") && body.length >= 2;
    const inner = isIpa ? body.slice(1, -1) : body;
    if (
      display.trim() === "" ||
      inner.trim() === "" ||
      display.includes("[") ||
      display.includes("\n") ||
      body.includes("\n")
    ) {
      i = open + 1;
      continue;
    }
    out += text.slice(at, open) + display;
    at = end + 1;
    i = end + 1;
  }
  return out + text.slice(at);
}

/**
 * The first `[display](spoken)` marker among the words bisque-voice reported
 * for a slide, or null.
 *
 * Reported words are display words, the ones captions show. A bisque-voice
 * older than 0.1.15 has no marker support: it hands `[Bisque](bisk)` to the
 * voice whole, so Qwen3 says "Bisque bisk", and reports the marker as one
 * word, so the caption shows it too. A one-word marker keeps the word count
 * right, so the count check alone lets that audio publish. Words are joined
 * first because a marker with a space in it is reported as two words.
 */
export function markerInWords(words) {
  if (!Array.isArray(words)) return null;
  const joined = words.map((w) => w?.word ?? "").join(" ");
  if (stripPronunciation(joined) === joined) return null;
  return joined.match(/\[[^\]\n]+\]\([^)\n]+\)/)?.[0] ?? joined;
}

/** A marker body that is a link target rather than a spoken form. Markdown on
 *  a slide (`[the spec](https://…)`, `[notes](./notes.md)`) parses by the same
 *  grammar, and calling it a pronunciation marker would be a false alarm. */
const LINK_BODY = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|\.{1,2}\/|#)/i;

/**
 * The first pronunciation marker in a slide's visible copy, or null.
 *
 * Only the narration is spoken, so a marker written into the slide body
 * changes no sound and shows its own brackets to the viewer — one published
 * presentation carried "The [iOS](eye oh ess) app now keeps several accounts
 * signed in at once." on screen. Mirrors `validateSlideCopyMarkers` in
 * packages/presentation-format, which the server rejects a publish on.
 *
 * `<code>` and `<pre>` are exempt: a slide about this format shows these
 * characters on purpose.
 */
function markerInSlideCopy(section) {
  const notes = rawNotesOf(section);
  const withoutNotes = notes === null ? section : section.replace(notes, " ");
  const text = collapseWhitespace(
    decodeEntities(
      stripTags(
        withoutNotes.replace(/<(code|pre)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " "),
      ),
    ),
  );
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("[", i);
    if (open === -1) break;
    const close = text.indexOf("]", open + 1);
    if (close === -1) break;
    if (text[close + 1] !== "(") {
      i = open + 1;
      continue;
    }
    const end = text.indexOf(")", close + 2);
    if (end === -1) break;
    const whole = text.slice(open, end + 1);
    const display = text.slice(open + 1, close);
    const body = text.slice(close + 2, end);
    const isIpa =
      body.startsWith("/") && body.endsWith("/") && body.length >= 2;
    const inner = isIpa ? body.slice(1, -1) : body;
    if (
      display.trim() === "" ||
      inner.trim() === "" ||
      display.includes("[") ||
      (!isIpa && LINK_BODY.test(body.trim()))
    ) {
      i = open + 1;
      continue;
    }
    return whole;
  }
  return null;
}

/**
 * A cue marker whose `<<` or `>>` is HTML-escaped, anywhere in a slide's
 * notes.
 *
 * `scanMarkers` above matches the literal `<<…>>` form only, so an escaped
 * marker is neither stripped from the narration nor fired as a cue: the voice
 * reads "reveal target s2a" out loud and nothing on the slide moves. One
 * published presentation carried 13 of them and spent 20 seconds of its 88
 * saying them.
 *
 * The test is the marker grammar from the authoring spec — `<<command args>>`
 * with both delimiters literal — rather than a list of command names, so
 * `reveal`, `fire`, `set` and any command the spec adds later are all covered.
 * Only the notes are scanned: a slide that puts marker syntax on screen writes
 * it escaped on purpose, and that is correct.
 */
const CUE_MARKER_IN_NOTES =
  /(&lt;&lt;|<<)(\s*[a-zA-Z][\w-]*[\s\S]*?)(&gt;&gt;|>>)/g;

function escapedCueMarkers(rawNotes) {
  const found = [];
  for (const m of rawNotes.matchAll(CUE_MARKER_IN_NOTES)) {
    if (m[1] === "<<" && m[3] === ">>") continue;
    const body = m[2].length > 60 ? `${m[2].slice(0, 60)}…` : m[2];
    found.push({ escaped: `${m[1]}${body}${m[3]}`, fixed: `<<${body}>>` });
  }
  return found;
}

// ── Player-shell CSS: a port of packages/presentation-format/src/shell-css.ts,
// which the server runs on every publish. Keep the two in step.

/** Every <style> block's text, comments removed. */
function styleBlocks(html) {
  const css = [];
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    css.push(m[1]);
  }
  return css.join("\n").replace(/\/\*[\s\S]*?(\*\/|$)/g, " ");
}

const CSS_GROUPING_AT_RULES = new Set([
  "media",
  "supports",
  "container",
  "layer",
  "scope",
  "document",
  "-moz-document",
]);
const CSS_GENERATES_CONTENT =
  /(?:^|[;{\s])content\s*:\s*(?!\s*(?:none|normal)\s*(?:!important\s*)?(?:;|$))/i;

/** Selectors whose ::before/::after can land on the player's html or body. */
export function shellStylingSelectors(css) {
  const found = [];
  for (const rule of cssStyleRules(css)) {
    if (!CSS_GENERATES_CONTENT.test(rule.declarations)) continue;
    for (const selector of cssSplitTopLevel(rule.prelude, ",")) {
      const trimmed = selector.trim();
      if (trimmed !== "" && cssDrawsOnShell(trimmed)) found.push(trimmed);
    }
  }
  return found;
}

function cssStyleRules(css) {
  const rules = [];
  let start = 0;
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      i = cssSkipString(css, i);
      continue;
    }
    if (ch === ";" || ch === "}") {
      start = ++i;
      continue;
    }
    if (ch !== "{") {
      i++;
      continue;
    }
    const prelude = css.slice(start, i).trim();
    if (prelude.startsWith("@")) {
      const name = (/^@([-\w]+)/.exec(prelude)?.[1] ?? "").toLowerCase();
      if (CSS_GROUPING_AT_RULES.has(name)) {
        start = ++i;
        continue;
      }
      i = cssSkipBlock(css, i);
    } else {
      const end = cssSkipBlock(css, i);
      if (prelude !== "") {
        rules.push({ prelude, declarations: css.slice(i + 1, end - 1) });
      }
      i = end;
    }
    start = i;
  }
  return rules;
}

function cssSkipString(text, open) {
  const quote = text[open];
  let i = open + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote || text[i] === "\n") return i + 1;
    i++;
  }
  return i;
}

function cssSkipBlock(css, open) {
  let depth = 0;
  let i = open;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      i = cssSkipString(css, i);
      continue;
    }
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return i;
}

function cssSplitTopLevel(text, sep) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = cssSkipString(text, i) - 1;
      continue;
    }
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function cssCompounds(selector) {
  const out = [];
  let depth = 0;
  let current = "";
  let pending = "";
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (depth === 0 && (ch === ">" || ch === "+" || ch === "~")) {
      if (current !== "") out.push({ combinator: pending, text: current });
      current = "";
      pending = ch;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      if (current !== "") {
        out.push({ combinator: pending, text: current });
        current = "";
        pending = " ";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = cssSkipString(selector, i);
      current += selector.slice(i, end);
      i = end - 1;
      continue;
    }
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    current += ch;
  }
  if (current !== "") out.push({ combinator: pending, text: current });
  if (out[0]) out[0].combinator = "";
  return out;
}

function cssMatchingClose(text, open, opener, closer) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === opener) depth++;
    else if (text[i] === closer) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

function cssSkipIdent(text, from) {
  let i = from;
  while (i < text.length && /[-\w\\]/.test(text[i])) i++;
  return i;
}

function cssParseCompound(text) {
  const parts = {
    type: null,
    ids: 0,
    classes: 0,
    attributes: [],
    pseudoClasses: [],
    pseudoElement: null,
  };
  const head = /^(\*|[a-zA-Z][-\w]*)/.exec(text);
  let i = 0;
  if (head) {
    parts.type = head[1].toLowerCase();
    i = head[0].length;
  }
  while (i < text.length) {
    const ch = text[i];
    if (ch === "[") {
      const name = /^\[\s*([-\w]+)/.exec(text.slice(i))?.[1] ?? "";
      parts.attributes.push(name.toLowerCase());
      i = cssMatchingClose(text, i, "[", "]");
    } else if (ch === ":") {
      const isElement = text[i + 1] === ":";
      const nameStart = i + (isElement ? 2 : 1);
      const name = (
        /^[-\w]+/.exec(text.slice(nameStart))?.[0] ?? ""
      ).toLowerCase();
      let end = nameStart + name.length;
      if (text[end] === "(") end = cssMatchingClose(text, end, "(", ")");
      if (isElement || name === "before" || name === "after") {
        parts.pseudoElement = name;
      } else {
        parts.pseudoClasses.push(name);
      }
      i = end;
    } else if (ch === "#") {
      parts.ids++;
      i = cssSkipIdent(text, i + 1);
    } else if (ch === ".") {
      parts.classes++;
      i = cssSkipIdent(text, i + 1);
    } else {
      i++;
    }
  }
  return parts;
}

function cssCanBeRoot(parts) {
  if (parts.ids > 0 || parts.classes > 0 || parts.attributes.length > 0) {
    return false;
  }
  if (parts.type !== null && parts.type !== "*" && parts.type !== "html") {
    return false;
  }
  return parts.pseudoClasses.every((p) => p === "root");
}

function cssDrawsOnShell(selector) {
  const chain = cssCompounds(selector);
  const subject = chain[chain.length - 1];
  if (subject === undefined) return false;
  const parts = cssParseCompound(subject.text);
  if (parts.pseudoElement !== "before" && parts.pseudoElement !== "after") {
    return false;
  }
  if (parts.ids > 0 || parts.classes > 0) return false;
  if (!parts.attributes.every((a) => a === "data-layout")) return false;
  if (
    parts.type !== null &&
    parts.type !== "*" &&
    parts.type !== "html" &&
    parts.type !== "body"
  ) {
    return false;
  }
  const onRoot = parts.type === "html" || parts.pseudoClasses.includes("root");
  if (chain.length === 1) return true;
  if (chain.length > 2 || onRoot) return false;
  if (subject.combinator !== " " && subject.combinator !== ">") return false;
  return cssCanBeRoot(cssParseCompound(chain[0].text));
}

/**
 * Everything an author can see before spending a minute of synthesis: a
 * pronunciation marker that did not parse (its leftover `](` is spoken and
 * captioned), a pronunciation marker in slide copy (shown to the viewer and
 * never spoken), a `data-*-spec` whose JSON does not parse (the player renders
 * it as empty space), and an HTML-escaped cue marker (spoken aloud, and its
 * reveal never fires). The first three mirror `validatePronunciationMarkers` /
 * `validateSlideCopyMarkers` / `validateSpecJson` in
 * packages/presentation-format, which the server rejects a publish on; the escaped marker is caught here only, because the server
 * accepts it as prose. `plan` prints these and `publish` refuses to start on
 * them.
 */
export function lintPresentation(html) {
  const problems = [];
  extractSections(html).forEach((section, i) => {
    const id = sectionAttr(section, "id") ?? slideKeyFor(i);
    const where = `slide ${i + 1} (#${id})`;

    // Mirrors validateDualLayout: the server refuses a section without both
    // blocks, because a landscape-only slide clips on a phone.
    const hasLandscape = section.includes('data-layout="landscape"');
    const hasVertical = section.includes('data-layout="vertical"');
    if (!hasLandscape || !hasVertical) {
      const missing =
        !hasLandscape && !hasVertical
          ? "both [data-layout] blocks"
          : hasLandscape
            ? 'the [data-layout="vertical"] block'
            : 'the [data-layout="landscape"] block';
      problems.push(
        `${where}: missing ${missing}. Every slide needs a 1920×1080 ` +
          "landscape block and a 1080×1920 vertical one; a landscape-only " +
          "slide clips on a phone.",
      );
    }

    for (const marker of escapedCueMarkers(rawNotesOf(section) ?? "")) {
      problems.push(
        `${where}: this cue marker is HTML-escaped — \`${marker.escaped}\`. ` +
          `Write it literally: \`${marker.fixed}\`. ` +
          "An escaped marker is read aloud by the voice and never fires.",
      );
    }

    // A stepped element stays hidden until a <<reveal>> names its cue target,
    // so one the narration never names is hidden for the whole slide. Nothing
    // catches this by eye: a screenshot shows every step at once, and the
    // common shape is a list whose first row is named and whose remaining rows
    // silently never arrive. A slide with no notes is stepped by keyboard on
    // purpose, so it is exempt.
    const rawNotes = rawNotesOf(section) ?? "";
    // `<<advance>>` reveals step groups in order without naming any of them,
    // so a slide driven that way carries bare data-step on purpose and none
    // of the checks below apply to it.
    const usesAdvance = /<<\s*advance\s*>>/.test(rawNotes);
    if (rawNotes.trim() !== "" && !usesAdvance) {
      const named = new Set(
        [...rawNotes.matchAll(/<<\s*reveal\s+target=([\w-]+)\s*>>/g)].map(
          (m) => m[1],
        ),
      );
      const targets = new Set();
      const unreached = new Set();
      let missingTarget = 0;
      for (const tag of section.match(/<[a-z][^>]*>/gi) ?? []) {
        const step = /\sdata-step=["']?(\d+)/.exec(tag)?.[1];
        const target = /\sdata-cue-target=["']([\w-]+)["']/.exec(tag)?.[1];
        if (target !== undefined) targets.add(target);
        if (step === undefined || Number(step) === 0) continue;
        if (target === undefined) missingTarget++;
        else if (!named.has(target)) unreached.add(target);
      }
      for (const target of unreached) {
        problems.push(
          `${where}: nothing reveals \`${target}\` — it carries data-step but no ` +
            `\`<<reveal target=${target}>>\` in the narration, so it stays hidden for ` +
            "the whole slide. Give it its own marker, or share the cue id of the " +
            "element it appears with.",
        );
      }
      for (const target of named) {
        if (targets.has(target)) continue;
        problems.push(
          `${where}: \`<<reveal target=${target}>>\` names an element this slide ` +
            "does not have, so the cue fires and reveals nothing.",
        );
      }
      if (missingTarget > 0) {
        problems.push(
          `${where}: ${missingTarget} element(s) carry data-step with no ` +
            "data-cue-target. Give every stepped element both, so keyboard " +
            "stepping and the narration stay in sync.",
        );
      }
    }

    const inCopy = markerInSlideCopy(section);
    if (inCopy !== null) {
      problems.push(
        `${where}: pronunciation marker in slide copy — \`${inCopy}\`. ` +
          "It is shown to the viewer and never spoken. On a slide, write the " +
          'word; the marker belongs in that slide\'s <aside class="notes">.',
      );
    }

    const text = narrationOf(section);
    const shown = stripPronunciation(text);
    const at = shown.indexOf("](");
    if (at !== -1) {
      let start = at;
      while (start > 0 && !/\s/.test(shown[start - 1]) && at - start < 40)
        start--;
      let end = at + 2;
      while (end < shown.length && !/\s/.test(shown[end]) && end - at < 40)
        end++;
      problems.push(
        `${where}: pronunciation marker did not parse — \`${shown.slice(start, end)}\`. ` +
          "One marker per word, never nested: `[Changelog's](/…/)`.",
      );
    }

    const specs = /\sdata-([a-z]+(?:-[a-z]+)*-spec)=(["'])/g;
    for (;;) {
      const m = specs.exec(section);
      if (m === null) break;
      const quoteEnd = section.indexOf(m[2], m.index + m[0].length);
      if (quoteEnd === -1) break;
      const value = decodeEntities(
        section.slice(m.index + m[0].length, quoteEnd),
      );
      specs.lastIndex = quoteEnd + 1;
      try {
        JSON.parse(value);
      } catch (error) {
        const tail = value.length > 60 ? `…${value.slice(-60)}` : value;
        problems.push(
          `${where}: data-${m[1]} is not valid JSON — ${error.message} — ends \`${tail}\`.`,
        );
      }
    }
    const background = sectionAttr(section, "data-background")?.trim();
    if (background?.startsWith("dither:")) {
      const body = background.slice("dither:".length).trim();
      if (body.startsWith("{")) {
        try {
          JSON.parse(body);
        } catch (error) {
          problems.push(
            `${where}: data-background dither spec is not valid JSON — ${error.message}.`,
          );
        }
      }
    }
  });
  // Mirrors validateShellScopedCss: author CSS runs unscoped in the player,
  // whose <body> carries data-layout too.
  for (const selector of shellStylingSelectors(styleBlocks(html))) {
    problems.push(
      `a <style> rule draws a ::before/::after box on the player's own ` +
        `<body>, over every slide and the controls: \`${selector}\`. ` +
        "Scope it to the slide: `section > [data-layout]::before`.",
    );
  }
  return problems;
}

function sectionAttr(section, name) {
  const openEnd = section.indexOf(">");
  if (openEnd === -1) return undefined;
  const tag = section.slice(0, openEnd);
  const pos = tag.indexOf(`${name}=`);
  if (pos === -1) return undefined;
  const after = tag.slice(pos + name.length + 1);
  if (after.startsWith('"')) return after.slice(1).split('"')[0];
  if (after.startsWith("'")) return after.slice(1).split("'")[0];
  const m = after.match(/\S+/);
  return m === null ? undefined : m[0];
}

// ─── bisque-voice ──────────────────────────────────────────────────────────

/**
 * Absolute paths only. `~/.bisque/bin` is usually NOT on PATH, so probing with
 * `command -v` / `where` reports "missing" on a machine where it is installed —
 * and a false "missing" here is the difference between narrating locally and
 * not narrating at all.
 */
export function findTts() {
  const override = process.env.BISQUE_VOICE_BIN;
  if (override) return fs.existsSync(override) ? override : null;
  const home = os.homedir();
  const p =
    process.platform === "win32"
      ? path.join(home, ".bisque", "bin", "bisque-voice.exe")
      : path.join(home, ".bisque", "bin", "bisque-voice");
  return fs.existsSync(p) ? p : null;
}

function requireTts() {
  const bin = findTts();
  if (bin) return bin;
  fail(
    "bisque-voice is not installed (looked for " +
      (process.platform === "win32"
        ? "%USERPROFILE%\\.bisque\\bin\\bisque-voice.exe"
        : "~/.bisque/bin/bisque-voice") +
      ").\n" +
      "Install it, then re-run:\n  node present.mjs install-voice",
  );
}

const VOICE_RELEASES =
  "https://github.com/bisque-cloud/bisque-voice/releases/download";

/** The Apple Developer team that signs bisque-voice for macOS. */
const VOICE_TEAM_ID = "UG9Z22779U";

/** The release archive for a Node platform and architecture. */
export function voiceTriple(platform = process.platform, arch = process.arch) {
  const triples = {
    "darwin/arm64": "aarch64-apple-darwin",
    "darwin/x64": "x86_64-apple-darwin",
    "linux/x64": "x86_64-unknown-linux-gnu",
    "linux/arm64": "aarch64-unknown-linux-gnu",
    "win32/x64": "x86_64-pc-windows-msvc",
    // Windows on ARM runs the x64 build under its own emulation.
    "win32/arm64": "x86_64-pc-windows-msvc",
  };
  const triple = triples[`${platform}/${arch}`];
  if (!triple) {
    throw new Error(
      `bisque-voice has no build for ${platform}/${arch}. It ships ` +
        `${[...new Set(Object.values(triples))].join(", ")}.`,
    );
  }
  return triple;
}

/** An x64 Node on an Apple Silicon Mac reports x64; the arm64 build is the
 *  one that belongs there. */
function thisVoiceTriple() {
  if (process.platform === "darwin" && process.arch === "x64") {
    const res = spawnSync("sysctl", ["-n", "sysctl.proc_translated"], {
      encoding: "utf8",
    });
    if (res.stdout?.trim() === "1") return voiceTriple("darwin", "arm64");
  }
  return voiceTriple();
}

/** Whether version `a` is `b` or newer; both are plain x.y.z. */
export function versionAtLeast(a, b) {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i += 1) {
    if (x[i] !== y[i]) return x[i] > y[i];
  }
  return true;
}

/** Apple's signature on a macOS binary, checked against Bisque's team. */
function checkAppleSignature(file) {
  const run = (args) => spawnSync("codesign", args, { encoding: "utf8" });
  const verified = run(["--verify", "--strict", file]);
  if (verified.error) {
    throw new Error(
      "codesign is missing, so Apple's signature can't be checked. Run " +
        "xcode-select --install, then try again.",
    );
  }
  if (verified.status !== 0) {
    throw new Error("Apple's signature on the download is missing or broken.");
  }
  const team = /^TeamIdentifier=(.*)$/m.exec(
    run(["-dv", "--verbose=4", file]).stderr ?? "",
  )?.[1];
  if (team !== VOICE_TEAM_ID) {
    throw new Error(
      `the download is signed by ${team && team !== "not set" ? `team ${team}` : "nobody"}, not by Bisque (${VOICE_TEAM_ID}).`,
    );
  }
}

/**
 * Download one bisque-voice release, check it, and put it in `binDir`.
 * Throws, having changed nothing there, unless the archive's SHA-256 is the
 * pinned one and, on a Mac, Apple's signature names Bisque.
 */
export async function installVoice({
  binDir,
  triple = thisVoiceTriple(),
  pin = VOICE_PIN,
  releases = VOICE_RELEASES,
}) {
  const expected = pin.checksums[triple];
  if (!expected) throw new Error(`no checksum is pinned for ${triple}.`);
  const url = `${releases}/v${pin.version}/bisque-voice-${triple}.tar.gz`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}.`);
  const archive = Buffer.from(await res.arrayBuffer());
  const got = createHash("sha256").update(archive).digest("hex");
  if (got !== expected) {
    throw new Error(
      `${url} is not the file this skill pins (expected SHA-256 ${expected}, ` +
        `got ${got}).`,
    );
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bisque-voice-"));
  try {
    const files = path.join(tmp, "files");
    fs.mkdirSync(files);
    fs.writeFileSync(path.join(tmp, "voice.tar.gz"), archive);
    // Relative names: GNU tar on Windows reads the C: of a full path as a host.
    const tar = spawnSync("tar", ["-xzf", "voice.tar.gz", "-C", "files"], {
      cwd: tmp,
      encoding: "utf8",
    });
    if (tar.error || tar.status !== 0) {
      throw new Error(
        `tar could not unpack it: ${tar.error?.message ?? tar.stderr.trim()}`,
      );
    }
    const name = triple.includes("windows")
      ? "bisque-voice.exe"
      : "bisque-voice";
    if (triple.endsWith("apple-darwin")) {
      checkAppleSignature(path.join(files, name));
    }
    // Every member: the .exe loads its DLLs from its own folder. Each is
    // renamed into place rather than written over, because a narration may be
    // running from the old file, and macOS kills a binary rewritten in place.
    fs.mkdirSync(binDir, { recursive: true });
    for (const member of fs.readdirSync(files)) {
      const fresh = path.join(binDir, `.${member}.new`);
      fs.copyFileSync(path.join(files, member), fresh);
      fs.chmodSync(fresh, 0o755);
      fs.renameSync(fresh, path.join(binDir, member));
    }
    return path.join(binDir, name);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** `install-voice`: put the pinned bisque-voice in ~/.bisque/bin. A copy
 *  that is already as new stays, and so do the speech models. */
async function cmdInstallVoice() {
  const binDir = path.join(os.homedir(), ".bisque", "bin");
  const bin = path.join(
    binDir,
    process.platform === "win32" ? "bisque-voice.exe" : "bisque-voice",
  );
  if (fs.existsSync(bin)) {
    const res = spawnSync(bin, ["--version"], { encoding: "utf8" });
    const have = /(\d+\.\d+\.\d+)/.exec(res.stdout ?? "")?.[1];
    if (have && versionAtLeast(have, VOICE_PIN.version)) {
      say(`bisque-voice ${have} is already installed: ${bin}`);
      return;
    }
  }
  say(`downloading bisque-voice ${VOICE_PIN.version} from ${VOICE_RELEASES}…`);
  try {
    await installVoice({ binDir });
  } catch (error) {
    fail(`bisque-voice was not installed: ${error?.message ?? error}`);
  }
  say(
    "verified: SHA-256 matches this skill's pin" +
      (process.platform === "darwin" ? ", signed by Bisque" : ""),
  );
  say(`installed: ${bin}`);
}

function runTts(bin, args, { input } = {}) {
  const res = spawnSync(bin, args, {
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    // stderr is progress + errors; let it stream so a model download is visible.
    stdio: ["pipe", "pipe", "inherit"],
  });
  if (res.error) fail(`could not run ${bin}: ${res.error.message}`);
  if (res.status !== 0) fail(`bisque-voice exited ${res.status}`);
  return res.stdout;
}

/** Like runTts, but a failure is a return value, not a process exit — the
 *  doctor smoke test reports problems instead of dying of them. stderr is
 *  captured (not streamed) so a clean doctor run stays clean. */
function runTtsTry(bin, args, { input, timeoutMs } = {}) {
  const res = spawnSync(bin, args, {
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    ...(timeoutMs ? { timeout: timeoutMs } : {}),
  });
  if (res.error) {
    const detail =
      res.error.code === "ETIMEDOUT"
        ? `timed out after ${Math.round((timeoutMs ?? 0) / 1000)}s`
        : res.error.message;
    return { ok: false, detail, stderr: res.stderr ?? "" };
  }
  if (res.status !== 0) {
    return {
      ok: false,
      detail: `bisque-voice exited ${res.status}`,
      stderr: res.stderr ?? "",
    };
  }
  return { ok: true, stdout: res.stdout, stderr: res.stderr ?? "" };
}

function ttsJson(bin, args) {
  return JSON.parse(runTts(bin, args));
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return "size unknown";
  const gb = n / 2 ** 30;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.max(1, Math.round(n / 2 ** 20))} MB`;
}

/** The engine a publish will synthesize with, when one is nameable: an
 *  explicit/settings `--engine`, else the `engine:` qualifier on the voice. */
function engineFor(flags) {
  if (typeof flags.engine === "string" && flags.engine) return flags.engine;
  if (typeof flags.voice === "string" && flags.voice.includes(":")) {
    return flags.voice.split(":")[0];
  }
  return null;
}

/** The two Studio engine families, asked about by predicate instead of by a
 *  regex retyped at each call site — the drift between two such copies is what
 *  let a named-Studio engine skip its own install. `qwen3-clone-*` narrates in
 *  a voice cloned on THIS machine; `qwen3-voices-*` narrates in one of the nine
 *  speakers shipped inside the pack. Both are large on-demand downloads and
 *  both want a forced aligner, so "is this Studio?" has exactly one answer. */
export function isCloneEngine(engineId) {
  return typeof engineId === "string" && /^qwen3-clone-/.test(engineId);
}
export function isNamedStudioEngine(engineId) {
  return typeof engineId === "string" && /^qwen3-voices-/.test(engineId);
}
export function isStudioEngine(engineId) {
  return isCloneEngine(engineId) || isNamedStudioEngine(engineId);
}

/** What a publish must do about `engineId` before synthesizing, given
 *  `bisque-voice engines --json`: `none` (nothing named, or already installed —
 *  a CI cache restore lands here), `install`, or leave it for synthesis to
 *  report — `unknown` to this bisque-voice, or `unsupported` on this build
 *  (kokoro on an Intel Mac), where an install would refuse anyway. */
export function engineInstallPlan(engines, engineId) {
  if (!engineId) return { action: "none" };
  const spec = (Array.isArray(engines) ? engines : []).find(
    (s) => s.id === engineId,
  );
  if (!spec) return { action: "unknown" };
  if (spec.installed) return { action: "none", spec };
  if (spec.unsupported) return { action: "unsupported", spec };
  return { action: "install", spec };
}

/**
 * The engine this publish resolved — from `--voice`, or the channel's or
 * account's saved voice — may not be on this machine yet: the welcome flow
 * saves the pick and the terminal does the download, and a CI runner starts
 * with nothing. Say plainly what will be downloaded and how large, then
 * install it via bisque-voice, so synthesis below just works. An engine
 * bisque-voice does not know, or cannot run here, is left for synthesis to
 * report.
 */
function ensureEngineInstalled(bin, flags) {
  const engineId = engineFor(flags);
  if (!engineId) return;
  let engines;
  try {
    engines = ttsJson(bin, ["engines", "--json"]);
  } catch {
    return; // engines list unavailable — let synthesis surface the real error
  }
  const { action, spec } = engineInstallPlan(engines, engineId);
  if (action === "unknown") {
    say(
      `note: this bisque-voice does not list engine ${engineId} — it may be ` +
        `out of date. If synthesis fails, update bisque-voice first.`,
    );
    return;
  }
  if (action !== "install") return;
  say(
    `The voice engine this publish narrates with (${engineId}) is not on ` +
      `this machine yet. Downloading it now — a one-time ` +
      `${formatBytes(spec.downloadBytes)} download:`,
  );
  say(`  bisque-voice install ${engineId}`);
  // stdout goes to stderr: `install` prints the model path on stdout, and
  // publish's stdout is the one JSON result a caller parses.
  const res = spawnSync(bin, ["install", engineId], {
    stdio: ["inherit", process.stderr, "inherit"],
  });
  if (res.error) {
    fail(`could not run bisque-voice install: ${res.error.message}`);
  }
  if (res.status !== 0) {
    fail(`bisque-voice install ${engineId} exited ${res.status}`);
  }
}

/**
 * COMPATIBILITY BRIDGE. From bisque-voice 0.1.10, `install <studio-engine>`
 * resolves the engine's companion aligner itself (`companionAligner` in
 * `engines --json`) — the aligner requirement is the engine's contract, not
 * this script's knowledge. This covers a machine whose Studio engine predates
 * that, which would otherwise never acquire the companion, since `install` is
 * not run again. Every failure path degrades to a warning rather than blocking
 * the publish: an older bisque-voice still narrates, with the sync caveat
 * stated rather than hidden.
 */
function ensureAlignerInstalled(bin, flags) {
  const engineId = engineFor(flags);
  if (!isStudioEngine(engineId)) return;
  if (flags.align === "none") return; // explicit opt-out
  let aligners;
  try {
    aligners = ttsJson(bin, ["aligners", "--json"]);
  } catch {
    say(
      "note: this bisque-voice has no aligner support — narration sync may " +
        "drift on Studio engines. Update it: node present.mjs install-voice",
    );
    return;
  }
  if (aligners.some((a) => a.installed)) return;
  const spec =
    aligners.find((a) => a.id === "qwen3-q4" && !a.unsupported) ??
    aligners.find((a) => !a.unsupported);
  if (!spec) {
    say(
      "warning: no forced aligner can run in this build. Studio caption and cue timings are approximate; use a supported machine to align the recording.",
    );
    return;
  }
  say(
    `Studio narration needs a forced aligner to keep slides in sync with ` +
      `the voice. Downloading ${spec.id} — a one-time ` +
      `${formatBytes(spec.downloadBytes)} download:`,
  );
  say(`  bisque-voice install ${spec.id}`);
  const res = spawnSync(bin, ["install", spec.id], {
    stdio: ["inherit", process.stderr, "inherit"],
  });
  if (res.error || res.status !== 0) {
    say(
      `note: aligner install failed — continuing with the engine's own ` +
        `timings, which can drift out of sync. Update bisque-voice and retry.`,
    );
  }
}

/**
 * LEGACY clone-provenance state, for bisque-voice older than 0.1.10 only.
 * Newer binaries store provenance in the voice manifest itself (`clone
 * --source-id`, surfaced by `list --json` as `sourceId`) — the manifest is
 * the single source of truth and this file is not written when the binary
 * supports that. Best-effort on both ends: an unreadable file means
 * "unknown", which re-clones — the safe direction.
 */
const CLONE_STATE_PATH = path.join(
  os.homedir(),
  ".bisque",
  "voice-clone-state.json",
);
const SAVED_CLONE_ID = Symbol("saved clone id");

function readCloneState() {
  try {
    return JSON.parse(fs.readFileSync(CLONE_STATE_PATH, "utf8"));
  } catch {
    return {};
  }
}

function writeCloneState(engineId, uploadedAt) {
  try {
    fs.writeFileSync(
      CLONE_STATE_PATH,
      JSON.stringify({ ...readCloneState(), [engineId]: uploadedAt }, null, 2),
    );
  } catch {
    /* unwritable — next publish just re-clones, which is harmless */
  }
}

/** Does this bisque-voice support `clone --source-id` (0.1.10+)? */
function cloneSupportsSourceId(bin) {
  const help = runTtsTry(bin, ["clone", "--help"], { timeoutMs: 15_000 });
  return help.ok && help.stdout.includes("--source-id");
}

/**
 * A `qwen3-clone-*` engine narrates in a voice cloned from the account's
 * reference recording (made in the browser on bisque.cloud/welcome). The
 * clone itself is local and one-time: if this machine already has a
 * CURRENT clone of that recording, use it; otherwise — first run, or the
 * account recording changed since (`/account` re-record) — fetch the
 * recording + its passage and run `bisque-voice clone` here. The
 * recording never needs to be made twice — a new machine, or the other
 * engine size, just re-clones from the same clip. Voice latents stay on
 * this machine.
 */
async function ensureCloneVoiceReady(bin, flags, auth, me) {
  const engineId = engineFor(flags);
  if (!isCloneEngine(engineId)) return;

  // An explicit engine-qualified --voice names its clone directly; a wrong
  // name gets bisque-voice's own error, which lists what exists.
  if (typeof flags.voice === "string" && flags.voice.includes(":")) return;

  const selection = accountCloneSelection(flags, me);
  const {
    id: savedCloneId,
    localName,
    uploadedAt: accountUploadedAt,
  } = selection;
  if (savedCloneId && !selection.exists) {
    fail(
      "The selected saved voice no longer exists. Choose a voice at https://bisque.cloud/settings/voice.",
    );
  }
  const stateKey = savedCloneId ? `${engineId}:${savedCloneId}` : engineId;

  let existing = null;
  const listed = runTtsTry(bin, ["list", "--json"], { timeoutMs: 30_000 });
  if (listed.ok) {
    try {
      const clones = JSON.parse(listed.stdout).filter(
        (v) => v.engine === engineId,
      );
      // "me" is the clone this script manages from the account recording;
      // any other name was cloned by hand and is deliberate — respect it.
      existing =
        clones.find((v) => v.name === localName) ??
        (savedCloneId ? null : (clones[0] ?? null));
    } catch {
      /* unparsable — treat as no clones and try the account */
    }
  }
  if (existing && !savedCloneId && existing.name !== "me") {
    flags.voice = `${engineId}:${existing.name}`;
    say(`voice: ${flags.voice} (cloned by hand on this machine)`);
    return;
  }
  if (existing) {
    // Provenance lives in the voice manifest when the binary supports it
    // (`sourceId` on `list --json`); the local state file is only the
    // fallback for older binaries and for voices cloned before 0.1.10.
    const clonedFrom =
      typeof existing.sourceId === "string"
        ? existing.sourceId
        : readCloneState()[stateKey];
    const current =
      accountUploadedAt === null || clonedFrom === accountUploadedAt;
    if (current) {
      flags.voice = `${engineId}:${localName}`;
      say(`voice: ${flags.voice} (cloned on this machine)`);
      return;
    }
    say(
      "Your account has a newer voice recording than the clone on this " +
        "machine — re-cloning from it…",
    );
  } else {
    say(
      `No ${engineId} voice is cloned on this machine yet — fetching the ` +
        `recording from your account…`,
    );
  }
  let ref;
  try {
    ref = await api(cloneReferenceTarget(auth, savedCloneId), {
      method: "GET",
      auth,
    });
  } catch (error) {
    if (error instanceof ApiError && error.code === "NO_VOICE_CLONE") {
      fail(
        "This account picked its own cloned voice, but has no reference " +
          "recording yet.\nRecord one at https://bisque.cloud/welcome " +
          "(Voice step → Clone my voice), then re-run this command.",
      );
    }
    throw error;
  }
  if (typeof ref?.wavBase64 !== "string" || typeof ref?.passage !== "string") {
    fail(
      "The account's voice-clone recording came back malformed — re-record it at https://bisque.cloud/welcome.",
    );
  }

  const sourceId =
    typeof ref.uploadedAt === "string" ? ref.uploadedAt : accountUploadedAt;
  const manifestProvenance = sourceId !== null && cloneSupportsSourceId(bin);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bisque-clone-"));
  try {
    const wavPath = path.join(tmp, "reference.wav");
    const passagePath = path.join(tmp, "passage.txt");
    fs.writeFileSync(wavPath, Buffer.from(ref.wavBase64, "base64"));
    fs.writeFileSync(passagePath, ref.passage);
    say(`Cloning your voice into ${engineId} — one-time, a few seconds:`);
    say(`  bisque-voice clone --engine ${engineId} --name ${localName}`);
    const args = [
      "clone",
      "--engine",
      engineId,
      "--name",
      localName,
      "--reference",
      wavPath,
      "--transcript-file",
      passagePath,
    ];
    if (manifestProvenance) args.push("--source-id", sourceId);
    const res = spawnSync(bin, args, { stdio: "inherit" });
    if (res.error)
      fail(`could not run bisque-voice clone: ${res.error.message}`);
    if (res.status !== 0) fail(`bisque-voice clone exited ${res.status}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // Older binaries can't record provenance in the manifest — keep it here.
  if (!manifestProvenance && sourceId !== null) {
    writeCloneState(stateKey, sourceId);
  }
  flags.voice = `${engineId}:${localName}`;
  say(`voice: ${flags.voice} (cloned from your account's recording)`);
}

// ─── credentials ─────────────────────────────────────────────────────────

const CONFIG_PATH = path.join(os.homedir(), ".bisque", "config.json");

/**
 * The saved accounts, or null when nothing has been saved. A file that is
 * there and can't be read is an error, never "no accounts": `login` once took
 * a typo in it for an empty file and wrote over every other account.
 */
function readConfig() {
  let text;
  try {
    text = fs.readFileSync(CONFIG_PATH, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new ConfigError(error?.message ?? String(error));
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    // Not the parser's own message: Node quotes the text around the mistake,
    // and that text can be a key.
    throw new ConfigError("it is not valid JSON");
  }
  const isObject = (value) =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (
    !isObject(config) ||
    (config.profiles !== undefined && !isObject(config.profiles))
  ) {
    throw new ConfigError("it does not hold a list of accounts");
  }
  return config;
}

class ConfigError extends Error {
  constructor(why) {
    super(
      `${CONFIG_PATH} can't be read: ${why}. It holds your saved Bisque ` +
        `accounts, so nothing was changed. Fix it, or move it aside and sign ` +
        `in again.`,
    );
  }
}

/**
 * Replace the config in one step: a complete new file beside it, renamed over
 * it, so a run that stops halfway leaves the old one whole. Owner-only,
 * whatever the old file allowed, because it holds API keys. A config that is
 * a symlink stays one, and the file it points at is replaced.
 */
function writeConfig(config) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  let target = CONFIG_PATH;
  try {
    target = fs.realpathSync(CONFIG_PATH);
  } catch {
    /* no file yet */
  }
  const fresh = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(fresh, JSON.stringify(config, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    fs.renameSync(fresh, target);
  } catch (error) {
    fs.rmSync(fresh, { force: true });
    throw error;
  }
}

/**
 * Report whether `~/.bisque/config.json` is readable by anyone but its owner.
 * Windows ACLs are not POSIX bits and `mode` there says nothing useful, so
 * this checks only where the answer means something.
 */
function reportConfigPermissions() {
  if (process.platform === "win32") return;
  let mode;
  try {
    mode = fs.statSync(CONFIG_PATH).mode & 0o777;
  } catch {
    return; // no config file — nothing is exposed
  }
  if ((mode & 0o077) === 0) {
    say(`config     : ${CONFIG_PATH} (0${mode.toString(8)}, owner-only)`);
    return;
  }
  say(
    `config     : ${CONFIG_PATH} is 0${mode.toString(8)} — it holds an API key\n` +
      `             and every account on this machine can read it. Fix:\n` +
      `             chmod 600 ${CONFIG_PATH}`,
  );
}

/** `.bisque.json` — the committed, per-repo pin of which account this
 *  directory speaks for. Walked up from `from`, exactly as the `bisque` CLI
 *  does, so both tools agree about whose presentation this is. */
function pinnedProfile(from) {
  let dir = path.resolve(from);
  for (;;) {
    try {
      const pinned = JSON.parse(
        fs.readFileSync(path.join(dir, ".bisque.json"), "utf8"),
      );
      if (typeof pinned.profile === "string" && pinned.profile)
        return pinned.profile;
    } catch {
      /* absent or unreadable — keep walking */
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** `.bisque.json` may also pin the ORGANIZATION this directory publishes
 *  into (`{"org": "acme"}`): every publish from the repo then goes to the
 *  company's library on bisque.team instead of a personal channel. Same
 *  upward walk as the profile pin. `--org` overrides; `--org ""` clears. */
function pinnedOrg(from) {
  let dir = path.resolve(from);
  for (;;) {
    try {
      const pinned = JSON.parse(
        fs.readFileSync(path.join(dir, ".bisque.json"), "utf8"),
      );
      if (typeof pinned.org === "string" && pinned.org) return pinned.org;
    } catch {
      /* absent or unreadable — keep walking */
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * `--profile` → node → env → `.bisque.json` → `present` → `default` → the
 * only one.
 *
 * A Bisque node on this computer is signed in to the account and offers it
 * on a unix socket, named by `BISQUE_NODE` with the account in
 * `BISQUE_USER_ID`. A process started that way holds no key: every call
 * goes to the socket, which adds the account's key, as the `bisque` command
 * does with the same two variables.
 *
 * A profile named on the command line is what the person asked for on this
 * run, so it beats a key in the environment, as a flag beats an environment
 * variable in `gh` and `aws`. Something that starts this for an agent can
 * then hand it one account's key in the environment and the agent can still
 * publish a test with `--profile test`.
 *
 * On a node, `--profile test` is asked of the node rather than read from the
 * file: the node serves the computer's test account the same way it serves
 * the job's, and holds its key too.
 *
 * It refuses to guess between several accounts: publishing someone's briefing
 * to the wrong account is silent and not obviously undoable. Credentials come
 * from the environment and `~/.bisque/config.json` only; `login` below always
 * writes that file, so there is exactly one place to look when resolution
 * surprises someone.
 */
export function resolveAuth({ profile, cwd = process.cwd() } = {}) {
  const envKey = process.env.BISQUE_API_KEY;
  const envUser = process.env.BISQUE_USER_ID;
  const node = process.env.BISQUE_NODE?.trim();
  if (!profile && node && envUser) {
    return { node, userId: envUser, from: "environment (Bisque node)" };
  }
  if (profile === "test" && node && envUser) {
    return {
      node,
      userId: envUser,
      nodeProfile: "test",
      from: "environment (Bisque node, test account)",
    };
  }
  if (!profile && envKey && envUser) {
    return { apiKey: envKey, userId: envUser, from: "environment" };
  }
  // A GitHub Actions job publishing as its repository: no Bisque account, the
  // job's own GitHub-signed identity instead. Opt-in, so a self-hosted runner
  // with a saved profile never switches identity because a workflow happens
  // to hold `id-token: write`.
  if (!profile && process.env.BISQUE_GITHUB_OIDC === "1") {
    return {
      apiKey: "github-oidc",
      userId: "",
      githubOidc: true,
      from: "environment (GitHub Actions OIDC)",
    };
  }
  let profiles;
  try {
    profiles = readConfig()?.profiles ?? {};
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { error: error.message, unreadable: true };
  }
  const usable = Object.entries(profiles)
    .filter(([, p]) => profileKey(p) && p?.userId)
    .map(([name]) => name);
  const asked = profile ?? process.env.BISQUE_PROFILE ?? pinnedProfile(cwd);
  const pick = (name, why) =>
    usable.includes(name)
      ? {
          apiKey: profileKey(profiles[name]),
          userId: profiles[name].userId,
          profile: name,
          from: why,
        }
      : null;

  if (asked) {
    const chosen = pick(asked, `profile ${asked}`);
    if (chosen) return chosen;
    if (profiles[asked]?.userId) {
      return { error: keyOutOfReach(asked) };
    }
    return {
      error: `Profile ${JSON.stringify(asked)} has no stored credentials. Available: ${usable.join(", ") || "(none)"}.`,
    };
  }
  const fallback =
    pick("present", "profile present") ?? pick("default", "profile default");
  if (fallback) return fallback;
  if (usable.length === 1) return pick(usable[0], `profile ${usable[0]}`);
  if (usable.length > 1) {
    return {
      error:
        `Several Bisque accounts are configured (${usable.join(", ")}) and none is ` +
        `pinned. Pass --profile <name>, set BISQUE_PROFILE, or commit a ` +
        `.bisque.json with {"profile": "<name>"}.`,
    };
  }
  const outOfReach = Object.keys(profiles).filter((n) => profiles[n]?.userId);
  if (outOfReach.length === 1) return { error: keyOutOfReach(outOfReach[0]) };
  return null;
}

/** The key this script uses from a saved profile: the publish-only one
 *  `login` below saved, else the account's full key. */
function profileKey(profile) {
  return profile?.publishKey ?? profile?.apiKey;
}

/**
 * A profile with an account but no key in the file: `bisque` 0.25.0 and
 * earlier kept the key in the macOS keychain, where only that binary can
 * read it. Signing in again with any newer `bisque`, or with `login` here,
 * writes it to the file every tool reads.
 */
function keyOutOfReach(name) {
  return (
    `Profile ${JSON.stringify(name)} has its key in the macOS keychain, where ` +
    `only the \`bisque\` command can read it. Run \`bisque update\` and then ` +
    `\`bisque login --profile ${name}\`, or \`node present.mjs login --profile ` +
    `${name}\`, once; either writes the key to ${CONFIG_PATH}, which every ` +
    `tool reads.`
  );
}

/** What to run when Bisque rejects a saved key (HTTP 401). */
function rejectedKeyMessage(auth) {
  const flag = auth.profile ? ` --profile ${auth.profile}` : "";
  return (
    `Bisque rejected the API key from ${auth.from}: it was revoked, or it is ` +
    `not one Bisque issued. Sign in again with \`node present.mjs login${flag}\` ` +
    `(or \`bisque login${flag}\`); the new key replaces this one in ` +
    `${CONFIG_PATH}.`
  );
}

/**
 * Claude's session inside anthropics/claude-code-action, which sets this
 * entrypoint (base-action/src/parse-sdk-options.ts) and removes the variables
 * that mint the run's GitHub identity, so nothing in it can publish.
 */
function insideClaudeCodeAction() {
  return process.env.CLAUDE_CODE_ENTRYPOINT === "claude-code-github-action";
}

const CLAUDE_CODE_ACTION_PUBLISH =
  "This is Claude's session inside anthropics/claude-code-action, which " +
  "removes the means to publish from it, whatever the workflow grants. Stop " +
  "before `publish`: run `narrate` in the voice the workflow names, judge and " +
  "fix what it reports, and leave the presentation and its audio/ in the " +
  "folder. A later job publishes them with bisque-cloud/presenter's " +
  "`presentation:` input.";

function requireAuth(flags = {}, cwd = process.cwd()) {
  const auth = resolveAuth({
    profile: typeof flags.profile === "string" ? flags.profile : undefined,
    cwd,
  });
  if (auth?.apiKey || auth?.node) {
    if (!auth.from.startsWith("environment")) say(`using ${auth.from}`);
    return auth;
  }
  if (auth?.error) fail(auth.error);
  if (insideClaudeCodeAction()) fail(CLAUDE_CODE_ACTION_PUBLISH);
  fail(
    "No Bisque credentials. Run `node present.mjs login` (browser sign-in; " +
      "`bisque login` does the same if you use the bisque command), or set " +
      "BISQUE_API_KEY and BISQUE_USER_ID.",
  );
}

/** The audience the server checks on a GitHub OIDC token. */
const GITHUB_OIDC_AUDIENCE = "bisque.cloud";
let githubOidcCache = null;

/**
 * A GitHub Actions OIDC token for this job, minted the way `actions/core`
 * does. GitHub's tokens live minutes and narration can outlast one, so each
 * request gets a token at most a minute old rather than one from the start.
 */
async function githubOidcToken() {
  if (githubOidcCache && Date.now() - githubOidcCache.at < 60_000) {
    return githubOidcCache.value;
  }
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !token) {
    // claude-code-action deletes both variables from Claude's environment
    // (base-action/src/parse-sdk-options.ts), whatever the workflow grants,
    // so `id-token: write` is the wrong fix there.
    if (insideClaudeCodeAction()) fail(CLAUDE_CODE_ACTION_PUBLISH);
    fail(
      "BISQUE_GITHUB_OIDC=1 needs a GitHub Actions job that may request an " +
        "OIDC token: add `permissions: id-token: write` to the workflow.",
    );
  }
  const u = new URL(url);
  u.searchParams.set("audience", GITHUB_OIDC_AUDIENCE);
  const res = await fetch(u, { headers: { authorization: `bearer ${token}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.value !== "string") {
    fail(`GitHub would not issue an OIDC token (HTTP ${res.status}).`);
  }
  githubOidcCache = { value: body.value, at: Date.now() };
  return body.value;
}

async function authHeaders(auth) {
  if (auth.node) {
    return auth.nodeProfile
      ? {
          "x-bisque-user-id": auth.userId,
          "x-bisque-profile": auth.nodeProfile,
        }
      : { "x-bisque-user-id": auth.userId, ...deliveryHeader(auth) };
  }
  if (auth.githubOidc) {
    return { authorization: `Bearer ${await githubOidcToken()}` };
  }
  return {
    authorization: `Bearer ${auth.apiKey}`,
    "x-bisque-user-id": auth.userId,
    ...deliveryHeader(auth),
  };
}

/**
 * The account the environment gives a job: a Bisque node's, or a key in the
 * environment. Only it is a Factory task's; a `--profile` is the person's
 * own choice on this run, such as `--profile test`.
 */
function environmentAccount(auth) {
  return (auth.node && !auth.nodeProfile) || auth.from === "environment";
}

/**
 * `X-Bisque-Delivery`: the Factory task this run works on, as the `bisque`
 * command sends it. Bisque reads it to act as the member who asked for the
 * task once they allowed it, and otherwise to let the run publish only the
 * task's result (functions/bisque `artifacts/requester-account.ts`). A
 * publish names the task it delivers to (`auth.delivery`, set by
 * `publishDelivery`, null for a company publish or `--delivery ""`);
 * anything else names `$BISQUE_DELIVERY`.
 */
export function deliveryHeader(auth, env = process.env) {
  const delivery =
    auth.delivery !== undefined
      ? auth.delivery
      : environmentAccount(auth)
        ? env.BISQUE_DELIVERY?.trim() || null
        : null;
  return delivery ? { "x-bisque-delivery": delivery } : {};
}

// ─── HTTP ────────────────────────────────────────────────────────────────

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * One request over the Bisque node's socket: plain HTTP/1.1, the request this
 * would have sent to bisque.cloud, without a key. The node answers with
 * Bisque's status and body, or with its own refusal saying why.
 */
function nodeRequest(socketPath, target, { method, headers, body }) {
  const payload = body === undefined ? undefined : Buffer.from(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: target,
        method,
        headers: { ...headers, "content-length": payload?.length ?? 0 },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", (error) =>
      reject(
        new Error(
          `The Bisque node at ${socketPath} is not answering (${error.message}).`,
        ),
      ),
    );
    req.end(payload);
  });
}

async function api(target, { method = "POST", body, auth } = {}) {
  const url = target.startsWith("http") ? target : BASE + target;
  const init = {
    method,
    headers: {
      ...(auth ? await authHeaders(auth) : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
  let res;
  if (auth?.node && !target.startsWith("http")) {
    res = await nodeRequest(auth.node, target, init);
  } else {
    const answer = await fetch(url, init);
    res = { ok: answer.ok, status: answer.status, text: await answer.text() };
  }
  const text = res.text;
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body — surfaced raw below */
  }
  if (!res.ok) {
    // A saved key that was revoked answers 401 on every call; saying only
    // "Invalid API key." left people (and agents) guessing which sign-in to
    // run. Keys from the environment or GitHub are the caller's to replace.
    const rejected =
      res.status === 401 && auth && !auth.githubOidc && auth.profile;
    throw new ApiError(
      res.status,
      json?.error?.code ?? "HTTP_ERROR",
      rejected
        ? rejectedKeyMessage(auth)
        : (json?.error?.message ?? text.slice(0, 500)),
    );
  }
  return json;
}

// ─── account preflight (/api/me) ─────────────────────────────────────────

/**
 * GET /api/me — the account snapshot behind both preflights. Best-effort:
 * an old server, a proxy, or a network blip must never break a publish that
 * would have succeeded before this call existed, so every failure degrades
 * to `null` (with a note) and the caller behaves exactly as it always did —
 * including the 412 USERNAME_REQUIRED recovery, which stays as the fallback.
 */
async function fetchMeSafe(auth, flags = {}) {
  const target = accountReadTarget(auth, flags);
  try {
    return await api(target, { method: "GET", auth });
  } catch (error) {
    // A revoked key is not a blip to continue past: `api` already carries
    // the sign-in to run, and printing only "401 HTTP_ERROR" dropped it.
    if (error instanceof ApiError && error.status === 401 && auth?.profile) {
      say(`credentials: REJECTED — ${error.message}`);
      return null;
    }
    // A Factory task another member asked for, before they let the Factory
    // use their account: the owner's saved voice is not theirs to use.
    if (
      error instanceof ApiError &&
      error.code === "REQUESTER_ACCESS_REQUIRED"
    ) {
      say(
        `note: ${error.message} Until then, name a stock voice, e.g. --voice kokoro:af_heart.`,
      );
      return null;
    }
    const detail =
      error instanceof ApiError
        ? `${error.status} ${error.code}`
        : (error?.message ?? String(error));
    say(
      `note: ${target.split("?")[0]} preflight failed (${detail}) — continuing without it.`,
    );
    return null;
  }
}

/**
 * Where the account's settings are read from. A key reads /api/me, the
 * whole account snapshot, unless the run works on a Factory task: /api/me
 * reads the key's own account whatever the task, and the task may be
 * another member's, whose voice is theirs. A Bisque node forwards the
 * public API (/v1/…) alone. So beside a node, or for a task, the read is
 * GET /v1/narration/voice, which reads the account the task's publish
 * lands in (functions/bisque `presentations/narration-voice.ts`): the `account`
 * and `settings` fields of /api/me that narration uses — the account voice,
 * the one channel's override and the selected clone's recording — and
 * nothing else, so the code below reads both the same way. The handle the
 * publish targets and a saved voice named with --voice clone-<id> go in the
 * query, so the server includes that channel's voice and that recording.
 */
export function accountReadTarget(auth, flags) {
  if (!readsThroughPublicApi(auth)) return "/api/me";
  const query = new URLSearchParams();
  const handle = typeof flags?.handle === "string" ? flags.handle.trim() : "";
  if (handle) query.set("handle", handle);
  if (
    typeof flags?.voice === "string" &&
    /^clone-[a-z0-9-]{1,64}$/.test(flags.voice)
  ) {
    query.set("voiceId", flags.voice);
  }
  const q = query.toString();
  return `/v1/narration/voice${q ? `?${q}` : ""}`;
}

/** Whether account reads go to /v1/narration/voice: through a node, or for
 *  a Factory task (`accountReadTarget`). */
function readsThroughPublicApi(auth) {
  return (
    Boolean(auth?.node) || Object.keys(deliveryHeader(auth ?? {})).length > 0
  );
}

/** The recording a clone is made from: /api/voice-clone-reference by key,
 *  and the same payload at /v1/narration/voice/reference through a node or
 *  for a Factory task. */
export function cloneReferenceTarget(auth, savedCloneId) {
  const base = readsThroughPublicApi(auth)
    ? "/v1/narration/voice/reference"
    : "/api/voice-clone-reference";
  return savedCloneId
    ? `${base}?voiceId=${encodeURIComponent(savedCloneId)}`
    : base;
}

/**
 * The handle a publish will land under, for voice resolution: an explicit
 * `--handle`, else the account's default username. Absent when the account
 * has no username at all (a first publish stops on that anyway).
 */
function publishHandle(flags, me) {
  const explicit = typeof flags?.handle === "string" ? flags.handle.trim() : "";
  if (explicit) return explicit.toLowerCase();
  const username = me?.account?.username;
  return typeof username === "string" && username
    ? username.toLowerCase()
    : null;
}

/**
 * The `settings` object on /api/me — defaults set at bisque.cloud. Contract:
 * the object and every field in it are OPTIONAL; an absent field means "not
 * set", never an error. Fields this script understands: `voiceId` (e.g.
 * "kokoro:af_heart") and `engine` (a bisque-voice engine id). `model` is
 * server-side narration only, so it is read but unused here. Anything
 * non-string is ignored.
 *
 * A channel may carry its own voice (`channelVoices.<handle>`), and it wins
 * over the account's when this publish targets that channel — the same
 * precedence the server applies to narration it synthesizes itself. Both
 * fields are taken from the channel entry together, never mixed with the
 * account's, so a channel that sets only an engine can't inherit a voice id
 * saved for a different one. Pass the handle to get that; omit it and this
 * is the account voice, unchanged.
 */
function accountSettings(me, handle) {
  const s = me?.settings;
  if (!s || typeof s !== "object" || Array.isArray(s)) return {};
  const str = (v) => (typeof v === "string" && v !== "" ? v : undefined);

  const channel = handle ? s.channelVoices?.[handle] : undefined;
  const voice =
    channel && typeof channel === "object" && !Array.isArray(channel)
      ? channel
      : s;

  return {
    voiceId: str(voice.voiceId),
    engine: str(voice.engine),
    model: str(s.model),
    fromChannel: voice !== s ? handle : undefined,
  };
}

/** A stable cache per saved voice; display-name edits never trigger a re-clone. */
export function accountCloneSelection(flags, me) {
  const saved = accountSettings(me, publishHandle(flags, me));
  const id =
    flags[SAVED_CLONE_ID] ??
    (isCloneEngine(saved.engine) &&
    /^clone-[a-z0-9-]{1,64}$/.test(saved.voiceId ?? "")
      ? saved.voiceId
      : null);
  const recording =
    id && id !== "clone-default"
      ? me?.settings?.voiceClones?.[id]
      : me?.settings?.voiceClone;
  return {
    id,
    localName: id && id !== "clone-default" ? id : "me",
    uploadedAt:
      typeof recording?.uploadedAt === "string" ? recording.uploadedAt : null,
    exists: !!recording,
  };
}

/** A settings voiceId that LOCAL synthesis can actually speak, resolved
 *  against the engine it was saved with — a bare voice id means nothing on its
 *  own, so the engine is part of the question. Engine-qualified ids
 *  ("kokoro:af_heart", "qwen3-clone-17b:narrator") pass through; a bare id under
 *  a named-Studio engine is one of that pack's nine speakers (ryan, uncle_fu,
 *  …) and gets that engine's prefix; a bare Kokoro voice gets "kokoro:"; an
 *  bare 10–40 alphanumeric id is a cloud voice — not speakable here → null.
 *  The speaker name is deliberately NOT checked against a list:
 *  bisque-voice validates it against the model's own speaker table and names
 *  the real alternatives, so a second copy of the nine ids here would only be
 *  one more thing to drift. Publish and doctor both resolve through this, so
 *  they cannot disagree about what the account's own voice is. */
export function localVoiceRef(voiceId, engineId) {
  if (!voiceId) return null;
  if (voiceId.includes(":")) return voiceId;
  if (isNamedStudioEngine(engineId)) return `${engineId}:${voiceId}`;
  if (/^[a-z]{2}_[a-z0-9]+$/i.test(voiceId)) return `kokoro:${voiceId}`;
  return null;
}

/** Fill flags the caller did not pass from the account's settings. Explicit
 *  flags always win; an engine setting that contradicts the voice's own
 *  `engine:` qualifier is dropped rather than handed to bisque-voice as a
 *  conflict. */
export function applyAccountSettings(flags, me) {
  const settings = accountSettings(me, publishHandle(flags, me));
  // An explicit saved voice is prepared by ensureCloneVoiceReady, just like a
  // settings selection. Other --voice values keep their existing precedence.
  if (
    typeof flags.voice === "string" &&
    /^clone-[a-z0-9-]{1,64}$/.test(flags.voice)
  ) {
    flags[SAVED_CLONE_ID] = flags.voice;
    delete flags.voice;
    flags.engine ??= isCloneEngine(settings.engine)
      ? settings.engine
      : "qwen3-clone-06b";
  }
  const source = settings.fromChannel
    ? `@${settings.fromChannel} setting`
    : "account setting";
  if (!flags.voice && !flags[SAVED_CLONE_ID] && settings.voiceId) {
    if (
      isCloneEngine(engineFor(flags) ?? settings.engine) &&
      /^clone-[a-z0-9-]{1,64}$/.test(settings.voiceId)
    ) {
      flags[SAVED_CLONE_ID] = settings.voiceId;
    } else {
      // An explicit --engine outranks the account's, and inside this branch
      // flags.voice is unset — so engineFor() is exactly "the engine this publish
      // will run", which is the engine a bare voiceId must be read under.
      const local = localVoiceRef(
        settings.voiceId,
        engineFor(flags) ?? settings.engine,
      );
      if (local) {
        flags.voice = local;
        say(`voice: ${local} (${source})`);
      } else {
        say(
          `note: ${source} ${JSON.stringify(settings.voiceId)} is not ` +
            `a local voice; pass --voice, or change the setting on bisque.cloud.`,
        );
      }
    }
  }
  const voiceEngine =
    typeof flags.voice === "string" && flags.voice.includes(":")
      ? flags.voice.split(":")[0]
      : null;
  if (!flags.engine && settings.engine) {
    if (settings.engine === "elevenlabs") {
      // A cloud voice, not a bisque-voice engine. Local synthesis cannot run
      // it, and handing it over produces an unknown-engine error that says
      // nothing about where the setting came from.
      say(
        `note: ${settings.fromChannel ? `@${settings.fromChannel} is` : "this account is"} ` +
          `set to a cloud voice, and narration here is local. Pass ` +
          `--voice <engine:voice>, or pick a local voice at ` +
          `bisque.cloud/welcome.`,
      );
    } else if (!voiceEngine || voiceEngine === settings.engine) {
      flags.engine = settings.engine;
      say(`engine: ${settings.engine} (${source})`);
    }
  }
}

/** `--fallback-voice` is the voice for a publish that names none and has none
 *  saved: the lowest rung, below the channel's and the account's settings, so
 *  a caller that must always produce audio (CI) never outranks a voice the
 *  owner picked. `--voice` is the opposite — it always wins. Runs after
 *  applyAccountSettings, with `me` as /api/me returned it (null when the read
 *  failed).
 *
 *  The fallback stands for "this account saved no voice", so it applies only
 *  when /api/me was read and says so. An unreadable /api/me, or a saved voice
 *  that local synthesis cannot speak (a cloud voice), is not "none saved":
 *  narrating the fallback there is the wrong voice, published as if it were
 *  right. Those return the reason to stop instead, before anything is
 *  synthesized or uploaded. Returns null when publish may go on. */
export function applyFallbackVoice(flags, me, { accountless = false } = {}) {
  const fallback = flags["fallback-voice"];
  if (typeof fallback !== "string" || !fallback) return null;
  if (flags.voice || flags.engine) return null;
  if (!me && !accountless) {
    return (
      "could not read this account's saved voice from bisque.cloud " +
      "(the settings read failed, see the note above), so the voice it would narrate " +
      `in is unknown. Not falling back to ${fallback}: that may not be the ` +
      "voice saved for this channel. Retry, or pass --voice <engine:voice> " +
      "to choose one."
    );
  }
  const saved = accountSettings(me, publishHandle(flags, me));
  if (saved.voiceId || saved.engine) {
    const source = saved.fromChannel ? `@${saved.fromChannel}` : "this account";
    return (
      `${source} has a saved voice (${saved.engine ?? "?"}:` +
      `${saved.voiceId ?? "?"}) that cannot be narrated here. Not falling ` +
      `back to ${fallback}, which would publish in a different voice. Pass ` +
      "--voice <engine:voice>, or pick a local voice at bisque.cloud/welcome."
    );
  }
  flags.voice = fallback;
  say(`voice: ${fallback} (fallback — none passed or saved)`);
  return null;
}

// ─── doctor smoke synthesis ──────────────────────────────────────────────

const SMOKE_TEXT = "Bisque.";
const SMOKE_TIMEOUT_MS = 180_000;
/** Encoded audio is peak-normalized to 0.89 full scale, so real speech sits
 *  far above this, while output that is digitally silent (all-zero or NaN
 *  samples both quantize to 0) sits at ~0. */
const SMOKE_SILENCE_RMS = 0.005;

/** RMS of a 16-bit PCM WAV, as a fraction of full scale. Walks the chunk
 *  list to the `data` chunk rather than assuming a 44-byte header. */
function wavRms(buf) {
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === "data") {
      const end = Math.min(off + 8 + size, buf.length);
      let sum = 0;
      let n = 0;
      for (let i = off + 8; i + 1 < end; i += 2) {
        const s = buf.readInt16LE(i) / 32768;
        sum += s * s;
        n += 1;
      }
      return n > 0 ? Math.sqrt(sum / n) : 0;
    }
    off += 8 + size + (size % 2);
  }
  return 0;
}

/** Voices excluded from every listing (they still synthesize when named
 *  explicitly via --voice): af_nicole is a whisper/ASMR-register voice,
 *  wrong for presentation narration. */
const UNLISTED_VOICES = new Set(["af_nicole"]);

/** Which voice the smoke test speaks with — the one a publish would
 *  actually use, so doctor proves the real path, not just "some engine
 *  makes sound": --voice wins, then the account's settings (engine +
 *  voice — a clone engine resolves to its cloned voice on this machine,
 *  a named-Studio engine to its speaker), then a voice found on disk
 *  (preferring one the engine marks `recommended`), then any cloned
 *  voice — each only when its engine is actually installed. Null when
 *  nothing usable exists (the smoke test is then skipped, with a
 *  message, not failed). */
function pickSmokeVoice({
  bin,
  flagVoice,
  settingsVoiceId,
  settingsEngine,
  onDiskVoices,
  installedEngines,
  recommendedVoices = [],
}) {
  const usable = (ref) => {
    if (!ref) return null;
    const engine = ref.includes(":") ? ref.split(":")[0] : null;
    if (engine && !installedEngines.includes(engine)) return null;
    return ref;
  };
  const listClones = () => {
    const cloned = runTtsTry(bin, ["list", "--json"], { timeoutMs: 30_000 });
    if (!cloned.ok) return [];
    try {
      return JSON.parse(cloned.stdout);
    } catch {
      return [];
    }
  };
  if (flagVoice) return flagVoice; // explicit — trust it, errors are informative

  // A clone engine's voice is not in settings at all — it is whatever this
  // machine cloned — so that is the only case needing a lookup here. Every
  // other account voice (named-Studio speaker, Kokoro) goes through the same
  // localVoiceRef the publish path uses, one line below.
  if (
    isCloneEngine(settingsEngine) &&
    installedEngines.includes(settingsEngine)
  ) {
    // Publish narrates in the clone managed from the account recording
    // ("me"), or a hand-made clone. No clone yet ⇒ fall through: publish
    // would create it, and the fallbacks below still prove audio works.
    const clones = listClones().filter((v) => v.engine === settingsEngine);
    const chosen = clones.find((v) => v.name === "me") ?? clones[0];
    if (chosen) return `${settingsEngine}:${chosen.name}`;
  }

  const fromSettings = usable(localVoiceRef(settingsVoiceId, settingsEngine));
  if (fromSettings) return fromSettings;
  if (onDiskVoices.length > 0) {
    // Quality is graded per voice; when the pick is automatic, prefer one
    // the engine recommends over whatever sorts first alphabetically.
    const recommended = onDiskVoices.find((v) => recommendedVoices.includes(v));
    return recommended ?? onDiskVoices[0];
  }
  for (const v of listClones()) {
    const ref = usable(`${v.engine}:${v.name}`);
    if (ref) return ref;
  }
  return null;
}

/** One word through the installed engine, end to end, at doctor time — so an
 *  engine that cannot synthesize (or synthesizes silence) is caught here,
 *  not one minute into a publish. Writes a WAV (loudness is measurable
 *  without an MP3 decoder) to a temp dir that is always removed. */
function smokeSynth(bin, voice, flags) {
  say(`smoke synthesis: ${JSON.stringify(SMOKE_TEXT)} with ${voice}…`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "present-doctor-"));
  const wav = path.join(tmp, "smoke.wav");
  try {
    const args = ["--text", "-", "--out", wav, "--speed", "1.0"];
    args.push("--voice", voice);
    if (flags.device) args.push("--device", String(flags.device));
    const started = Date.now();
    const res = runTtsTry(bin, args, {
      input: SMOKE_TEXT,
      timeoutMs: SMOKE_TIMEOUT_MS,
    });
    if (!res.ok) {
      say(`smoke synthesis: FAILED — ${res.detail}`);
      const lines = res.stderr.split("\n").filter((l) => l.trim() !== "");
      for (const line of lines.slice(-3)) say(`    ${line}`);
      suggestCpuRetry(flags);
      return;
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    let durationMs = null;
    try {
      durationMs = JSON.parse(res.stdout).durationMs ?? null;
    } catch {
      /* stdout not JSON — loudness below still decides */
    }
    const rms = fs.existsSync(wav) ? wavRms(fs.readFileSync(wav)) : 0;
    if (rms < SMOKE_SILENCE_RMS) {
      say(
        `smoke synthesis: SILENT — ${voice} produced ` +
          `${durationMs ?? "?"} ms of audio with no audible signal. ` +
          `Publishing now would ship silent narration.`,
      );
      suggestCpuRetry(flags);
      const engine = voice.includes(":") ? voice.split(":")[0] : null;
      if (engine) {
        say(
          `  → or reinstall the engine: bisque-voice uninstall ${engine} && ` +
            `bisque-voice install ${engine}`,
        );
      }
      return;
    }
    say(
      `smoke synthesis: ok — ${durationMs ?? "?"} ms of audible audio ` +
        `in ${seconds}s`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function suggestCpuRetry(flags) {
  if (flags.device === "cpu") return;
  say(
    "  → " +
      (process.platform === "darwin"
        ? "on macOS this is usually the GPU path; retry on CPU:"
        : "retry on CPU:") +
      "\n      node present.mjs doctor --device cpu\n" +
      "    and if that fixes it, pass --device cpu to publish too.",
  );
}

// ─── commands ────────────────────────────────────────────────────────────

async function cmdDoctor(flags) {
  const bin = findTts();
  let installedEngines = [];
  const onDiskVoices = [];
  let recommendedVoices = [];
  if (bin) {
    say(`bisque-voice: ${bin}`);
    // `engines --json` / `aligners --json` flatten the spec into the status,
    // so ids and sizes are top-level fields.
    const engines = ttsJson(bin, ["engines", "--json"]);
    const aligners = ttsJson(bin, ["aligners", "--json"]);
    const ids = (list) =>
      list
        .filter((s) => s.installed)
        .map((s) => s.id)
        .join(", ") || "none";
    installedEngines = engines.filter((s) => s.installed).map((s) => s.id);
    // Engines publish per-voice quality metadata (`voices`, recommended
    // first with grades) in `engines --json`; older builds simply don't.
    recommendedVoices = engines
      .filter((s) => s.installed)
      .flatMap((s) =>
        (s.voices ?? [])
          .filter((v) => v.recommended)
          .map((v) => `${s.id}:${v.id}`),
      );
    say(`  engines installed : ${ids(engines)}`);
    say(
      `  aligners installed: ${ids(aligners)}` +
        (ids(aligners) === "none"
          ? "  (word timings come from the engine itself — approximate)"
          : ""),
    );
    for (const engine of engines.filter((s) => s.installed)) {
      // Kokoro-style packs keep one file per voice; other engines carry their
      // speakers inside the model, and name them in the error for a bad
      // --voice. Only report what is actually on disk — minus unlisted
      // voices, which appear in no listing — recommended first, with the
      // engine's quality grades attached where it publishes them.
      const voicesDir = path.join(engine.path, "voices");
      if (!fs.existsSync(voicesDir)) continue;
      const meta = new Map((engine.voices ?? []).map((v) => [v.id, v]));
      const ids = fs
        .readdirSync(voicesDir)
        .filter((f) => f.endsWith(".bin"))
        .map((f) => path.basename(f, ".bin"))
        .filter((id) => !UNLISTED_VOICES.has(id))
        .sort(
          (a, b) =>
            (meta.get(b)?.recommended ? 1 : 0) -
            (meta.get(a)?.recommended ? 1 : 0),
        );
      if (ids.length > 0) {
        const shown = ids.map((id) => {
          const m = meta.get(id);
          if (!m) return `${engine.id}:${id}`;
          return `${engine.id}:${id} (${m.grade}${m.recommended ? "" : " — not recommended"})`;
        });
        say(`  ${engine.id} voices: ${shown.join(", ")}`);
        onDiskVoices.push(...ids.map((id) => `${engine.id}:${id}`));
      }
    }
    if (ids(engines) === "none") {
      say("  → no engine installed; synthesis fails until you install one.");
      say("    `bisque-voice engines` lists them; nothing picks for you.");
    }
  } else {
    say(
      "bisque-voice: NOT INSTALLED (" +
        (process.platform === "win32"
          ? "%USERPROFILE%\\.bisque\\bin\\bisque-voice.exe"
          : "~/.bisque/bin/bisque-voice") +
        ")",
    );
    say("  install: node present.mjs install-voice");
  }
  sayStudioSize();
  const auth = resolveAuth({
    profile: typeof flags.profile === "string" ? flags.profile : undefined,
  });
  say(
    auth?.apiKey || auth?.node
      ? `credentials: ${auth.userId} (${auth.from})`
      : auth?.error
        ? `credentials: ${auth.unreadable ? "UNREADABLE" : "AMBIGUOUS"} — ${auth.error}`
        : insideClaudeCodeAction()
          ? // `login` cannot work here and `publish` is another job's, so
            // sending the agent to sign in would only stall the run.
            "credentials: not needed here — a later job publishes this " +
            "folder. Stop before `publish`, and do not run `login`."
          : "credentials: NONE — run `node present.mjs login`",
  );
  // The config file holds an API key in plain text. `login` writes it 0600,
  // but a file the `bisque` CLI created earlier can be 0644 and stays that way
  // until something notices — so notice here, where the user is already
  // reading a list of things to fix, and say exactly how to fix it.
  reportConfigPermissions();
  say(`api base   : ${BASE}`);

  // Account preflight: the same /api/me the publish path consults, so a
  // missing username is discovered here, not one minute into a publish.
  let settings = {};
  if (auth?.apiKey || auth?.node) {
    const me = await fetchMeSafe(auth, flags);
    if (me) {
      const acct = me.account ?? {};
      // Through a node the read is /v1/narration/voice, which carries no
      // tier or credits: the account line names the account alone.
      say(
        `account    : ${acct.email ?? acct.userId ?? auth.userId}` +
          (me.tier
            ? ` — tier ${me.tier}, credits ${me.credits?.balance ?? 0}`
            : auth.node
              ? " (through the Bisque node)"
              : ""),
      );
      const handles = Array.isArray(acct.handles) ? acct.handles : [];
      if (acct.username) {
        say(
          `username   : ${acct.username}` +
            (handles.length > 0 ? ` (+ handles: ${handles.join(", ")})` : ""),
        );
      } else {
        say(
          "username   : NONE — the first publish needs one. Claim it now:\n" +
            "             node present.mjs claim-username <handle>",
        );
      }
      // Resolved for the handle a publish would target, so doctor reports
      // the voice that will actually speak rather than the account's.
      settings = accountSettings(me, publishHandle(flags, me));
      const parts = [
        settings.voiceId ? `voice ${settings.voiceId}` : null,
        settings.engine ? `engine ${settings.engine}` : null,
        settings.model ? `model ${settings.model}` : null,
      ].filter(Boolean);
      if (parts.length > 0) {
        say(
          `settings   : ${parts.join(", ")}` +
            (settings.fromChannel
              ? ` (voice set on @${settings.fromChannel})`
              : ""),
        );
      }
    }
  }

  // Smoke synthesis — only when there is an engine to exercise, and
  // skippable with --no-smoke.
  if (!bin || installedEngines.length === 0) return;
  if (flags["no-smoke"]) {
    say("smoke synthesis: skipped (--no-smoke)");
    return;
  }
  const voice = pickSmokeVoice({
    bin,
    flagVoice: typeof flags.voice === "string" ? flags.voice : undefined,
    settingsVoiceId: settings.voiceId,
    settingsEngine: settings.engine,
    onDiskVoices,
    installedEngines,
    recommendedVoices,
  });
  if (!voice) {
    say(
      "smoke synthesis: skipped — no voice to test with " +
        "(pass --voice <engine:voice> to exercise the engine).",
    );
    return;
  }
  smokeSynth(bin, voice, flags);
}

/**
 * Free bytes on the volume that holds HOME — where bisque-voice puts its
 * engines, so it is the number an engine-size recommendation needs. Node 18.15+
 * has fs.statfsSync everywhere; older Nodes fall back to `df -kP` (POSIX, so
 * no line wrapping) or PowerShell/wmic on Windows. Returns null when nothing
 * works.
 */
function freeDiskBytesForHome() {
  const home = os.homedir();
  try {
    if (typeof fs.statfsSync === "function") {
      const s = fs.statfsSync(home);
      const free = Number(s.bavail) * Number(s.bsize);
      if (Number.isFinite(free) && free >= 0) return free;
    }
  } catch {
    /* fall through to the command-line fallbacks */
  }
  try {
    if (process.platform === "win32") {
      const driveLetter = path.parse(home).root.replace(/[\\/:]+$/, "");
      const ps = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `(Get-PSDrive -Name ${driveLetter.replace(/:$/, "")}).Free`,
        ],
        { encoding: "utf8", timeout: 15_000 },
      );
      const fromPs = Number((ps.stdout ?? "").trim());
      if (ps.status === 0 && Number.isFinite(fromPs) && fromPs >= 0) {
        return fromPs;
      }
      const wmic = spawnSync(
        "wmic",
        [
          "logicaldisk",
          "where",
          `DeviceID='${driveLetter}'`,
          "get",
          "FreeSpace",
          "/value",
        ],
        { encoding: "utf8", timeout: 15_000 },
      );
      const match = /FreeSpace=(\d+)/.exec(wmic.stdout ?? "");
      if (wmic.status === 0 && match) return Number(match[1]);
    } else {
      const df = spawnSync("df", ["-kP", home], {
        encoding: "utf8",
        timeout: 15_000,
      });
      if (df.status === 0) {
        const lines = (df.stdout ?? "").trim().split("\n");
        const cols = lines[lines.length - 1]?.trim().split(/\s+/) ?? [];
        // POSIX format: Filesystem 1024-blocks Used Available Capacity Mounted
        const availableKb = Number(cols[3]);
        if (Number.isFinite(availableKb) && availableKb >= 0) {
          return availableKb * 1024;
        }
      }
    }
  } catch {
    /* unmeasurable */
  }
  return null;
}

/**
 * Which size of the Studio voices suits a computer: Large only with more than
 * 20 GiB free and at least 16 GiB of memory, else Medium. Null when either is
 * unknown. The figures are read and used here, and never sent.
 */
export function studioSizeFor(memoryBytes, freeDiskBytes) {
  if (!memoryBytes || freeDiskBytes === null) return null;
  const GiB = 1024 ** 3;
  return freeDiskBytes > 20 * GiB && memoryBytes >= 16 * GiB
    ? "large"
    : "medium";
}

function sayStudioSize() {
  const size = studioSizeFor(os.totalmem(), freeDiskBytesForHome());
  if (!size) return;
  const suffix = size === "large" ? "17b" : "06b";
  say(
    `studio voice: ${size} suits this computer's memory and free disk ` +
      `(qwen3-voices-${suffix}, or qwen3-clone-${suffix} for your own voice)`,
  );
}

/**
 * Where a sign-in is saved: the `--profile` asked for; else the profile that
 * already holds this account, so signing in again after a key was revoked
 * replaces the dead key where every tool already looks for it rather than
 * adding a second profile for the same account beside it; else `present`.
 * Never another account's profile.
 */
export function loginProfileName(profiles, userId, asked) {
  if (asked) return asked;
  const same = Object.keys(profiles ?? {})
    .sort()
    .filter((name) => profiles[name]?.userId === userId);
  if (same.includes("present")) return "present";
  return same[0] ?? "present";
}

/**
 * Put an approved sign-in into the config and return the profile it went to,
 * or an error when that would lose a key.
 *
 * `login` asks for a key that can only publish. It goes in `publishKey`, and
 * also in `apiKey`, where every other tool looks, unless a full key is there:
 * that one opens connected tools too, and a narrower key never replaces it.
 * An `apiKey` different from `publishKey` is a full one. A server from before
 * publish-only keys answers without that scope, and its key is a full one.
 * A full key in `revokedKeys` no longer opens anything, so it is replaced.
 */
export function saveSignIn(config, poll, asked, revokedKeys = []) {
  config.profiles = config.profiles ?? {};
  const name = loginProfileName(config.profiles, poll.userId, asked);
  let previous = config.profiles[name] ?? {};
  const holdsFullKey =
    previous.apiKey !== undefined &&
    previous.apiKey !== previous.publishKey &&
    !revokedKeys.includes(previous.apiKey);
  const publishOnly = poll.scopes?.includes("publish") === true;
  if (previous.userId !== undefined && previous.userId !== poll.userId) {
    if (publishOnly && holdsFullKey) {
      return {
        error:
          `Profile ${JSON.stringify(name)} holds another account's full key, ` +
          `so it was left alone and this sign-in was not saved. Run login ` +
          `again with a different --profile name.`,
      };
    }
    previous = {};
  }
  const { publishKey: _replaced, ...kept } = previous;
  // An account with no key in the file has it in the macOS keychain, where
  // the `bisque` command finds it as long as nothing here stands in for it.
  const inKeychain =
    previous.userId !== undefined && previous.apiKey === undefined;
  config.profiles[name] = {
    ...kept,
    userId: poll.userId,
    ...(publishOnly
      ? {
          publishKey: poll.apiKey,
          ...(holdsFullKey || inKeychain ? {} : { apiKey: poll.apiKey }),
        }
      : { apiKey: poll.apiKey }),
    ...(poll.email ? { email: poll.email } : {}),
  };
  return { name, publishOnly };
}

/** Whether Bisque answers that a saved key was revoked or replaced. Any other
 *  answer, or none, leaves the key alone. */
async function isRevoked(key, userId) {
  try {
    await api("/api/me", { method: "GET", auth: { apiKey: key, userId } });
    return false;
  } catch (error) {
    return error instanceof ApiError && error.status === 401;
  }
}

async function cmdLogin(flags = {}) {
  // Sign-in writes to a named profile so a second account can be added without
  // displacing the first. Everything that READS credentials already honours
  // `--profile`; without it here, a multi-account machine could resolve a
  // profile it had no way to create.
  const asked =
    typeof flags.profile === "string" && flags.profile ? flags.profile : null;
  // Before the person approves anything: a config that can't be read could
  // not take the key.
  readConfig();
  const start = await api("/api/create-cli-session", {
    body: { scopes: ["publish"] },
  });
  // The computer's name labels the key. It goes after the #, which a browser
  // keeps to itself: the page shows it in a box, and Bisque gets what is left
  // there when the person authorizes.
  const link =
    `${start.browserUrl}#name=${encodeURIComponent(os.hostname())}` +
    `&from=%2Fpresent`;
  say("Open this URL and approve the sign-in:");
  say(`  ${link}`);
  say(
    "The page shows this computer's name, which you can change before it is " +
      "sent to Bisque.",
  );
  say(`Pairing code: ${start.pairingCode}`);
  const deadline = Date.now() + 5 * 60 * 1000;
  for (;;) {
    if (Date.now() > deadline)
      fail("Sign-in timed out (the session lasts 5 minutes).");
    await new Promise((r) => setTimeout(r, 2000));
    let poll;
    try {
      poll = await api(
        `/api/poll-cli-session?t=${encodeURIComponent(start.token)}`,
        { method: "GET" },
      );
    } catch (err) {
      // A transient 5xx or network blip on one poll must not kill the
      // sign-in — the session is still pending server-side and the next
      // poll answers. The 5-minute deadline above still bounds the loop.
      if (err instanceof ApiError && err.status < 500) throw err;
      continue;
    }
    if (poll.status === "pending") continue;
    if (poll.status !== "approved") fail(`Sign-in ${poll.status}.`);
    const config = readConfig() ?? {};
    const old =
      config.profiles?.[loginProfileName(config.profiles, poll.userId, asked)];
    const revoked =
      old?.apiKey && (await isRevoked(old.apiKey, old.userId))
        ? [old.apiKey]
        : [];
    const saved = saveSignIn(config, poll, asked, revoked);
    if (saved.error) fail(saved.error);
    writeConfig(config);
    say(
      `Signed in as ${poll.email ?? poll.userId}; saved to ${CONFIG_PATH} (profile "${saved.name}").` +
        (saved.publishOnly
          ? " This key can publish and change presentations and Documents, and nothing else."
          : ""),
    );
    return;
  }
}

function cmdPlan(flags) {
  const htmlPath = path.resolve(flags.html ?? "index.html");
  const html = fs.readFileSync(htmlPath, "utf8");
  const plan = narrationPlan(html);
  const problems = lintPresentation(html);
  process.stdout.write(
    JSON.stringify({ narrated: plan.length, problems, slides: plan }, null, 2) +
      "\n",
  );
  if (problems.length > 0) {
    fail(
      `${problems.length} problem(s) to fix before publishing:\n  ` +
        problems.join("\n  "),
    );
  }
}

/**
 * Per-word pronunciation facts for every narrated slide, straight from the
 * voice's own letters-to-sounds stage. Synthesizes nothing.
 *
 * Emits, per slide, bisque-voice's `pronunciation-report --json` envelope:
 * `inspectable`, and for each word its `phonemes`, `respelled`, `inLexicon`
 * and `readings`. Facts only — the caller judges the respellings against how
 * the words should sound. Markers already in the narration stay in the text
 * handed over, so a marked word reports the pinned pronunciation; that is
 * what makes this the verify step of the loop in SKILL.md as well as the
 * report step.
 */
function cmdPronunciationReport(flags) {
  const bin = requireTts();
  const voice = typeof flags.voice === "string" ? flags.voice : null;
  if (!voice) {
    fail(
      "--voice is required: the voice id chooses the lexicon the report " +
        "reads, e.g. --voice kokoro:af_heart.",
    );
  }
  const htmlPath = path.resolve(flags.html ?? "index.html");
  const plan = narrationPlan(fs.readFileSync(htmlPath, "utf8"));
  const slides = plan.map((slide) => {
    const args = [
      "pronunciation-report",
      "--voice",
      voice,
      "--text",
      "-",
      "--json",
    ];
    if (typeof flags.engine === "string" && flags.engine) {
      args.push("--engine", flags.engine);
    }
    const res = runTtsTry(bin, args, { input: slide.text });
    if (!res.ok) {
      if (/unrecognized subcommand|unexpected argument/i.test(res.stderr)) {
        fail(
          "this bisque-voice has no pronunciation-report subcommand — " +
            "update it first:\n  node present.mjs install-voice",
        );
      }
      fail(
        `bisque-voice pronunciation-report failed on ${slide.slideKey} ` +
          `(${res.detail})\n${res.stderr}`,
      );
    }
    return {
      slideIndex: slide.slideIndex,
      slideKey: slide.slideKey,
      ...JSON.parse(res.stdout),
    };
  });
  process.stdout.write(JSON.stringify({ slides }, null, 2) + "\n");
}

/**
 * Narrate every slide on this machine and publish nothing. Needs no account
 * and no credentials, so it runs where `publish` cannot, such as Claude's
 * session inside anthropics/claude-code-action.
 *
 * Writes `audio/<slideKey>.mp3` and its sidecar exactly as `publish` does, so
 * a later `publish` of the same folder in the same voice and speed uploads
 * this audio instead of narrating again, on whatever machine it runs. Prints,
 * per slide, what the voice produced — its length, every word's timing, and
 * the warnings the engine raised while speaking — for the author to judge
 * before anything is published.
 */
async function cmdNarrate(flags) {
  if (
    (process.env.BISQUE_NODE || process.env.BISQUE_DELIVERY) &&
    flags["prepublication-review"] !== true
  ) {
    fail(
      "Workers publish slides first and stream narration as it is generated. " +
        "Run `publish` instead of `narrate`, including for translations and " +
        "ordinary audio checks. Nothing was synthesized or published. " +
        "Only when the user explicitly requested audio review before publication, " +
        "run `narrate --prepublication-review`.",
    );
  }
  const htmlPath = path.resolve(flags.html ?? "index.html");
  let auth = null;
  let me = null;
  // --profile names the account to narrate for. Beside a Bisque node the
  // environment names it (BISQUE_NODE + BISQUE_USER_ID), the way a job is
  // started, so its saved voice is read without a flag.
  // With a stock --voice <engine:voice> already chosen, the node is not
  // asked, so narrate runs as it did before the node could answer. A cloned
  // voice still needs the account for its reference recording.
  const node = resolveAuth({ cwd: path.dirname(htmlPath) })?.node;
  const chosen =
    typeof flags.voice === "string" &&
    flags.voice.includes(":") &&
    !isCloneEngine(engineFor(flags));
  if (typeof flags.profile === "string" || (node && !chosen)) {
    auth = requireAuth(flags, path.dirname(htmlPath));
    me = await fetchMeSafe(auth, flags);
    if (!me)
      fail(
        "Cannot read the account's narration settings; nothing was synthesized.",
      );
    applyAccountSettings(flags, me);
    const problem = applyFallbackVoice(flags, me);
    if (problem) fail(problem);
  }
  const clone = isCloneEngine(engineFor(flags));
  if (
    !clone &&
    (typeof flags.voice !== "string" || !flags.voice.includes(":"))
  ) {
    fail(
      "--voice <engine:voice> is required: narrate in the voice publish will " +
        "use, e.g. --voice kokoro:af_heart, or publish narrates again.",
    );
  }
  if (clone && !auth) {
    fail(
      "A cloned voice needs --profile <account> so narrate can check the account's reference recording.",
    );
  }
  if (flags.speed === true) {
    fail("--speed needs a value between 0.7 and 1.2 (e.g. --speed 1.1)");
  }
  const speed = Number(flags.speed ?? 1.0);
  if (!Number.isFinite(speed) || speed < 0.7 || speed > 1.2) {
    fail("--speed must be a number between 0.7 and 1.2");
  }
  const html = fs.readFileSync(htmlPath, "utf8");
  const problems = lintPresentation(html);
  if (problems.length > 0) {
    fail(
      `${problems.length} problem(s) in the presentation — nothing was synthesized:\n  ` +
        problems.join("\n  "),
    );
  }
  const audioDir = insideDir(
    path.dirname(htmlPath),
    flags["audio-dir"] ?? "audio",
    "--audio-dir",
  );
  const plan = narrationPlan(html);
  const bin = requireTts();
  ensureEngineInstalled(bin, flags);
  ensureAlignerInstalled(bin, flags);
  if (clone) await ensureCloneVoiceReady(bin, flags, auth, me);
  fs.mkdirSync(audioDir, { recursive: true });
  const slides = plan.map((slide) => {
    const { mp3, sidecar } = audioFiles(audioDir, slide.slideKey);
    let made = readCached(sidecar, mp3, slide.text, flags, speed)?.result;
    if (made) {
      say(`${slide.slideKey}: reusing local audio`);
    } else {
      say(`${slide.slideKey}: synthesizing ${slide.wordCount} words…`);
      made = synthesizeSlide(bin, slide, mp3, sidecar, flags, speed);
    }
    return {
      slideIndex: slide.slideIndex,
      slideKey: slide.slideKey,
      // mp3 is a real path, so it is made relative to the real cwd.
      audio: path.relative(fs.realpathSync(process.cwd()), mp3),
      durationMs: made.durationMs,
      exact: made.exact,
      pronunciationWarnings: made.pronunciationWarnings ?? [],
      words: made.words,
    };
  });
  process.stdout.write(
    JSON.stringify(
      {
        voice: flags.voice,
        speed,
        durationMs: slides.reduce((sum, s) => sum + s.durationMs, 0),
        slides,
      },
      null,
      2,
    ) + "\n",
  );
}

/** Where a slide's narration and its sidecar live in `audioDir`. Each is
 *  checked, since the engine and the sidecar write would follow a link the
 *  folder already holds. */
function audioFiles(audioDir, slideKey) {
  return {
    mp3: insideDir(audioDir, `${slideKey}.mp3`, "--audio-dir"),
    sidecar: insideDir(audioDir, `${slideKey}.json`, "--audio-dir"),
  };
}

/** Repair local sidecars only. Voice, speed and encoded audio are retained;
 * publishing remains a separate, explicit command. */
function cmdAlign(flags) {
  if (typeof flags.align !== "string" || flags.align === "none") {
    fail(
      "align needs --align <installed-aligner>; approximate timings cannot repair sync.",
    );
  }
  const htmlPath = path.resolve(flags.html ?? "index.html");
  const audioDir = insideDir(
    path.dirname(htmlPath),
    flags["audio-dir"] ?? "audio",
    "--audio-dir",
  );
  const plan = narrationPlan(fs.readFileSync(htmlPath, "utf8"));
  const bin = requireTts();
  // Check the complete input before loading any model or changing a sidecar.
  const inputs = plan.map((slide) => {
    const { mp3, sidecar } = audioFiles(audioDir, slide.slideKey);
    const cached = JSON.parse(readInside(sidecar, "utf8"));
    if (
      !cached.voice ||
      !Number.isFinite(cached.speed) ||
      !readCached(
        sidecar,
        mp3,
        slide.text,
        { voice: cached.voice },
        cached.speed,
      )
    ) {
      fail(
        `${slide.slideKey}: audio needs its original text, voice, speed and matching digest. Nothing was aligned.`,
      );
    }
    return { slide, mp3, sidecar, cached };
  });
  const repaired = inputs.map(({ slide, mp3, sidecar, cached }) => {
    say(`${slide.slideKey}: measuring existing audio with ${flags.align}…`);
    const args = [
      "align",
      "--audio",
      mp3,
      "--text",
      "-",
      "--aligner",
      flags.align,
    ];
    if (flags.device) args.push("--device", String(flags.device));
    const result = JSON.parse(runTts(bin, args, { input: slide.text }));
    const expected = stripPronunciation(slide.text)
      .split(/\s+/)
      .filter(Boolean);
    let previousEnd = 0;
    const valid =
      Array.isArray(result.words) &&
      result.words.length === expected.length &&
      result.words.every((w, i) => {
        const ok =
          w.word === expected[i] &&
          Number.isFinite(w.start) &&
          Number.isFinite(w.end) &&
          w.start >= previousEnd &&
          w.end >= w.start &&
          w.end * 1000 <= result.durationMs + 1;
        previousEnd = w.end;
        return ok;
      });
    if (
      !valid ||
      result.exact !== true ||
      result.aligner !== flags.align ||
      !Number.isSafeInteger(result.durationMs) ||
      result.durationMs <= 0 ||
      result.hash !== cached.result.hash ||
      result.hash !== sha256File(mp3) ||
      result.size !== fs.statSync(mp3).size ||
      result.contentType !== "audio/mpeg"
    ) {
      fail(
        `${slide.slideKey}: invalid alignment or changed audio. No sidecars were updated.`,
      );
    }
    return { slide, mp3, sidecar, cached, result };
  });
  // Recheck all recordings after the slow model passes, before any writes.
  for (const { mp3, result } of repaired) {
    if (sha256File(mp3) !== result.hash)
      fail("Audio changed during alignment; no sidecars were updated.");
  }
  for (const { sidecar, cached, result } of repaired) {
    writeInside(
      sidecar,
      JSON.stringify(
        { ...cached, result: { ...cached.result, ...result } },
        null,
        2,
      ) + "\n",
    );
  }
  say(
    "Timing sidecars saved locally. A normal publish may carry forward old server timings. " +
      "When publishing the repair is authorized, use publish --all --require-audio " +
      "with the original --voice, --speed and presentation id.",
  );
  process.stdout.write(
    JSON.stringify(
      {
        aligned: repaired.length,
        published: false,
        slides: repaired.map(({ slide, result }) => ({
          slideKey: slide.slideKey,
          ...result,
        })),
      },
      null,
      2,
    ) + "\n",
  );
}

/** The manifest's own audio path for a slide — mirrors `audio/<slideKey>.mp3`. */
function audioPathFor(slideKey) {
  return `audio/${slideKey}.mp3`;
}

/**
 * Every file under `<workDir>/assets/`, declared for upload.
 *
 * The format requires fonts and images to be self-hosted and referenced
 * relative to the bundle, so a presentation that renders locally is broken
 * once published unless these travel with it. Walked from disk rather than
 * parsed out of the HTML: a stylesheet's `url(...)`, a `data-lottie-spec`, an
 * `<img srcset>` and a cue's `src` all reference assets, and missing one would
 * publish a page with a hole in it.
 *
 * `contentType` is deliberately a placeholder — the server re-derives it from
 * the extension using the same map it applies to bundle uploads, so there is
 * no second lookup table here to fall out of date.
 */
function collectAssets(workDir) {
  const root = path.join(workDir, "assets");
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return [];
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue; // .DS_Store and friends
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue; // never follow a symlink out of the tree
      out.push({
        path: path.relative(workDir, abs).split(path.sep).join("/"),
        contentType: "application/octet-stream",
        size: fs.statSync(abs).size,
        hash: sha256File(abs),
      });
    }
  };
  walk(root);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function sha256File(file) {
  return (
    "sha256:" + createHash("sha256").update(fs.readFileSync(file)).digest("hex")
  );
}

/**
 * `voiceId` is recorded in the manifest; it is not used to generate anything.
 * The endpoint only accepts a Kokoro-shaped id or a cloud-voice id, so a voice
 * from another engine is omitted rather than rejected. `cloud:<id>` is how a
 * server-narrated presentation names its voice, so republishing one keeps it.
 */
export function serverVoiceId(voice) {
  if (!voice) return undefined;
  const kokoro = /^(?:kokoro|local):(.+)$/i.exec(voice);
  const cloud = /^cloud:(.+)$/i.exec(voice);
  const bare = kokoro ? kokoro[1] : cloud ? cloud[1] : voice;
  if (!cloud && /^[a-z]{2}_[a-z0-9]+$/i.test(bare)) return `kokoro:${bare}`;
  if (!kokoro && /^[A-Za-z0-9]{10,40}$/.test(bare)) return `cloud:${bare}`;
  return undefined;
}

/** The account a publish lands in, as far as it is known without asking. */
function accountLine(auth, me, flags, org) {
  if (org) return `organization ${org}, on bisque.team`;
  if (auth?.githubOidc) {
    return `repository ${process.env.GITHUB_REPOSITORY ?? "of this job"}, by its GitHub identity`;
  }
  if (!auth || auth.error) return auth?.error ?? "none; run login first";
  const handle = publishHandle(flags, me);
  const who = me?.account?.email ?? me?.account?.userId ?? auth.userId;
  return `${handle ? `@${handle}, ` : ""}${who} (${auth.from})`;
}

/** Who can open a presentation at each visibility. */
const VISIBILITY_MEANS = {
  private: "only you",
  unlisted: "anyone with the link",
  public: "anyone, and it is listed on the channel",
  org: "members of the organization",
};

/**
 * Print what a publish is about to do, before it uploads anything: the
 * account, who will be able to open it, and every file by name. `publish`
 * sends nothing from the folder that isn't in this list.
 */
function sayWhatPublishes(preview) {
  say(`account    : ${preview.account}`);
  say(`visibility : ${preview.visibilityLine}`);
  say(`files      : ${preview.files.length}`);
  for (const file of preview.files) say(`  ${file}`);
  say(`narration  : ${preview.narration}`);
}

async function cmdPublish(flags) {
  const htmlPath = path.resolve(flags.html ?? "index.html");
  const indexHtml = fs.readFileSync(htmlPath, "utf8");
  const workDir = path.dirname(htmlPath);
  // Everything a publish reads from the folder, and who will be able to open
  // it. An append to a live presentation keeps the visibility it was opened
  // with unless one is named.
  const publishPreview = (account, org) => {
    const named = ["context", "design", "description"]
      .filter((flag) => typeof flags[flag] === "string" && flags[flag])
      .map((flag) => {
        const file = insideDir(workDir, flags[flag], `--${flag}`);
        readNamedFile(file, `--${flag}`);
        return path.relative(fs.realpathSync(workDir), fs.realpathSync(file));
      });
    const visibility = flags.visibility ?? (org ? "org" : "unlisted");
    const means = VISIBILITY_MEANS[visibility];
    const slides = narrationPlan(indexHtml).length;
    return {
      account,
      visibility,
      visibilityLine:
        flags["keep-open"] && flags["presentation-id"] && !flags.visibility
          ? "unchanged if this presentation is open, else unlisted " +
            "(anyone with the link)"
          : `${visibility}${means ? ` (${means})` : ""}`,
      files: [
        path.basename(htmlPath),
        ...named,
        ...collectAssets(workDir).map((asset) => asset.path),
      ],
      narration: `one recording and its word timings for each of ${slides} narrated slide(s)`,
    };
  };
  // --dry-run stops here, before any call, so a CI job can check a folder it
  // was handed with no account and nothing sent.
  if (flags["dry-run"]) {
    const auth = resolveAuth({
      profile: typeof flags.profile === "string" ? flags.profile : undefined,
      cwd: workDir,
    });
    const org =
      flags.org !== undefined ? flags.org || null : pinnedOrg(workDir);
    const preview = publishPreview(accountLine(auth, null, flags, org), org);
    sayWhatPublishes(preview);
    say("dry run: nothing was sent.");
    process.stdout.write(
      JSON.stringify(
        {
          dryRun: true,
          account: preview.account,
          visibility: preview.visibility,
          files: preview.files,
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }
  // Resolved from the presentation's own directory, so a repo that pins an
  // account in `.bisque.json` publishes to that account.
  const auth = requireAuth(flags, workDir);
  // Company publish target: --org wins, else the .bisque.json pin.
  const org = flags.org !== undefined ? flags.org || null : pinnedOrg(workDir);
  // The task this publishes for, sent with every call below (deliveryHeader).
  const delivery = publishDelivery(flags, auth, org);
  auth.delivery = delivery;
  const audioDir = insideDir(
    workDir,
    flags["audio-dir"] ?? "audio",
    "--audio-dir",
  );
  // The live presentation this directory last published or resumed, if it is
  // the one being appended to: its revision goes with the append, and its
  // narration speed is the default, so the slides already narrated keep
  // their audio.
  const liveState =
    flags["keep-open"] && typeof flags["presentation-id"] === "string"
      ? readLiveState(workDir, flags["presentation-id"])
      : null;
  if (liveState && flags.speed === undefined && liveState.speechSpeed) {
    flags.speed = String(liveState.speechSpeed);
    say(`speed: ${flags.speed} (what this live presentation was narrated at)`);
  }
  // A bare `--speed` (no value) parses as boolean true, and Number(true) === 1
  // would slip past the range check below and silently narrate at 1.0 — catch it.
  if (flags.speed === true) {
    fail("--speed needs a value between 0.7 and 1.2 (e.g. --speed 1.1)");
  }
  const speed = Number(flags.speed ?? 1.0);
  // The server clamps speechSpeed to 0.7–1.2. Synthesizing outside that range
  // would record a speed the server never stored, so every re-publish would
  // find every slide stale. Refuse instead of silently diverging.
  if (!Number.isFinite(speed) || speed < 0.7 || speed > 1.2) {
    fail("--speed must be a number between 0.7 and 1.2");
  }

  // ── 0. Account preflight. Two jobs, one /api/me call: (a) a fresh account
  // with no username would otherwise fail mid-flow with 412 USERNAME_REQUIRED
  // — catch it BEFORE any synthesis is spent; (b) account settings from
  // bisque.cloud fill in --voice/--engine when they were not passed. Both
  // degrade to today's behavior when /api/me is unavailable, and the 412
  // handler below remains as the fallback.
  // A repository publishing with its GitHub identity has no account, so
  // there is no saved voice to read and nothing to wait for.
  const me = auth.githubOidc ? null : await fetchMeSafe(auth, flags);
  if (
    !me &&
    typeof flags.voice === "string" &&
    /^clone-[a-z0-9-]{1,64}$/.test(flags.voice)
  ) {
    fail(
      "Could not read this saved voice from your account (see the note above). Retry when the account's settings can be read.",
    );
  }
  if (me) {
    applyAccountSettings(flags, me);
    if (me.account && !me.account.username && !flags.handle) {
      const handles = Array.isArray(me.account.handles)
        ? me.account.handles
        : [];
      fail(
        "This account has no username yet, and a presentation is published under one.\n" +
          (handles.length > 0
            ? `You do own handle(s): ${handles.join(", ")} — pass --handle <one of them>, ` +
              `or claim a default username:\n`
            : "Claim one (3–30 chars, lowercase letters/digits/hyphens):\n") +
          "  node present.mjs claim-username <handle>",
      );
    }
  }
  const noVoice = applyFallbackVoice(flags, me, {
    accountless: Boolean(auth.githubOidc),
  });
  if (noVoice) fail(noVoice);

  const problems = lintPresentation(indexHtml);
  // --best-effort is for a publish nobody can come back to fix, such as a CI
  // job's last step: the problems are published as warnings, in the result
  // and on stderr, instead of stopping the publish. The server is asked for
  // the same. What leaves nothing to publish still fails.
  const bestEffort = Boolean(flags["best-effort"]);
  const contentWarnings = bestEffort ? problems : [];
  if (problems.length > 0 && !bestEffort) {
    fail(
      `${problems.length} problem(s) in the presentation — nothing was synthesized:\n  ` +
        problems.join("\n  "),
    );
  }
  for (const w of contentWarnings) say(`warning (published anyway): ${w}`);
  const withWarnings = (extra = []) => {
    const all = [...contentWarnings, ...extra];
    return all.length > 0 ? { warnings: all } : {};
  };
  const plan = narrationPlan(indexHtml);
  // A presentation is narrated. The server refuses one with no narration on
  // any slide (NO_NARRATION); stop here first, whatever --best-effort says,
  // so nothing is created or uploaded for a presentation that cannot play.
  if (plan.length === 0) {
    fail(
      'No slide has narration — every <aside class="notes"> is empty or ' +
        "missing. A presentation is always narrated: write each slide's " +
        "narration in its notes. When narration cannot be made, say so " +
        "instead of publishing.",
    );
  }
  // The audio already on disk for a slide's current text, voice and speed:
  // what an earlier publish, or `narrate`, made here.
  const localAudio = (slideKey) => {
    const slide = plan.find((s) => s.slideKey === slideKey);
    if (!slide) return null;
    return readCached(
      path.join(audioDir, `${slideKey}.json`),
      path.join(audioDir, `${slideKey}.mp3`),
      slide.text,
      flags,
      speed,
    );
  };
  // --require-audio publishes only narration already on disk, for a CI job
  // that publishes a folder an earlier job narrated: a slide with no audio
  // for its exact text, voice and speed fails the run, named, before
  // anything is created, instead of being narrated here unheard.
  if (flags["require-audio"]) {
    const missing = plan
      .filter((s) => !localAudio(s.slideKey))
      .map((s) => s.slideKey);
    if (missing.length > 0) {
      fail(
        `--require-audio: ${missing.length} narrated slide(s) have no audio in ` +
          `${path.relative(workDir, audioDir) || "."}/ for their current text, ` +
          `voice ${flags.voice ?? "(default)"} and speed ${speed}: ` +
          `${missing.join(", ")}. Run \`narrate\` with the same --voice and ` +
          `--speed after the last edit, and keep audio/ in the folder.`,
      );
    }
    say(`--require-audio: all ${plan.length} narrated slide(s) have audio`);
  }
  // A cloned voice is named by what is cloned on this machine. Name it now,
  // before the create below declares the voice, so the server can tell
  // whether the audio it holds was spoken in it.
  if (plan.length > 0 && isCloneEngine(engineFor(flags))) {
    await ensureCloneVoiceReady(requireTts(), flags, auth, me);
  }
  const selectedRecording =
    flags[SAVED_CLONE_ID] === "clone-default"
      ? me?.settings?.voiceClone
      : me?.settings?.voiceClones?.[flags[SAVED_CLONE_ID]];
  const voiceId = selectedRecording?.elevenLabsVoiceId
    ? `cloud:${selectedRecording.elevenLabsVoiceId}`
    : serverVoiceId(flags.voice);
  // The voice the audio below is spoken in, engine-qualified, and named the
  // same way in the create body and on every slide: the server carries a
  // slide forward only when the voice it recorded equals the one a publish
  // names, so a bare `--voice af_heart` recorded as-is would never match
  // `kokoro:af_heart` and would be narrated again on every publish.
  const narrationVoice =
    typeof flags.voice === "string" && flags.voice
      ? (localVoiceRef(flags.voice, engineFor(flags)) ?? flags.voice)
      : undefined;
  if (flags.voice && !voiceId) {
    say(
      `note: voiceId ${JSON.stringify(flags.voice)} is not a shape the publish ` +
        `endpoint accepts, so the manifest will record the server default. The ` +
        `audio is still yours — nothing is narrated server-side.`,
    );
  }

  const assets = collectAssets(workDir);

  // An org publish has no personal handle, and its natural visibility is
  // "org" (members only) unless the caller says otherwise.
  if (org && flags.handle) {
    fail(
      "--handle and --org are mutually exclusive — a company publish has no personal handle.",
    );
  }
  if (org) say(`org: publishing into ${org} on bisque.team`);

  // Who made this. The agent names the model it is running as; the engine
  // that actually spoke is derived here rather than asked for, because the
  // script is the only party that knows which voice synthesis really used.
  const madeWith = buildMadeWith(flags["made-with"], voiceId);

  const meta = {
    indexHtml,
    ...(assets.length > 0 ? { assets } : {}),
    ...(flags.title ? { title: flags.title } : {}),
    ...(flags.slug ? { slug: flags.slug } : {}),
    ...(flags["presentation-id"]
      ? { presentationId: flags["presentation-id"] }
      : {}),
    ...(flags.handle ? { handle: flags.handle } : {}),
    ...(org ? { org, ...(flags.group ? { group: flags.group } : {}) } : {}),
    ...(delivery ? { delivery } : {}),
    visibility: flags.visibility ?? (org ? "org" : "unlisted"),
    ...(voiceId ? { voiceId } : {}),
    // The exact voice the audio below is synthesized in. `voiceId` can only
    // name a voice the server renders itself; this one lets it refuse to
    // carry forward audio another speaker recorded.
    ...(narrationVoice ? { narrationVoice } : {}),
    ...(flags.all ? { reuseAudio: false } : {}),
    // ALWAYS explicit: speechSpeed is part of the audio cache key, so the value
    // recorded at publish time has to be the exact value synthesis used.
    // Leaving it to a default on either side makes every slide stale on every
    // re-publish.
    speechSpeed: speed,
    ...(bestEffort ? { bestEffort: true } : {}),
    ...(madeWith.length > 0 ? { madeWith } : {}),
    ...(flags.context
      ? {
          contextMd: readNamedFile(
            insideDir(workDir, flags.context, "--context"),
            "--context",
          ),
        }
      : {}),
    ...(flags.design
      ? {
          designMd: readNamedFile(
            insideDir(workDir, flags.design, "--design"),
            "--design",
          ),
        }
      : {}),
    // The watch-page description, sources included. Omitted, the server
    // keeps whatever an earlier publish sent, so a republish that forgets
    // the flag does not wipe it.
    ...(flags.description !== undefined
      ? { description: readDescription(workDir, flags.description) }
      : {}),
  };

  sayWhatPublishes(publishPreview(accountLine(auth, me, flags, org), org));

  // ── 1. Create it: the slides go up first, and each slide's narration
  // follows as it is made.
  //
  // `create/open` puts index.html and the assets in place and returns a watch
  // URL that works immediately — the slides are viewable, silent, while the
  // rest of this runs. Each slide is then sent on its own, and `create/finish`
  // claims the version at the end.
  //
  // A server that predates this API answers 404, and the run falls through to
  // the publish path below, which is what shipped clients have always done.
  // The skill runs against whatever is deployed.
  //
  // With --keep-open the creation stays open instead: the slides so far go up, their
  // narration follows, and `create/finish` is left for `finish`. A re-run
  // with --presentation-id appends to the open session (PATCH); when no
  // session is open for that id, it starts one (POST). A
  // live run has no fallback — the publish path below cannot hold a session
  // open — so a server without this API is a plain failure.
  const keepOpen = Boolean(flags["keep-open"]);
  const noLiveApi = () =>
    fail(
      "--keep-open needs the live presentation API, and this server does not have " +
        "it. Publish without --keep-open to make an ordinary presentation.",
    );

  async function openLive() {
    const id = flags["presentation-id"];
    if (typeof id === "string") {
      // The server pinned where this presentation publishes when it was
      // opened, and fills in whatever an append leaves out. So an append
      // sends a visibility only when one was asked for: the default here is
      // "unlisted", and sending it would refuse an append to a private one.
      const { visibility: _pinned, ...appendMeta } = meta;
      try {
        return await api(`/v1/presentations/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: {
            ...(flags.visibility ? meta : appendMeta),
            ...(liveState ? { baseRevision: liveState.revision } : {}),
          },
          auth,
        });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.code === "LIVE_APPEND_ONLY") {
          fail(
            "a live presentation only grows: keep every slide already published, " +
              "in the same order, and add new sections after them.\n" +
              `(${error.message})`,
          );
        }
        if (
          error.code === "LIVE_REVISION_CONFLICT" ||
          error.code === "LIVE_APPEND_IN_PROGRESS"
        ) {
          fail(
            `${error.message}\nNothing was published. Get the slides as they ` +
              `stand with\n  node present.mjs resume --presentation ${id} ` +
              `--dir <an empty directory>\nthen add your new sections after ` +
              `them there and publish again from that directory.`,
          );
        }
        if (error.code === "NO_OPEN_CREATION" && liveState) {
          // This directory was working on a live session under this id, and
          // it has ended. Starting a new one here would replace the finished
          // presentation, so stop and say so.
          fail(
            `presentation ${id} is no longer live: it was finished, so it ` +
              `takes no more slides. Publish a new live presentation with ` +
              `--keep-open and no --presentation-id, or delete ` +
              `${LIVE_STATE_FILE} here to replace it on purpose.`,
          );
        }
        if (error.code !== "NO_OPEN_CREATION") {
          if (error.status === 404) noLiveApi();
          throw error;
        }
        // No session open for this id: fall through and start one on it.
      }
    }
    try {
      return await api("/v1/presentations", {
        body: meta,
        auth,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) noLiveApi();
      throw error;
    }
  }

  function recordLive(creation) {
    const id = creation.presentationId;
    const revision = creation.live?.revision ?? null;
    if (revision) {
      writeLiveState(workDir, {
        presentationId: id,
        revision,
        speechSpeed: speed,
        ...(voiceId ? { voiceId } : {}),
        webUrl: creation.webUrl,
      });
    }
    say(
      `live: presentation ${id} is open. If this run stops before it ` +
        `finishes, continue it with resume --presentation ${id}.`,
    );
  }

  async function createProgressively() {
    let creation;
    if (keepOpen) {
      creation = await openLive();
    } else {
      try {
        creation = await api("/v1/presentations", { body: meta, auth });
      } catch (error) {
        const missing =
          error instanceof ApiError &&
          (error.status === 404 || error.code === "NOT_FOUND");
        if (missing) return null;
        throw error;
      }
    }

    for (const target of creation.assetUploads ?? []) {
      const local = insideDir(workDir, target.path, "upload");
      if (!fs.existsSync(local)) {
        fail(`create asked for ${target.path} but ${local} does not exist.`);
      }
      const res = await fetch(target.url, {
        method: target.method,
        headers: target.headers,
        body: fs.readFileSync(local),
      });
      if (!res.ok)
        fail(
          `upload of ${target.path} failed: ${res.status} ${await res.text()}`,
        );
    }

    // Record the live session before narrating. Narration is the long part
    // of a run and the likeliest place for it to die, and a run that dies
    // there must still leave the id behind: written here, this directory can
    // append with its revision, and the id is on the terminal for `resume`.
    // Narration does not move the revision, so the state stays current.
    if (keepOpen) recordLive(creation);

    const needed = creation.needsAudio ?? [];
    if (creation.replacedUnfinishedCreation) {
      const when = creation.replacedUnfinishedCreation.openedAt;
      say(
        `note: an earlier publish of this presentation never finished` +
          `${when ? ` (started ${when})` : ""}; this one replaces it.`,
      );
    }
    if (creation.reused?.length) {
      say(`carried forward: ${creation.reused.length} slide(s) of narration`);
      if (flags.all) {
        say(
          `note: --all asked to refresh every slide's audio and timings, and this ` +
            `server still carried ${creation.reused.length} forward ` +
            `(${creation.reused.join(", ")}); it predates reuseAudio.`,
        );
      }
    }
    if (creation.carriedAssets?.length) {
      say(
        `carried forward: ${creation.carriedAssets.length} asset(s) already in the bucket`,
      );
    }
    if (creation.delivery) {
      say(
        creation.delivery.project
          ? `filed under project ${creation.delivery.project} for task ${creation.delivery.work_id}`
          : `delivered for task ${creation.delivery.work_id}; the task has no project`,
      );
    }
    say(`slides are up: ${creation.webUrl}`);
    // Pending, never "narrating": finding a voice engine does not show it can
    // speak. Each slide says it is narrated once its audio is up.
    if (needed.length > 0) {
      say(`narration pending for ${needed.length} slide(s)`);
    }

    const uploadFor = new Map(
      (creation.audioUploads ?? []).map((entry) => [entry.slideKey, entry]),
    );
    let bin = null;
    // Audio `narrate` already made for this text, voice and speed is uploaded
    // as it is, so a publish that has all of it never loads the engine.
    if (needed.some((slideKey) => !localAudio(slideKey))) {
      bin = requireTts();
      ensureEngineInstalled(bin, flags);
      ensureAlignerInstalled(bin, flags);
      await ensureCloneVoiceReady(bin, flags, auth, me);
      fs.mkdirSync(audioDir, { recursive: true });
    }

    let progress = null;
    for (const slideKey of needed) {
      const slide = plan.find((s) => s.slideKey === slideKey);
      if (!slide) continue;
      const { mp3, sidecar } = audioFiles(audioDir, slideKey);
      let made = readCached(sidecar, mp3, slide.text, flags, speed)?.result;
      if (made) {
        say(`${slideKey}: reusing local audio`);
      } else {
        say(`${slideKey}: synthesizing ${slide.wordCount} words…`);
        made = synthesizeSlide(bin, slide, mp3, sidecar, flags, speed);
      }

      const target = uploadFor.get(slideKey);
      if (!target) fail(`create returned no upload target for ${slideKey}.`);
      const res = await fetch(target.url, {
        method: target.method,
        headers: target.headers,
        body: fs.readFileSync(mp3),
      });
      if (!res.ok)
        fail(`upload of ${slideKey} failed: ${res.status} ${await res.text()}`);

      progress = await api(
        `/v1/presentations/${encodeURIComponent(
          creation.presentationId,
        )}/slides/${encodeURIComponent(slideKey)}`,
        {
          method: "PATCH",
          body: {
            words: made.words,
            durationMs: made.durationMs,
            size: made.size,
            hash: made.hash,
            exact: made.exact,
            contentType: made.contentType,
            // The voice this slide was spoken in, recorded on it so a later
            // publish in another voice does not carry it forward.
            ...(narrationVoice ? { voice: narrationVoice } : {}),
          },
          auth,
        },
      );
      say(`${slideKey}: narrated (${progress.complete}/${progress.total})`);
    }

    if (keepOpen) {
      const id = creation.presentationId;
      const revision = creation.live?.revision ?? null;
      process.stdout.write(
        JSON.stringify(
          {
            webUrl: creation.webUrl,
            presentationId: id,
            ...(progress
              ? { narrated: progress.complete, total: progress.total }
              : {}),
            reused: creation.reused ?? [],
            live: { revision },
            ...withWarnings(),
          },
          null,
          2,
        ) + "\n",
      );
      say(
        `live: the session is open${revision ? ` (revision ${revision})` : ""}. ` +
          `To add slides, append sections to index.html and re-run publish with ` +
          `--keep-open --presentation-id ${id}. To wait for an answer: ` +
          `wait --presentation ${id} --survey <survey id>. To end it: ` +
          `finish --presentation ${id}. If this session ends first, a new ` +
          `one continues it with resume --presentation ${id}.`,
      );
      return true;
    }

    const done = await api(
      `/v1/presentations/${encodeURIComponent(creation.presentationId)}:finalize`,
      { body: {}, auth },
    );
    process.stdout.write(
      JSON.stringify(
        {
          webUrl: creation.webUrl,
          presentationId: creation.presentationId,
          narrated: done.complete,
          total: done.total,
          reused: creation.reused ?? [],
          ...(done.silentSlides ? { silentSlides: done.silentSlides } : {}),
          ...withWarnings(),
        },
        null,
        2,
      ) + "\n",
    );
    return true;
  }

  if (await createProgressively()) return;

  // ── 1. Ask what is stale before spending a minute of synthesis on it.
  let session = null;
  let stale;
  if (flags.all) {
    stale = plan.map((s) => s.slideKey);
    say(
      `--all: refreshing every narrated slide (${stale.length}) from local audio, synthesizing only missing recordings.`,
    );
  } else {
    try {
      session = await api("/api/presentations/publish-narrated", {
        body: meta,
        auth,
      });
      stale = session.staleSlides;
      say(
        `carried forward: ${session.reused.length} slide(s); ` +
          `needs synthesis: ${stale.length}${stale.length ? ` (${stale.join(", ")})` : ""}`,
      );
    } catch (error) {
      if (error instanceof ApiError && error.code === "NO_AUDIO") {
        // First publish (or every slide changed): nothing to carry forward.
        stale = plan.map((s) => s.slideKey);
        say(
          `nothing to carry forward — synthesizing all ${stale.length} narrated slide(s).`,
        );
      } else if (
        error instanceof ApiError &&
        error.code === "USERNAME_REQUIRED"
      ) {
        fail(
          "This account has no username yet, and a presentation is published under one.\n" +
            "Claim one:  node present.mjs claim-username <handle>",
        );
      } else {
        throw error;
      }
    }
  }

  // ── 2. Synthesize exactly those slides.
  const supplied = [];
  if (stale.length > 0) {
    let bin = null;
    if (stale.some((slideKey) => !localAudio(slideKey))) {
      bin = requireTts();
      ensureEngineInstalled(bin, flags);
      ensureAlignerInstalled(bin, flags);
      await ensureCloneVoiceReady(bin, flags, auth, me);
      fs.mkdirSync(audioDir, { recursive: true });
    }
    for (const slideKey of stale) {
      const slide = plan.find((s) => s.slideKey === slideKey);
      if (!slide) continue;
      const { mp3, sidecar } = audioFiles(audioDir, slideKey);
      const cached = readCached(sidecar, mp3, slide.text, flags, speed);
      if (cached) {
        say(`${slideKey}: reusing local audio`);
        supplied.push({ slideKey, ...cached.result });
        continue;
      }
      say(`${slideKey}: synthesizing ${slide.wordCount} words…`);
      supplied.push({
        slideKey,
        ...synthesizeSlide(bin, slide, mp3, sidecar, flags, speed),
      });
    }
  }

  // ── 3. Publish for real (or complete the probe session when nothing changed).
  if (supplied.length > 0) {
    session = await api("/api/presentations/publish-narrated", {
      body: {
        ...meta,
        presentationId: session?.presentationId ?? meta.presentationId,
        audio: supplied.map((s) => ({
          slideKey: s.slideKey,
          words: s.words,
          durationMs: s.durationMs,
          size: s.size,
          hash: s.hash,
          exact: s.exact,
          contentType: s.contentType,
          ...(narrationVoice ? { voice: narrationVoice } : {}),
        })),
      },
      auth,
    });
  }
  if (!session) fail("No publish session — nothing to publish.");

  // ── 4. Upload each file straight to object storage, then close the session.
  for (const target of session.uploadUrls) {
    // Two kinds of upload come back from one session. An asset keeps its
    // bundle-relative path, so it resolves against the presentation directory;
    // audio is addressed by slide key and may live in a relocated --audio-dir.
    const local = insideDir(
      workDir,
      target.path.startsWith("assets/")
        ? target.path
        : path.join(audioDir, `${path.basename(target.path, ".mp3")}.mp3`),
      "upload",
    );
    if (!fs.existsSync(local)) {
      fail(`publish asked for ${target.path} but ${local} does not exist.`);
    }
    say(`uploading ${target.path}…`);
    const res = await fetch(target.url, {
      method: target.method,
      headers: target.headers,
      body: readInside(local),
    });
    if (!res.ok)
      fail(
        `upload of ${target.path} failed: ${res.status} ${await res.text()}`,
      );
  }

  const done = await api(session.completeUrl, {
    body: { publishId: session.publishId, files: session.files },
    auth,
  });

  for (const w of session.warnings ?? []) say(`warning: ${w}`);
  process.stdout.write(
    JSON.stringify(
      {
        webUrl: session.webUrl,
        presentationId: session.presentationId,
        synthesized: session.synthesized,
        reused: session.reused,
        staleSlides: session.staleSlides,
        complete: done?.status ?? "ok",
        ...withWarnings(session.warnings ?? []),
      },
      null,
      2,
    ) + "\n",
  );
}

/**
 * Speak one slide and write its sidecar. Two checks before the audio is
 * allowed to count, because we are the ones declaring what it contains:
 * the timings must be 1:1 with the words (cues index them by position), and
 * the bytes on disk must match the digest the engine reported, which is what
 * catches a truncated or half-written MP3.
 */
function synthesizeSlide(bin, slide, mp3, sidecar, flags, speed) {
  const args = ["--text", "-", "--out", mp3, "--speed", String(speed)];
  if (flags.voice) args.push("--voice", flags.voice);
  if (flags.engine) args.push("--engine", flags.engine);
  if (flags.align) args.push("--align", flags.align);
  if (flags.device) args.push("--device", String(flags.device));
  if (flags["match-macos"]) args.push("--match-macos");
  const result = JSON.parse(runTts(bin, args, { input: slide.text }));
  const spokenMarker = markerInWords(result.words);
  if (spokenMarker) {
    fail(
      `${slide.slideKey}: this bisque-voice reported the word ` +
        `${spokenMarker}, so it read the pronunciation marker aloud and would ` +
        `caption it. It predates markers (0.1.15); update it, then run this ` +
        `again:\n  node present.mjs install-voice`,
    );
  }
  if (result.words.length !== slide.wordCount) {
    fail(
      `${slide.slideKey}: bisque-voice returned ${result.words.length} timings ` +
        `for ${slide.wordCount} words. Publishing that would misplace every cue.`,
    );
  }
  const actual = sha256File(mp3);
  if (actual !== result.hash) {
    fail(
      `${slide.slideKey}: ${mp3} does not match the digest bisque-voice reported.`,
    );
  }
  writeInside(
    sidecar,
    JSON.stringify(
      { text: slide.text, voice: flags.voice ?? null, speed, result },
      null,
      2,
    ) + "\n",
  );
  return result;
}

function readCached(sidecar, mp3, text, flags, speed) {
  try {
    const cached = JSON.parse(fs.readFileSync(sidecar, "utf8"));
    if (cached.text !== text) return null;
    if ((cached.voice ?? null) !== (flags.voice ?? null)) return null;
    if (cached.speed !== speed) return null;
    if (!fs.existsSync(mp3)) return null;
    if (sha256File(mp3) !== cached.result.hash) return null;
    // Audio a pre-marker bisque-voice made says the marker aloud; narrate
    // it again rather than carry it into a publish.
    if (markerInWords(cached.result.words)) return null;
    return cached;
  } catch {
    return null;
  }
}

/**
 * `p` resolved against `root`, or a failure when it lands outside `root`.
 * Links are followed first, so a `context.md` linked to /proc/self/environ is
 * outside too, and a path not made yet is checked through the folder it would
 * go in. A link whose target does not exist is refused, wherever it sits in
 * the path: writing through one creates its target, which can be anywhere.
 * Every file publish reads to upload, and every place a command writes, goes
 * through here: a CI job runs these commands with its own credentials in the
 * environment, on a folder an agent wrote.
 *
 * What comes back is the real path, with every link already resolved, so a
 * link swapped in the folder after this check is never walked; read and
 * write it with `readInside` and `writeInside`, which refuse a link at the
 * file itself.
 */
export function insideDir(root, p, flag) {
  const real = (x) => {
    try {
      return fs.realpathSync(x);
    } catch {
      return null;
    }
  };
  const exists = (x) => {
    try {
      fs.lstatSync(x);
      return true;
    } catch {
      return false;
    }
  };
  const abs = path.resolve(root, p);
  let probe = abs;
  const tail = [];
  while (real(probe) === null && path.dirname(probe) !== probe) {
    if (exists(probe)) {
      fail(`${flag} ${p} goes through a link to nothing; it has to be a file.`);
    }
    tail.unshift(path.basename(probe));
    probe = path.dirname(probe);
  }
  const resolved = path.join(real(probe) ?? probe, ...tail);
  const base = real(root) ?? path.resolve(root);
  const rel = path.relative(base, resolved);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    fail(`${flag} ${p} is outside ${base}; it has to be inside it.`);
  }
  return resolved;
}

/** Opened without following a link at the file itself (Windows has no such
 *  flag, and gets the plain open). */
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** A path from `insideDir`, read. A link put there since the check fails. */
export function readInside(p, encoding) {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    return fs.readFileSync(fd, encoding);
  } finally {
    fs.closeSync(fd);
  }
}

/** A path from `insideDir`, written. A link put there since the check fails
 *  rather than writing wherever it points. */
export function writeInside(p, data) {
  const fd = fs.openSync(
    p,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_TRUNC |
      NOFOLLOW,
    0o666,
  );
  try {
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

/** A file the caller explicitly named. Missing is a mistake worth stopping for
 *  — publishing without the `context.md` someone asked for is silent. */
function readNamedFile(p, flag) {
  if (!fs.existsSync(p)) fail(`${flag} ${p} does not exist.`);
  return readInside(p, "utf8");
}

/** `--description <file>`: plain text, URLs linked on the watch page. The
 *  server caps it at 5,000 characters; an empty file clears it. */
function readDescription(workDir, value) {
  if (typeof value !== "string" || !value) {
    fail("--description needs a file: --description description.txt");
  }
  const text = readNamedFile(
    insideDir(workDir, value, "--description"),
    "--description",
  );
  if (text.trim().length > 5000) {
    fail(
      `--description ${value} is ${text.trim().length} characters; the limit is 5,000.`,
    );
  }
  return text;
}

async function cmdClaimUsername(rest, flags) {
  const username = rest[0];
  if (!username) fail("usage: claim-username <handle>");
  const auth = requireAuth(flags);
  const res = await api("/api/claim-username", { body: { username }, auth });
  say(`claimed: ${JSON.stringify(res)}`);
}

// ─── live sessions: wait and finish ──────────────────────────────────────

/** A flag holding a count of seconds, 0 or more. `--interval` with no value
 *  parses as boolean true, which Number() would turn into 1 — refuse it. */
function secondsFlag(raw, name, fallback) {
  if (raw === undefined) return fallback;
  const n = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 0) {
    fail(
      `--${name} needs a number of seconds, 0 or more (e.g. --${name} ${fallback})`,
    );
  }
  return n;
}

function requireIdFlag(value, name, usage) {
  if (typeof value !== "string" || value === "") {
    fail(`--${name} <id> is required.\nusage: ${usage}`);
  }
  return value;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The server holds a poll open this long at most. */
const MAX_HOLD_SECONDS = 25;
/** Consecutive transient failures (network, 5xx, 429) before giving up. */
const WAIT_RETRIES = 4;
/** How often `wait` re-reads a complete answer while it is still settling
 *  (only against a server that predates Continue). */
const SETTLE_POLL_MS = 2000;

/**
 * `wait` — block until the owner presses Continue on one survey (or play on
 * its slide), then print the answer. Shaped like `gh run watch` and an AWS
 * CLI waiter: the command returns when the thing happens, `--timeout 0` (the
 * default) waits for as long as it takes, and a timeout that elapses exits 2
 * rather than 1, so a caller can tell "not answered yet" from "broken".
 *
 * Each poll asks the server to hold the request up to 25 seconds on a
 * listener, so an answer arrives within a second of being given and a long
 * wait costs one request every 25 seconds. `--interval` is the pause after a
 * poll that came back early without an answer.
 *
 * Answers save as the viewer types, so "every required question answered" is
 * true at the first keystroke of a text answer. The server's `until=submit`
 * waits for the explicit Continue instead. A server from before Continue
 * ignores that parameter and omits `submitted`; against one, `wait` falls
 * back to returning once a complete answer has stopped changing for
 * `--settle` seconds.
 */
async function cmdWait(flags) {
  const usage =
    "wait --presentation <id> --survey <id> [--interval 3] [--timeout 0] [--settle 15]";
  const presentationId = requireIdFlag(
    flags.presentation,
    "presentation",
    usage,
  );
  const surveyId = requireIdFlag(flags.survey, "survey", usage);
  const interval = secondsFlag(flags.interval, "interval", 3);
  const timeout = secondsFlag(flags.timeout, "timeout", 0);
  const settle = secondsFlag(flags.settle, "settle", 15);
  const auth = requireAuth(flags);
  const deadline = timeout > 0 ? Date.now() + timeout * 1000 : Infinity;
  const target =
    `/v1/presentations/${encodeURIComponent(presentationId)}` +
    `/surveys/${encodeURIComponent(surveyId)}/response`;

  say(
    `waiting for the answer to survey ${surveyId} on presentation ${presentationId}` +
      (timeout > 0 ? ` (timeout ${timeout}s)` : "") +
      "…",
  );

  const timedOut = () => {
    process.stderr.write(
      `present: no answer to survey ${surveyId} on presentation ` +
        `${presentationId} after ${timeout}s. The presentation is still ` +
        `open: run the same wait again, or, from a later session, ` +
        `\`resume --presentation ${presentationId}\`.\n`,
    );
    process.exit(2);
  };

  let failures = 0;
  let settledKey;
  let settledSince = 0;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) timedOut();
    const hold = Math.max(
      1,
      Math.min(MAX_HOLD_SECONDS, Math.ceil(remaining / 1000)),
    );
    const started = Date.now();
    let res;
    try {
      res = await api(`${target}?wait=${hold}&until=submit`, {
        method: "GET",
        auth,
      });
      failures = 0;
    } catch (error) {
      const transient =
        !(error instanceof ApiError) ||
        error.status >= 500 ||
        error.status === 429;
      if (!transient || failures >= WAIT_RETRIES) throw error;
      failures += 1;
      const detail =
        error instanceof ApiError
          ? `${error.status} ${error.code}`
          : (error?.message ?? String(error));
      say(
        `note: poll failed (${detail}); retry ${failures} of ${WAIT_RETRIES}.`,
      );
      await sleep(Math.min(deadline - Date.now(), 2 ** failures * 1000));
      continue;
    }
    if (res?.complete && res.submitted === true) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      return;
    }
    if (res?.complete && res.submitted === undefined) {
      // A server from before Continue: return once the answer stops changing.
      if (settle > 0) {
        const key = (r) => JSON.stringify(r?.answers ?? null);
        if (key(res) !== settledKey) {
          settledKey = key(res);
          settledSince = Date.now();
        }
        if (Date.now() - settledSince < settle * 1000) {
          await sleep(
            Math.max(0, Math.min(deadline - Date.now(), SETTLE_POLL_MS)),
          );
          continue;
        }
      }
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      return;
    }
    settledKey = undefined;
    // A poll that was held its full length can be re-issued at once; one that
    // came back early would otherwise turn into a tight loop.
    const early = Date.now() - started < hold * 1000 - 500;
    if (early && interval > 0) {
      await sleep(Math.min(deadline - Date.now(), interval * 1000));
    }
  }
}

/** Where a directory records the live presentation it is appending to. */
const LIVE_STATE_FILE = ".present-live.json";

/**
 * The live presentation `dir` last published or resumed, when it is `id`.
 * Anything unreadable, or another presentation's, is no state at all.
 */
export function readLiveState(dir, id) {
  try {
    const state = JSON.parse(
      fs.readFileSync(path.join(dir, LIVE_STATE_FILE), "utf8"),
    );
    if (
      state?.presentationId !== id ||
      !Number.isInteger(state.revision) ||
      state.revision < 1
    ) {
      return null;
    }
    return state;
  } catch {
    return null;
  }
}

function writeLiveState(dir, state) {
  fs.writeFileSync(
    path.join(dir, LIVE_STATE_FILE),
    JSON.stringify(state, null, 2) + "\n",
  );
}

/**
 * The files `resume` writes, and any of them that would replace different
 * bytes already in `dir`. A directory already holding this presentation
 * resumes in place; one holding other work is left alone.
 */
export function resumeWrites(dir, state) {
  const writes = [{ name: "index.html", text: state.indexHtml }];
  if (typeof state.contextMd === "string") {
    writes.push({ name: "context.md", text: state.contextMd });
  }
  const clashes = writes
    .filter(({ name, text }) => {
      const file = path.join(dir, name);
      return fs.existsSync(file) && fs.readFileSync(file, "utf8") !== text;
    })
    .map(({ name }) => name);
  return { writes, clashes };
}

/**
 * What `pull` writes, and any of it that would replace different bytes
 * already in `dir`. A directory holding this source pulls in place.
 */
export function pullWrites(dir, source, assets) {
  const writes = [
    { name: "index.html", text: source.indexHtml },
    ...(typeof source.contextMd === "string"
      ? [{ name: "context.md", text: source.contextMd }]
      : []),
    ...assets,
  ];
  const clashes = writes
    .filter(({ name, text }) => {
      const file = path.join(dir, name);
      return (
        fs.existsSync(file) && !fs.readFileSync(file).equals(Buffer.from(text))
      );
    })
    .map(({ name }) => name);
  return { writes, clashes };
}

/**
 * The id of a presentation published without `--presentation-id`, from its
 * watch URL (`https://bisque.today/p/<handle>/<slug>`, scheme optional), or
 * null when `target` is not one.
 *
 * The server names such a presentation `<slug>-<6 hex>`, the hex from a
 * SHA-256 of `<account uid>:<slug>`, so a retried publish lands on the same
 * one. The watch URL is the first thing a publish prints, as soon as the
 * slides are up, so a run that died while narrating still left enough to
 * find its presentation again.
 */
export function presentationIdFromWatchUrl(target, userId) {
  const slug = watchUrlSlug(target);
  return slug === null ? null : defaultPresentationId(slug, userId);
}

/**
 * The other id a watch URL can name. A title whose cut to 80 characters
 * landed on a hyphen gets that hyphen trimmed from its slug, but the server
 * hashes the segment from before the trim, which is the slug padded back to
 * 80 with hyphens. Null when the slug is already 80 long, or `target` is not
 * a watch URL.
 */
export function cutPresentationIdFromWatchUrl(target, userId) {
  const slug = watchUrlSlug(target);
  if (slug === null || slug.length >= 80) return null;
  return defaultPresentationId(slug.padEnd(80, "-"), userId);
}

function defaultPresentationId(segment, userId) {
  const hash = createHash("sha256")
    .update(`${userId}:${segment}`)
    .digest("hex");
  return `${segment}-${hash.slice(0, 6)}`;
}

function watchUrlSlug(target) {
  if (typeof target !== "string" || !target.includes("/")) return null;
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(target) ? target : `https://${target}`);
  } catch {
    return null;
  }
  const [p, handle, slugSegment] = url.pathname.split("/").filter(Boolean);
  if (p !== "p" || !handle || !slugSegment) return null;
  try {
    return decodeURIComponent(slugSegment);
  } catch {
    return null;
  }
}

/**
 * `resume` — pick up a live presentation from a new session, after the one
 * that was adding to it ended before `finish`.
 *
 * It asks the server for the open creation as it stands and writes it into
 * `--dir` (default: here): `index.html` with every slide published so far,
 * `context.md` if there is one, and `.present-live.json` holding the revision
 * the next append is written against. Then it prints the owner's answer to
 * every survey so far, so a question already answered is not asked again.
 * Continue with `publish --keep-open --presentation-id ID` from that
 * directory, new sections after the existing ones.
 *
 * `--presentation` is the id, or the watch URL when that is all the first
 * session left (see `presentationIdFromWatchUrl`).
 *
 * Nothing on the server changes, so two sessions may both resume. The first
 * to append wins; the other's append is refused because its revision is
 * behind, and it resumes again. The server refuses a presentation that was
 * finished, replaced by another publish, or belongs to another account.
 */
async function cmdResume(flags) {
  const usage = "resume --presentation <id or watch URL> [--dir DIR]";
  const target = requireIdFlag(flags.presentation, "presentation", usage);
  const dir = path.resolve(typeof flags.dir === "string" ? flags.dir : ".");
  fs.mkdirSync(dir, { recursive: true });
  const auth = requireAuth(flags, dir);
  const fromUrl = presentationIdFromWatchUrl(target, auth.userId);
  let presentationId = fromUrl ?? target;
  if (fromUrl) say(`presentation: ${presentationId} (from ${target})`);

  const get = (id) =>
    api(`/v1/presentations/${encodeURIComponent(id)}`, {
      method: "GET",
      auth,
    });
  let state;
  try {
    try {
      state = await get(presentationId);
    } catch (error) {
      const cut = cutPresentationIdFromWatchUrl(target, auth.userId);
      if (
        !(error instanceof ApiError) ||
        error.code !== "PRESENTATION_NOT_FOUND" ||
        !cut
      ) {
        throw error;
      }
      presentationId = cut;
      say(`presentation: ${presentationId} (from ${target})`);
      state = await get(presentationId);
    }
  } catch (error) {
    if (error instanceof ApiError && error.code === "NO_OPEN_CREATION") {
      fail(
        `presentation ${presentationId} is not live: it was finished, or was ` +
          `never published with --keep-open. There is nothing to resume.`,
      );
    }
    if (error instanceof ApiError && error.code === "PRESENTATION_NOT_FOUND") {
      fail(
        fromUrl
          ? `this account has no presentation at ${target}. If it was ` +
              `published with --presentation-id, resume it by that id; if ` +
              `another account published it, resume with that account's --profile.`
          : `presentation ${presentationId} is not one this account can change.`,
      );
    }
    throw error;
  }

  const { writes, clashes } = resumeWrites(dir, state);
  if (clashes.length > 0) {
    fail(
      `${clashes.join(" and ")} in ${dir} differ from what presentation ` +
        `${presentationId} has published. Resume into an empty directory ` +
        `with --dir, then carry any new sections over.`,
    );
  }
  for (const { name, text } of writes) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  writeLiveState(dir, {
    presentationId,
    revision: state.live.revision,
    speechSpeed: state.voice?.speechSpeed,
    ...(state.voice?.voiceId ? { voiceId: state.voice.voiceId } : {}),
    webUrl: state.webUrl,
  });

  const answered = state.surveys.filter((survey) => survey.complete);
  process.stdout.write(
    JSON.stringify(
      {
        presentationId,
        webUrl: state.webUrl,
        title: state.title,
        dir,
        live: state.live,
        slides: state.slides.length,
        narrationPending: state.slides
          .filter((slide) => slide.audio !== "ready")
          .map((slide) => slide.slideKey),
        voice: state.voice,
        assets: state.assets,
        surveys: state.surveys,
      },
      null,
      2,
    ) + "\n",
  );
  say(
    `resumed: ${state.slides.length} slide(s) at revision ` +
      `${state.live.revision}, ${answered.length} of ` +
      `${state.surveys.length} question(s) answered. Add sections after the ` +
      `last one in ${path.join(dir, "index.html")}, then run publish ` +
      `--keep-open --presentation-id ${presentationId}` +
      (state.voice?.voiceId ? ` --voice ${state.voice.voiceId}` : "") +
      ` from ${dir}.`,
  );
}

/** One value quoted for a POSIX shell, when it needs quoting. */
function shellQuote(value) {
  const text = String(value);
  return /^[A-Za-z0-9_./:@~+=-]+$/.test(text)
    ? text
    : `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * The publish that puts an edited `pull` back where it came from: same id,
 * slug, handle and visibility, so the URL stays and a private presentation is
 * not widened by publish's default, and the same voice and speed, so every
 * slide whose words did not change keeps its audio. The description is left
 * off because a republish without the flag keeps it.
 */
export function republishCommand(source) {
  const args = [
    ["html", "index.html"],
    ["presentation-id", source.presentationId],
    ["slug", source.slug],
    ["title", source.title],
    ["visibility", source.visibility],
    ...(source.org
      ? [
          ["org", source.org],
          ...(source.group ? [["group", source.group]] : []),
        ]
      : source.handle
        ? [["handle", source.handle]]
        : []),
    ...(source.voice?.voiceId ? [["voice", source.voice.voiceId]] : []),
    ...(typeof source.voice?.speechSpeed === "number"
      ? [["speed", source.voice.speechSpeed]]
      : []),
    ...(typeof source.contextMd === "string"
      ? [["context", "context.md"]]
      : []),
    ...(source.madeWith?.length > 0
      ? [["made-with", source.madeWith.join(",")]]
      : []),
  ];
  return (
    "node present.mjs publish " +
    args.map(([name, value]) => `--${name} ${shellQuote(value)}`).join(" ")
  );
}

/**
 * The one version `pull` reads: `--version N`, else the `?v=N` a watch URL
 * names (the link a version picker or a skill button hands out), else none,
 * which is the current version. A flag and a link that disagree are refused
 * rather than one quietly winning.
 */
export function pullVersionOf(flag, target) {
  const parse = (value, from) => {
    if (!/^[1-9][0-9]*$/.test(String(value))) {
      fail(`${from} must be a version number (1, 2, 3, …), not ${value}.`);
    }
    return Number(value);
  };
  let fromUrl;
  if (typeof target === "string" && target.includes("/")) {
    try {
      const url = new URL(
        /^https?:\/\//i.test(target) ? target : `https://${target}`,
      );
      const v = url.searchParams.get("v");
      if (v !== null) fromUrl = parse(v, "The watch URL's ?v=");
    } catch {
      // Not a URL: the server says so when it looks it up.
    }
  }
  if (flag === undefined) return fromUrl;
  const asked = parse(flag, "--version");
  if (fromUrl !== undefined && fromUrl !== asked) {
    fail(`--version ${asked} and the watch URL's ?v=${fromUrl} disagree.`);
  }
  return asked;
}

/**
 * `pull` — fetch a finished presentation's source to change it.
 *
 * Writes the HTML as published, `context.md` if there is one and every file
 * under `assets/` into `--dir` (default: here), then prints the publish that
 * puts an edit back at the same URL. Nothing on the server changes, and only
 * an account that may republish the presentation can read it.
 *
 * `--presentation` is the id or the watch URL. Unlike `resume`, a URL is looked
 * up rather than derived, so a presentation published with `--presentation-id`
 * is found too.
 *
 * `--version N`, or a watch URL's `?v=N`, reads that version exactly, even
 * after the presentation is republished. A version the server no longer has
 * is an error, never the current version in its place.
 */
async function cmdPull(flags) {
  const usage =
    "pull --presentation <id or watch URL> [--version N] [--dir DIR]";
  const target = requireIdFlag(flags.presentation, "presentation", usage);
  const version = pullVersionOf(flags.version, target);
  const dir = path.resolve(typeof flags.dir === "string" ? flags.dir : ".");
  fs.mkdirSync(dir, { recursive: true });
  const auth = requireAuth(flags, dir);

  let source;
  try {
    const presentationId = target.includes("/")
      ? (
          await api(
            `/api/presentations/context?url=${encodeURIComponent(target)}`,
            { method: "GET", auth },
          )
        ).presentationId
      : target;
    source = await api(
      `/v1/presentations/${encodeURIComponent(presentationId)}/source` +
        (version === undefined ? "" : `?version=${version}`),
      { method: "GET", auth },
    );
  } catch (error) {
    if (error instanceof ApiError && error.code === "ROUTE_NOT_FOUND") {
      fail("this server cannot read a presentation's source yet.");
    }
    if (
      error instanceof ApiError &&
      (error.code === "VERSION_NOT_FOUND" ||
        error.code === "VERSION_UNAVAILABLE")
    ) {
      fail(`${error.message} Nothing was written.`);
    }
    if (error instanceof ApiError && error.status === 404) {
      fail(
        `${error.message} If another account published ${target}, pull it ` +
          `with that account's --profile.`,
      );
    }
    throw error;
  }

  // A server that predates versioned reads ignores ?version= and answers
  // the current version.
  if (version !== undefined && source.version !== version) {
    fail(
      `asked for version ${version} and the server answered version ` +
        `${source.version}: it cannot read one version yet. Nothing was written.`,
    );
  }

  const assets = await Promise.all(
    source.assets.map(async (asset) => {
      const res = await fetch(asset.url);
      if (!res.ok) {
        fail(`could not download ${asset.path} (HTTP ${res.status}).`);
      }
      return {
        name: asset.path,
        text: Buffer.from(await res.arrayBuffer()),
      };
    }),
  );
  const { writes, clashes } = pullWrites(dir, source, assets);
  if (clashes.length > 0) {
    fail(
      `${clashes.join(", ")} in ${dir} differ from what presentation ` +
        `${source.presentationId} has published. Pull into an empty directory ` +
        `with --dir.`,
    );
  }
  for (const { name, text } of writes) {
    const file = insideDir(dir, name, "--presentation");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeInside(file, text);
  }

  const republish = republishCommand(source);
  process.stdout.write(
    JSON.stringify(
      {
        presentationId: source.presentationId,
        webUrl: source.webUrl,
        title: source.title,
        visibility: source.visibility,
        version: source.version,
        dir,
        voice: source.voice,
        assets: source.assets.map((asset) => asset.path),
        republish,
      },
      null,
      2,
    ) + "\n",
  );
  say(
    `pulled version ${source.version} into ${dir}. Change what was asked for ` +
      `in index.html and nothing else, then run the republish command above ` +
      `from that directory.`,
  );
}

/**
 * `finish` — end a live session. The creation is closed and its version
 * claimed exactly as a non-live publish ends; after this the presentation is
 * an ordinary one. `publish --keep-open` on the same id then refuses from a
 * directory that recorded the session (`.present-live.json`), and starts a
 * new session on that id from anywhere else.
 */
async function cmdFinish(flags) {
  const presentationId = requireIdFlag(
    flags.presentation,
    "presentation",
    "finish --presentation <id>",
  );
  const auth = requireAuth(flags);
  const done = await api(
    `/v1/presentations/${encodeURIComponent(presentationId)}:finalize`,
    { body: {}, auth },
  );
  process.stdout.write(
    JSON.stringify(
      {
        ...(done.webUrl ? { webUrl: done.webUrl } : {}),
        presentationId: done.presentationId ?? presentationId,
        narrated: done.complete,
        total: done.total,
        ...(done.silentSlides ? { silentSlides: done.silentSlides } : {}),
      },
      null,
      2,
    ) + "\n",
  );
}

// ─── plumbing ────────────────────────────────────────────────────────────

function say(msg) {
  process.stderr.write(msg + "\n");
}

function fail(msg) {
  process.stderr.write("present: " + msg + "\n");
  process.exit(1);
}

/**
 * Credits for the publish: whatever `--made-with` named (comma-separated, or
 * repeated), plus the narration engine read off the resolved voice id.
 *
 * Capped and trimmed to what the API accepts so a long list is shortened here
 * with the credits still visible, rather than failing the whole publish.
 */
function buildMadeWith(flagValue, voiceId) {
  const named =
    typeof flagValue === "string"
      ? flagValue.split(",")
      : Array.isArray(flagValue)
        ? flagValue
        : [];
  const out = [];
  const add = (value) => {
    const trimmed = String(value ?? "")
      .trim()
      .slice(0, 80);
    if (trimmed && !out.includes(trimmed) && out.length < 8) out.push(trimmed);
  };
  for (const entry of named) add(entry);
  const [engine, id] = String(voiceId ?? "").split(":");
  if (engine === "kokoro" || engine === "local") add(`Kokoro ${id ?? ""}`);
  return out;
}

/** The flags that are switches; every other flag takes a value. */
const BOOLEAN_FLAGS = new Set([
  "all",
  "best-effort",
  "keep-open",
  "match-macos",
  "no-smoke",
  "require-audio",
  "prepublication-review",
  "dry-run",
]);

/**
 * A flag that takes a value never turns its value into another flag. A
 * title written by an agent can begin with `--`, and `--title
 * --context=/proc/self/environ` read as two flags once made a publish upload
 * the process's environment as its context. Like Node's `util.parseArgs`,
 * such a value is refused as ambiguous; `--title=--whatever` passes it.
 */
/**
 * The Bisque Factory task a publish is a result of, so the presentation is
 * filed under the task's project, or null. Without `--delivery`,
 * `$BISQUE_DELIVERY` names it when this publishes as the account the
 * environment gives the job; a test under `--profile`, or a company
 * publish, is never a task's result.
 */
export function publishDelivery(flags, auth, org, env = process.env) {
  if (flags.delivery === true) {
    fail('--delivery needs a task, like fac_…/job-…, or "" for none.');
  }
  if (flags.delivery !== undefined) {
    const named = flags.delivery.trim() || null;
    if (named && org) fail("--delivery and --org are mutually exclusive.");
    return named;
  }
  return !org && environmentAccount(auth)
    ? env.BISQUE_DELIVERY?.trim() || null
    : null;
}

export function parseFlags(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      rest.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next?.startsWith("--") && !BOOLEAN_FLAGS.has(name)) {
      fail(
        `--${name} needs a value, and the next argument (${next.slice(0, 40)}) ` +
          `is read as a flag. A value that starts with a dash is passed as --${name}=VALUE.`,
      );
    }
    if (next === undefined || next.startsWith("--")) {
      flags[name] = true;
    } else {
      flags[name] = next;
      i += 1;
    }
  }
  return { flags, rest };
}

/**
 * `spec` — fetch the authoring spec, authenticated when credentials exist.
 *
 * The endpoint is public and takes no auth for the ordinary payload, so this
 * could be a bare `curl`, and it was one for a long time. It is a command now
 * because the spec can carry SOFT-LAUNCHED sections that only the calling
 * account is entitled to, and those only appear when a bearer token comes
 * along. Without this, a capability rolled out to an account would be
 * invisible to the very workflow that account authors with.
 *
 * Credentials are optional here on purpose: no profile, no `login`, an expired
 * key — all of them still get the correct public spec, which is the whole
 * point of the endpoint. Auth only ever ADDS.
 *
 * The default part is `core` — the format contract without the deep
 * capability modules. The core's own index names the modules (design,
 * charts, tables, dither, motion, code-walkthrough, cues-advanced); fetch
 * each one the presentation needs with `--part <name>`. `--part format` is the whole
 * spec with every module inlined.
 */
async function cmdSpec(flags) {
  const part = typeof flags.part === "string" ? flags.part : "core";
  const out =
    typeof flags.out === "string"
      ? insideDir(process.cwd(), flags.out, "--out")
      : null;
  const auth = resolveAuth({
    profile: typeof flags.profile === "string" ? flags.profile : undefined,
    cwd: process.cwd(),
  });
  const headers = { accept: "text/markdown" };
  // The spec is public; only an account's key adds anything to it.
  if (auth?.apiKey && !auth.githubOidc) {
    Object.assign(headers, await authHeaders(auth));
  }

  // Path form first (the canonical spelling; unknown names 404 loudly).
  // Fall back to the legacy ?part= query for servers that predate path
  // addressing — the query form answers an unknown part with the full
  // default payload, so the fallback degrades to "more spec than asked
  // for", never to a miss.
  //
  // A server that does know path addressing names an unknown part in its 404
  // ("Unknown spec part …"). That answer is final: the query form would hand
  // back the whole default payload, and an agent that asked for one module
  // would read 100 KB without it and never learn the module was missing.
  // Gated modules (`surveys`) answer that way to an account not entitled to
  // them, so that case matters most.
  const urls = [
    `${BASE}/api/presentations/spec/${encodeURIComponent(part)}.md`,
    `${BASE}/api/presentations/spec?part=${encodeURIComponent(part)}`,
  ];
  let response;
  for (const url of urls) {
    response = await fetch(url, { headers });
    if (response.ok) break;
    if (response.status === 404) {
      const body = await response.text();
      if (body.startsWith("Unknown spec part")) {
        fail(
          body.trim() +
            (auth?.apiKey
              ? " A gated module is also absent when this account is not entitled to it."
              : " This fetch carried no credentials, and gated modules are served only to " +
                "entitled accounts — pass --profile <name> or run `login`."),
        );
      }
    }
  }
  if (!response.ok) {
    fail(`spec fetch failed: HTTP ${response.status}`);
  }
  const text = await response.text();

  if (out) {
    writeInside(out, text);
    say(
      `wrote ${out} (${text.length} chars)${auth?.apiKey ? ", authenticated" : ""}`,
    );
  } else {
    process.stdout.write(text);
  }
}

const USAGE = `usage:
  node present.mjs doctor  [--voice V] [--device auto|cpu|gpu] [--no-smoke]
  node present.mjs login   [--profile NAME]
  node present.mjs install-voice
  node present.mjs claim-username <handle> [--profile NAME]
  node present.mjs spec    [--part core|format|<module>|portable|macos|recipe] [--out spec.md]
  node present.mjs plan    [--html index.html]
  node present.mjs pronunciation-report [--html index.html] --voice <engine:voice>
                           [--engine E]
  node present.mjs narrate [--html index.html] (--voice <engine:voice> | --profile <account>) [--speed 1.0]
                           [--engine E] [--align A|none] [--device auto|cpu|gpu]
                           [--audio-dir audio] [--prepublication-review]
  node present.mjs align   [--html index.html] --align <installed-aligner>
                           [--device auto|cpu|gpu] [--audio-dir audio]
  node present.mjs publish [--html index.html] [--voice <engine:voice>]
                           [--fallback-voice <engine:voice>]
                           [--title T] [--slug S] [--visibility unlisted|public|private]
                           [--presentation-id ID] [--handle H]
                           [--org SLUG] [--group ID]
                           [--context context.md] [--design design.md]
                           [--description description.txt]
                           [--made-with "Model Name"] [--delivery fac_…/job-…]
                           [--engine E] [--align A|none] [--speed 1.0] [--match-macos]
                           [--device auto|cpu|gpu] [--audio-dir audio] [--all]
                           [--keep-open] [--best-effort] [--require-audio]
                           [--dry-run] [--profile NAME]
  node present.mjs resume  --presentation ID|WATCH_URL [--dir DIR] [--profile NAME]
  node present.mjs wait    --presentation ID --survey ID [--interval 3] [--timeout 0]
                           [--settle 15]
                           [--profile NAME]
  node present.mjs finish  --presentation ID [--profile NAME]

login asks for a key that can publish and change presentations and Documents
and can't use connected tools. It never replaces a full key saved by
bisque login. The page you approve it on shows this computer's name, to
change or clear before it is sent.

install-voice downloads one exact bisque-voice release, checks it against the
SHA-256 kept in this skill (and Apple's signature on a Mac), and puts it in
~/.bisque/bin. A version that is already as new is left alone.

--voice/--engine fall back to the channel's, then the account's, settings on
bisque.cloud (via /api/me) when omitted; --fallback-voice is used only when
/api/me was read and neither names a voice. If /api/me cannot be read, or the
saved voice is not a local one, a publish with --fallback-voice and no --voice
stops before narrating. Whatever engine that resolves to is installed on first
use.

Pass --voice clone-<id> to choose one of your saved cloned voices for this
publish without changing the default. Other voices keep engine:voice syntax.
Saved cloned voices each keep their own local cache.

publish puts the slides online first, prints the watch URL, and adds each
slide's narration as it is generated. Use it directly, including for translations.
narrate writes local audio and publishes nothing. In a worker (BISQUE_NODE or
BISQUE_DELIVERY), it requires --prepublication-review: pass that only when the
user explicitly requested audio review before publication, not for ordinary
verification. Authoring-only CI without those variables can still narrate for
a later publisher. A later publish in the same voice and speed reuses the audio.

publish prints the account, the visibility and every file before it uploads.
--dry-run prints the same, and the same as JSON on stdout, then stops: it
needs no account and makes no network call.

--made-with credits the models behind the presentation. Pass the model you are
running as ("Claude Opus 5", "GPT-5.4 mini"); the narrating voice is added for
you. Viewers see the list in the watch page's ⋯ menu.

--delivery names the Bisque Factory task this presentation is a result of
(fac_…/job-… or fac_…/wrk_…), and files it under that task's project in your
library; who can watch it does not change. It defaults to $BISQUE_DELIVERY
when publishing as the account in the environment, never under --profile.
--delivery "" sends none.

--description sets the text under the player on the watch page: a line or two
on what it covers, then its sources. Plain text; web URLs become links. Omit it
on a republish to keep the one already there; an empty file clears it.

--keep-open keeps the presentation open after publishing, so later runs can add
slides to it while it is being watched. Re-run publish --keep-open with
--presentation-id ID to append (new sections only, after the existing ones).
wait blocks until the owner presses Continue on a survey (or play on its
slide), then prints the answer; against an older server it returns once a
complete answer has stopped changing for --settle seconds (--timeout 0 waits
indefinitely; an elapsed timeout exits 2). finish ends the session and claims
the version. resume picks up a live presentation from a new
session: it writes the slides published so far into --dir and prints the
answers so far; publish --keep-open from that directory continues it. It takes
the presentation's id, or its watch URL when the first publish stopped before
printing the id.

pull fetches a finished presentation you may republish: index.html as
published, context.md and assets/ into --dir, then the publish that puts an
edit back at the same URL. It takes the id or the watch URL. --version N (or
a watch URL's ?v=N) reads that version exactly, even after a republish, and
fails rather than read another.

--best-effort is for a publish nobody can come back to fix, such as a CI
job's last step. The problems plan reports are published as warnings, in the
result's "warnings" and on stderr, instead of stopping the publish. Leave it
off wherever an author can still fix them.

--require-audio publishes only the narration already in audio/ and narrates
nothing. Any narrated slide without audio for its current text, voice and
speed stops the publish before anything is created, naming the slides. For a
CI job that publishes a folder an earlier job narrated.

align measures existing audio against the original script and updates only
local timing sidecars. It needs matching cached audio from narrate or publish.
It keeps the voice, speed and MP3 bytes, synthesizes nothing and publishes
nothing. MP3 decoding requires ffmpeg; bisque-voice must support align.
A normal publish can carry forward the server's old timings. When publishing
the repair is authorized, rerun the original publish with --all --require-audio,
the same presentation id, voice and speed. This sends the repaired sidecars
and the unchanged recordings; a missing local recording stops the publish.

--all refreshes every slide's audio and timings from matching local recordings,
synthesizing only missing recordings. --require-audio forbids that synthesis.

--org publishes into a company's library on bisque.team (members only by
default); a repo can pin it with {"org": "<slug>"} in .bisque.json.

Credentials: --profile, else BISQUE_API_KEY + BISQUE_USER_ID, else
BISQUE_GITHUB_OIDC=1 in a GitHub Actions job with id-token: write (publishes
to /p/{owner}/{repo}, no Bisque account), else BISQUE_PROFILE / .bisque.json's
"profile", else the single profile in ~/.bisque/config.json.`;

async function main() {
  if (typeof fetch !== "function") {
    fail("needs Node 18+ (global fetch) or bun.");
  }
  const [command, ...argv] = process.argv.slice(2);
  const { flags, rest } = parseFlags(argv);
  switch (command) {
    case "doctor":
      return cmdDoctor(flags);
    case "login":
      return cmdLogin(flags);
    case "install-voice":
      return cmdInstallVoice();
    case "claim-username":
      return cmdClaimUsername(rest, flags);
    case "spec":
      return cmdSpec(flags);
    case "plan":
      return cmdPlan(flags);
    case "pronunciation-report":
      return cmdPronunciationReport(flags);
    case "narrate":
      return cmdNarrate(flags);
    case "align":
      return cmdAlign(flags);
    case "publish":
      return cmdPublish(flags);
    case "resume":
      return cmdResume(flags);
    case "pull":
      return cmdPull(flags);
    case "wait":
      return cmdWait(flags);
    case "finish":
      return cmdFinish(flags);
    default:
      process.stderr.write(USAGE + "\n");
      process.exit(command ? 1 : 0);
  }
}

// Only run when invoked as a program, so the extractor can be imported by a
// test without publishing anything. argv[1] is realpath'd because
// import.meta.url is already resolved — invoking through a symlinked skill
// directory (~/.claude/skills/present → a repo checkout) must still
// count as direct invocation, not silently do nothing.
const invokedDirectly =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return (
        import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
      );
    } catch {
      return false;
    }
  })();

if (invokedDirectly) {
  main().catch((error) => {
    if (error instanceof ConfigError) fail(error.message);
    if (error instanceof ApiError) {
      fail(
        `${error.status} ${error.code}: ${error.message}` +
          (error.code === "USERNAME_REQUIRED"
            ? "\nClaim one:  node present.mjs claim-username <handle>"
            : ""),
      );
    }
    fail(error?.stack ?? String(error));
  });
}
