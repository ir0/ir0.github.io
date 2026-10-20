#!/usr/bin/env node
// Syncs publications and teasers from the Gradient Spaces site (data.js) into index.html.
//
//   node scripts/sync-publications.mjs            # apply changes
//   node scripts/sync-publications.mjs --dry-run  # only report what would change
//   node scripts/sync-publications.mjs --data /path/to/data.js
//
// - Adds publications that are in data.js but missing from index.html, in data.js order.
// - Creates or refreshes teasers in files/images/teasers/ whenever a source image is new or
//   its contents changed (tracked by hash in manifest.json), and removes teasers no longer used.
//   Still images become 600px WebP; GIF/video teasers become small looping MP4s with a WebP poster.
// - Adds, swaps, or removes each card's teaser so it matches data.js.
// - Reports (but does not change) author/venue differences on existing cards, since those
//   are often edited by hand here (e.g. award labels).
//
// Requires cwebp and ffmpeg (brew install webp ffmpeg).

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX = path.join(ROOT, 'index.html');
const TEASER_DIR = path.join(ROOT, 'files/images/teasers');
const TEASER_URL = 'files/images/teasers';
const MANIFEST = path.join(TEASER_DIR, 'manifest.json');
// Bump when the conversion settings below change, so every teaser is regenerated.
const RECIPE = 'v1:webp600q80;mp4-480w-15fps-crf28';
const VIDEO_EXTS = new Set(['.gif', '.mp4', '.webm', '.mov']);
const MEDIA_CLASS = 'mb-4 aspect-[4/3] w-full rounded-2xl border border-red-100 object-contain sm:mb-0 sm:w-48 sm:shrink-0';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const dataArg = args.indexOf('--data');
const DATA = dataArg >= 0 ? path.resolve(args[dataArg + 1]) : path.resolve(ROOT, '../gradientspaces/data.js');

const log = { added: [], media: [], built: [], removed: [], diffs: [] };

// ---------- data.js ----------

const context = { window: {} };
vm.runInNewContext(fs.readFileSync(DATA, 'utf8'), context);
const publications = context.window.siteData.publications;
const dataDir = path.dirname(DATA);

const normTitle = (s) => decodeEntities(s).replace(/[‐‑–—]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();
// Loose comparison for authors/venues: ignores tags, accents, punctuation, "and", and page markers.
const normLoose = (s) => decodeEntities(s.replace(/<[^>]+>/g, ''))
  .normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/\b(and|p)\b/g, '').replace(/[^a-z0-9]/g, '');

function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---------- teasers ----------

function requireTool(name) {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
  } catch {
    console.error(`Missing ${name}. Install it with: brew install ${name === 'cwebp' ? 'webp' : name}`);
    process.exit(1);
  }
}

function teaserFor(pub) {
  if (!pub.image) return null;
  const source = path.join(dataDir, pub.image);
  if (!fs.existsSync(source)) {
    console.warn(`Warning: image not found for "${pub.title}": ${pub.image}`);
    return null;
  }
  const ext = path.extname(source).toLowerCase();
  const stem = path.basename(source, path.extname(source));
  return { source, stem, kind: VIDEO_EXTS.has(ext) ? 'video' : 'image' };
}

function teaserFiles(stem, kind) {
  return kind === 'video' ? [`${stem}.mp4`, `${stem}.webp`] : [`${stem}.webp`];
}

function buildTeaser({ source, stem, kind }) {
  const webp = path.join(TEASER_DIR, `${stem}.webp`);
  if (kind === 'image') {
    execFileSync('cwebp', ['-quiet', '-q', '80', '-resize', '600', '0', source, '-o', webp]);
    return;
  }
  const mp4 = path.join(TEASER_DIR, `${stem}.mp4`);
  const poster = path.join(TEASER_DIR, `${stem}.poster.png`);
  execFileSync('ffmpeg', [
    '-y', '-v', 'error', '-i', source, '-an',
    '-vf', "fps=15,scale='min(480,iw)':-2:flags=lanczos",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '28', '-preset', 'slow', '-movflags', '+faststart',
    mp4,
  ]);
  // The thumbnail filter picks a representative frame, avoiding blank or faded-in first frames.
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', mp4, '-vf', 'thumbnail', '-frames:v', '1', poster]);
  execFileSync('cwebp', ['-quiet', '-q', '80', '-resize', '600', '0', poster, '-o', webp]);
  fs.rmSync(poster);
}

