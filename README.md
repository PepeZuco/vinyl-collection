# 💿 Vinyl Collection

A web app for cataloguing my record collection (and my wishlist), with Spotify playlists built from it
and Claude doing the tedious data entry.

**[Live demo →](https://vinyl-collection-zucoloto.up.railway.app/)** (browsing is public; editing needs a password)

![The collection view: records grouped into monthly crates](docs/images/collection.png)

## Features

- **Collection and wishlist:** search, filters, saved views, sorting, grouping into "crates", grid, list, or a box of sleeves you dig through.
- **Add a record from a photo:** snap the cover and Claude identifies it, searching the web when it is not sure and offering a few options when in doubt. Or paste a Spotify link.
- **Spotify playlists from filters:** for example "liked songs from 70s jazz records bought in São Paulo". Each sync adds and removes tracks so the playlist mirrors the collection.
- **Stand-ins:** for records that aren't on Spotify, the app builds a private playlist by searching each track by title and artist.
- **Wishlist from a playlist:** Claude names each song's studio album, and MusicBrainz confirms a vinyl pressing exists.
- **Timeline and statistics:** purchase history, places bought, ratings and a world map of pressings.
- **A guided tour** for first-time visitors and a phone-friendly layout. On a phone, the cover tilts with the gyroscope.

## How it's built

| | |
|---|---|
| Backend | Python, Flask, Flask-SQLAlchemy, SQLite, gunicorn |
| Frontend | Server-rendered template plus vanilla JavaScript modules, no framework |
| Integrations | Claude API (photo scan, tracklists), Spotify Web API (OAuth, playlist sync), MusicBrainz |
| Hosting | Railway, with the database on a persistent volume |
| Tests | pytest plus JavaScript module tests (100+ test files) |

Some engineering decisions:

- **Safe daily backups:** they use SQLite's online backup API rather than a file copy, so a snapshot never captures a half-written transaction. Each one is written to a temporary name and then renamed, and the last 5 are kept.
- **No restore button, on purpose:** restoring is a manual server step, so the live collection can't be overwritten by accident.
- **Every Claude call's cost is recorded** in a spend ledger.
- **Keys stay on the server:** a missing key gives a clear error on that one feature, and manual entry keeps working.
- **Privacy-friendly analytics:** Umami, with no cookies, records only what visitors click.

## Run locally

```bash
pip install -r requirements-dev.txt
python app.py          # http://127.0.0.1:5000
python -m pytest
```

The full operations guide (environment variables, Railway deploy, Spotify setup, backups, genre migration,
analytics events) is in Portuguese in [docs/operations.pt-BR.md](docs/operations.pt-BR.md).

## History

This is the second version. The first was a Streamlit app. This one is a full rewrite in Flask, started in June 2026.

---

Made by [João Pedro Longo Zucoloto](https://www.linkedin.com/in/jo%C3%A3o-pedro-longo-zucoloto-169638182/).
