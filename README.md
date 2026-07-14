# Log Incident Formatter

A single-page tool for turning a raw production log into a clean, pasteable
incident description. Everything — parsing, extraction, and formatting —
happens locally in your browser tab. Nothing is ever sent to a server.

## Files

- `index.html` — page structure
- `styles.css` — styling
- `script.js` — parsing logic and UI wiring
- `test.js` — a Node-based test script covering the parsing logic (optional, not needed to use the tool)

## 1. Open it directly in a browser

No build step, no dependencies. Just open `index.html`:

- Double-click `index.html`, or
- Right-click it and choose "Open with" your browser of choice.

That's it — the app is fully usable from the local file.

## 2. Run it locally with a simple server (optional)

Opening the file directly works fine, but if you'd prefer to serve it over
`http://localhost`, from inside this folder run one of:

```bash
# Python 3
python3 -m http.server 8080

# Node (if you have npx available)
npx serve .
```

Then visit `http://localhost:8080` (or whatever port your tool prints).

## 3. Deploy it as a static site on GitHub Pages

1. Create a new GitHub repository (or use an existing one) and push these
   four files to it.
2. In the repository, go to **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to "Deploy from a branch".
4. Choose the branch (e.g. `main`) and the root folder (`/`), then save.
5. GitHub will publish the site at `https://<your-username>.github.io/<repo-name>/`
   within a minute or two.

No configuration files, build tools, or server-side code are required —
this is a purely static site.

## How parsing works

The pasted log doesn't need to be valid JSON. The parser scans the raw text
line by line looking for `FieldName:value` patterns (with or without a space
after the colon) for most fields, and uses a small brace-matching routine
plus a regex fallback to pull the human-readable `text` value out of the
`Message` object — even when that object is malformed or spans multiple
lines. If a field can't be found, it's shown as `Not found` in the result
and flagged in a warning banner above it (the warning itself is never
included when you copy the result).

## Privacy

- All parsing runs in your browser — the pasted log never leaves the tab.
- No AI API, analytics, or tracking of any kind is used.
- Nothing is written to localStorage, sessionStorage, cookies, or any
  database — refreshing the page clears everything.
- The pasted log is never printed to the browser console.