function syncTeasers() {
  const manifest = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) : {};
  const wanted = new Map();
  for (const pub of publications) {
    const teaser = teaserFor(pub);
    if (teaser) wanted.set(teaser.stem, teaser);
  }

  if (!dryRun) {
    fs.mkdirSync(TEASER_DIR, { recursive: true });
    requireTool('cwebp');
    if ([...wanted.values()].some((t) => t.kind === 'video')) requireTool('ffmpeg');
  }

  for (const [stem, teaser] of wanted) {
    const hash = crypto.createHash('sha256').update(RECIPE).update(fs.readFileSync(teaser.source)).digest('hex');
    const outputs = teaserFiles(stem, teaser.kind);
    const current = manifest[stem];
    if (current?.hash === hash && outputs.every((f) => fs.existsSync(path.join(TEASER_DIR, f)))) continue;

    log.built.push(`${path.relative(dataDir, teaser.source)} -> ${outputs.join(', ')}${current ? ' (updated)' : ''}`);
    if (dryRun) continue;
    if (current) teaserFiles(stem, current.kind).forEach((f) => fs.rmSync(path.join(TEASER_DIR, f), { force: true }));
    buildTeaser(teaser);
    manifest[stem] = { source: path.relative(dataDir, teaser.source), kind: teaser.kind, hash };
  }

  for (const [stem, entry] of Object.entries(manifest)) {
    if (wanted.has(stem)) continue;
    log.removed.push(teaserFiles(stem, entry.kind).join(', '));
    if (dryRun) continue;
    teaserFiles(stem, entry.kind).forEach((f) => fs.rmSync(path.join(TEASER_DIR, f), { force: true }));
    delete manifest[stem];
  }

  if (!dryRun) fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
}

// ---------- index.html ----------

function mediaMarkup(teaser) {
  if (!teaser) return '';
  const base = `${TEASER_URL}/${teaser.stem}`;
  if (teaser.kind === 'video') {
    return `<video src="${base}.mp4" poster="${base}.webp" muted loop playsinline preload="none" aria-hidden="true" class="publication-teaser ${MEDIA_CLASS}"></video>`;
  }
  return `<img src="${base}.webp" alt="" loading="lazy" decoding="async" class="publication-teaser ${MEDIA_CLASS}" />`;
}

function cardContent(pub) {
  const authors = escapeHtml(pub.authors).replace(/Iro Armeni/g, '<strong>Iro Armeni</strong>');
  const venue = [pub.venue, pub.year].filter(Boolean).map(escapeHtml).join(' ');
  const award = pub.award ? ` <i>[${escapeHtml(pub.award)}]</i>` : '';
  const lines = [
    `<h3 class="text-xl font-semibold text-ink">${escapeHtml(pub.title)}</h3>`,
    `<p class="text-sm text-slate-600">${authors}</p>`,
    `<p class="text-sm text-slate-600">${venue}${award}</p>`,
  ];
  if (pub.links?.length) {
    const links = pub.links.map((l) => `<a href="${escapeHtml(l.url)}">${escapeHtml(l.label)}</a>`).join('');
    lines.push(`<div class="mt-3 flex flex-wrap gap-4 text-sm">${links}</div>`);
  }
  return lines.join('\n');
}

function dedent(text) {
  const lines = text.replace(/^\s*\n|\n\s*$/g, '').split('\n');
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^[ \t]*/)[0].length));
  return lines.map((l) => l.slice(indent).trimEnd()).join('\n');
}

function indentBlock(text, indent) {
  return text.split('\n').map((l) => (l ? indent + l : l)).join('\n');
}

function renderArticle(indent, content, media) {
  if (!media) {
    return `${indent}<article class="rounded-[2rem] bg-white p-6 shadow-soft">\n${indentBlock(content, `${indent}  `)}\n${indent}</article>`;
  }
  return [
    `${indent}<article class="rounded-[2rem] bg-white p-6 shadow-soft sm:flex sm:items-start sm:gap-6">`,
    `${indent}  ${media}`,
    `${indent}  <div class="min-w-0">`,
    indentBlock(content, `${indent}    `),
    `${indent}  </div>`,
    `${indent}</article>`,
  ].join('\n');
}

