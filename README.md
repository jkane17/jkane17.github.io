# jkane17.github.io

Source for [jkane17.github.io](https://jkane17.github.io/): Jonathan Kane’s personal site,
with project pages and a Q/KDB+ blog built with [mdBook](https://rust-lang.github.io/mdBook/).

## Getting Started

`build.py` builds the whole site into `_site/`. The deploy workflow and `local_test.sh` both use it.

On a fresh checkout, install the pinned mdBook and Python packages once:

```bash
cargo install mdbook --version "$(cat .mdbook-version)" --locked
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Some Linux distributions also require the `python3-venv` package. The build checks the
mdBook version to keep local output aligned with deployment. Pillow (pinned in
`requirements.txt`) reads article image dimensions and renders link-preview images.

Then preview the site:

```bash
./local_test.sh
```

This builds and validates the site, serves it at http://localhost:8000 and removes `_site/`
on Ctrl+C. It automatically uses `.venv/bin/python` when available, otherwise `python3`, so
no activation is needed.

## Editing the Site

- **Add a page:** create a top-level directory with an `index.html` (e.g. `projects/index.html`). Give it a title, description, canonical link and `og:type`, and include `partials/head.html` for the shared icons, scripts, stylesheet and link-preview tags. It is published automatically. To show it in the navigation, add a link in `partials/nav-items.html`.
- **Nav links:** each link in `partials/nav-items.html` needs `class="nav-link" data-path="/section/"`. The build marks the current page's link as active.
- **Shared markup:** put it in `partials/` and include it with `<!-- @include partials/name.html -->` on its own line. The nav, footer and page head work this way. In `partials/head.html`, the build replaces `{{title}}`, `{{description}}` and `{{canonical}}` with the page’s own values.
- **Assets:** reference files as `/assets/...` in `src`/`href` attributes. The build appends a content hash (`?v=1a2b3c4d`) so browsers always fetch the current version after a deploy.
- **Latest posts:** the build fills the homepage and blog index with the three newest articles from `posts.json`. The list works without JavaScript; rebuild after updating metadata.

## Page Notes

- **QLib modules:** `/qlib/` refreshes its module cards from QLib's public README on each visit using `assets/qlib.js`. The HTML includes a fallback overview for offline use, fetch failures, or disabled JavaScript. The introductory description is maintained locally; the README remains the source for full details.
- **Quill downloads:** `assets/quill.js` refreshes `/quill/` from the public GitHub releases API, selecting the most recently published release including pre-releases. Buttons use that release's assets and licence. The HTML retains version-labelled fallback downloads if JavaScript or GitHub is unavailable; update these periodically. Platform labels are mapped in the script.
- **Quill screenshot:** `assets/quill-query.webp` is a lossless copy of `images/query_process.png` in the public `jkane17/quill-releases` repository. `assets/quill-query.png` is retained for existing external links. Keep the page overview and setup instructions aligned with that repository’s README.
- **Support page:** `/support/` links to Ko-fi for GBP contributions. The shared payment button uses `partials/kofi-link.html`: Ko-fi’s supplied widget (ID `P0V12ATVDZ`) in the site’s purple (`#4f46e5`), with a plain link if JavaScript or the widget is unavailable. This partial holds the widget settings and fallback URL. Visitors select One time or Monthly on Ko-fi; payment settings are managed there. The footer links to `/support/`; About, Quill, QLib, and published articles also use `partials/support-note.html`. Article invitations are inserted after mdBook builds, so they do not appear in its combined print page or indexes.

## Publishing Articles

`src/blog/q/posts.json` is the publication list and source of article metadata.
To publish an article, add its Markdown file under `src/blog/q/src/` and one entry:

```json
{
  "slug": "my_article",
  "title": "My Article",
  "date": "Nov 17, 2026",
  "description": "A short plain-text summary of the article."
}
```

The slug must match the Markdown filename without `.md`. Titles and descriptions
are plain text, not Markdown. Dates use English month abbreviations. The build
sorts newest first; entries on the same date keep their order in the JSON file.
Files not listed remain unpublished drafts.

The `<!-- @posts -->` markers in `introduction.md` and `SUMMARY.md` are filled in a
temporary copy during the build. Keep those markers; edit the surrounding
introduction text as usual. Use `build.py` or `local_test.sh` rather than running
`mdbook build` directly, so metadata generation is included.

### Images, Previews and Maths

- **Cover image:** start the article with one, written as `![Cover Image](./images/my_article.webp "Cover Image")`. The `./images/` prefix is required: other forms, including `<img>` tags, leave the article without a preview image, and the build only reports `(no image)`.
- **Formats:** covers are WebP, about 960px wide to match the text column; charts are lossless WebP. The original C-interface JPEG and chart PNGs are retained for existing external links.
- **Article images:** the build reads local image dimensions and writes `width`/`height` into the generated HTML. The first image loads eagerly; later images use native lazy loading. The print page loads every image eagerly.
- **Blog link previews:** each post gets its own preview tags automatically. The title, description, and publication date come from the book’s `posts.json`; the preview image comes from the post’s first image written as shown above.
- **Maths:** MathJax is removed from pages with no maths outside code.

### Feed and Sitemap

`posts.json` also generates article preview tags, `/feed.xml` (RSS summaries), and
article URLs in `/sitemap.xml`. The sitemap also lists main-site pages and blog
indexes, excluding duplicate and utility pages. `/robots.txt` advertises it;
HTML pages include RSS autodiscovery. Feed and sitemap URLs point to the published
site even when previewed locally.

## Blog Navigation and Themes

The build adds Home and All articles icons to the top-right mdBook toolbar; their markup lives in `partials/blog-nav.html`. The main site's theme carries into articles before rendering: light uses Light, dark uses Navy, and system uses Auto. mdBook's Rust, Coal, and Ayu choices remain available; selecting a blog palette updates the corresponding site mode and preserves that palette on subsequent article visits.

## Validation and Deployment

`local_test.sh` validates the generated site before starting the server. To run the
same checks as CI without starting a server:

```bash
.venv/bin/python -m unittest discover -s tests
.venv/bin/python build.py
.venv/bin/python validate_site.py
```

Validation checks local link and asset targets (including anchors and URLs for the
published hostname), page titles, descriptions, language, main landmarks, primary
headings on main-site pages, duplicate IDs, image alt attributes, unexpanded build
markers, RSS, and sitemap URLs. mdBook's TOC and combined print page have explicit
exceptions for their different structure. External sites are not fetched, and this
is not a substitute for browser or visual accessibility testing.

Pull requests to `main` run the tests, build, and generated-site validation with
read-only repository permissions. Pushes to `main` and manual runs on `main` deploy
only after those checks pass. Pull requests do not upload or deploy Pages artifacts.
The deploy job alone receives Pages write and identity-token permissions.

## Web Analytics

Cloudflare Web Analytics tracks visits to `jkane17.github.io`. To replace the public site token:
In the [Cloudflare dashboard](https://dash.cloudflare.com/), open **Web Analytics**,
add `jkane17.github.io`, and copy the token from the JS snippet under **Manage site**.
Set `cloudflareAnalyticsToken` in `assets/analytics.js` to that token (not an API key),
then deploy the site using the existing workflow.

The build includes analytics on regular pages and generated blog pages. The script
only loads Cloudflare's beacon on `jkane17.github.io`, so local previews do not
record visits. If the site's hostname changes, update that check too. An empty
token disables tracking. Visit the published site after deployment, then check
the Cloudflare Web Analytics dashboard; data may take a few minutes to appear.

## Rebuilding the Highlighter

`src/blog/theme/highlight.js` is a custom build of [highlight.js](https://highlightjs.org/), because it
adds the Q language defined in `src/blog/theme/q.js`. Rebuild it after changing `q.js`:

1. Clone the `highlight.js` project at the commit the current file was built from. Building from
   another commit also brings in its other changes, so update the hash here when upgrading:

    ```bash
    git clone https://github.com/highlightjs/highlight.js.git
    cd highlight.js
    git checkout 5697ae5187
    ```

2. Copy Q language file to `src/languages/`

    ```bash
    cp .../src/blog/theme/q.js ./src/languages/.
    ```

3. Install dependencies:

    ```bash
    npm install
    ```

4. Build with desired languages:

    ```bash
    node tools/build.js -t browser javascript python bash c q
    ```

5. Copy to project:
    ```bash
    cp ./build/highlight.min.js .../src/blog/theme/highlight.js
    ```

## TODO

- Resources page with descriptions and links to my repos etc.