// Splits an existing card into its current media element and its text content.
function parseArticle(inner) {
  const mediaMatch = inner.match(/<img[^>]*teasers\/[^>]*>|<video[^>]*teasers\/[\s\S]*?<\/video>/);
  let body = mediaMatch ? inner.replace(mediaMatch[0], '') : inner;
  const wrapper = body.match(/<div class="min-w-0">([\s\S]*)<\/div>\s*$/);
  if (wrapper) body = wrapper[1];
  return { media: mediaMatch ? mediaMatch[0] : '', content: dedent(body) };
}

function syncIndex() {
  const html = fs.readFileSync(INDEX, 'utf8');
  const start = html.indexOf('id="publications"');
  const end = html.indexOf('id="chapters"');
  if (start < 0 || end < 0) throw new Error('Could not find the publications section in index.html');
  const section = html.slice(start, end);

  // Tokenize the section into text and article pieces so cards can be rewritten or inserted.
  const pieces = [];
  const articlePattern = /([ \t]*)<article class="[^"]*">([\s\S]*?)<\/article>/g;
  let last = 0;
  for (const match of section.matchAll(articlePattern)) {
    pieces.push({ text: section.slice(last, match.index) });
    const title = match[2].match(/<h3[^>]*>([\s\S]*?)<\/h3>/)?.[1] ?? '';
    pieces.push({ article: true, raw: match[0], indent: match[1], inner: match[2], title: normTitle(title), before: [], after: [] });
    last = match.index + match[0].length;
  }
  pieces.push({ text: section.slice(last) });

  const articles = pieces.filter((p) => p.article);
  const byTitle = new Map(articles.map((a) => [a.title, a]));

  publications.forEach((pub, i) => {
    const teaser = teaserFor(pub);
    const media = mediaMarkup(teaser);
    const existing = byTitle.get(normTitle(pub.title));

    if (existing) {
      const { media: currentMedia, content } = parseArticle(existing.inner);
      if (currentMedia.trim() !== media) {
        existing.raw = renderArticle(existing.indent, content, media);
        log.media.push(`${pub.title}: ${media ? (currentMedia ? 'teaser updated' : 'teaser added') : 'teaser removed'}`);
      }
      const htmlLines = [...content.matchAll(/<p class="text-sm text-slate-600">([\s\S]*?)<\/p>/g)].map((m) => m[1]);
      const htmlVenue = (htmlLines[1] ?? '').replace(/<i>[\s\S]*?<\/i>/g, '');
      if (htmlLines[0] && normLoose(htmlLines[0]) !== normLoose(pub.authors)) log.diffs.push(`${pub.title}\n    authors here:    ${decodeEntities(htmlLines[0].replace(/<[^>]+>/g, ''))}\n    authors data.js: ${pub.authors}`);
      if (normLoose(htmlVenue) !== normLoose(`${pub.venue ?? ''} ${pub.year ?? ''}`)) log.diffs.push(`${pub.title}\n    venue here:    ${decodeEntities(htmlVenue.trim())}\n    venue data.js: ${pub.venue} ${pub.year}`);
      return;
    }

    // New publication: place it before the next data.js entry that is already on the page.
    const anchor = publications.slice(i + 1).map((p) => byTitle.get(normTitle(p.title))).find(Boolean);
    const target = anchor ?? articles[articles.length - 1];
    const card = renderArticle(target.indent, cardContent(pub), media);
    (anchor ? target.before : target.after).push(card);
    log.added.push(`${pub.title} (${pub.venue} ${pub.year})`);
  });

  const newSection = pieces.map((p) => {
    if (!p.article) return p.text;
    const before = p.before.map((card) => `${card}\n\n`).join('');
    const after = p.after.map((card) => `\n\n${card}`).join('');
    return `${before}${p.raw}${after}`;
  }).join('');

  if (!dryRun && newSection !== section) fs.writeFileSync(INDEX, html.slice(0, start) + newSection + html.slice(end));
}

// ---------- run ----------

syncTeasers();
syncIndex();

const report = (heading, items) => {
  if (!items.length) return;
  console.log(`\n${heading} (${items.length})`);
  items.forEach((item) => console.log(`  - ${item}`));
};
console.log(dryRun ? 'Dry run: no files were changed.' : 'Sync complete.');
report('New publications added to index.html', log.added);
report('Teasers built', log.built);
report('Teasers removed (no longer in data.js)', log.removed);
report('Card teasers changed', log.media);
report('Differences to review by hand (not changed)', log.diffs);
if (!Object.values(log).some((items) => items.length)) console.log('Everything is already in sync.');
