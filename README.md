# Gifts module for Yuvomi

Gift lists for a [Yuvomi](https://github.com/ulsklyc/yuvomi) household.

- A list is for a household member (who then cannot see the gift statuses) or for someone outside the household.
- A list is **household** (every member sees it) or **private** (its creator and chosen members only).
- Each gift has: name, price, status (*to give*, *already bought*, *already given*), comment, link and photo.
- **The recipient never sees the statuses**, on household and private lists alike. A list for yourself hides them from you too.
- Only the creator edits a list. Photos accept JPEG, PNG and WebP up to 3 MB.

![Gift lists, as the household sees them](docs/liste-cadeaux.png)

![A list as its creator sees it: statuses are shown to the giver only](docs/detail-cadeaux.png)

## Install

On the machine that runs Yuvomi (Docker or Podman Compose, official repository, HTTPS in front of it):

```sh
curl -fsSLO https://raw.githubusercontent.com/sempixel/yuvomi-gifts/main/install.sh
less install.sh                      # read it first
GIFTS_REPO=sempixel/yuvomi-gifts YUVOMI_DIR=~/yuvomi sh install.sh
```

The script lists what it will do and asks first. It:

- copies the module into Yuvomi's modules folder (an earlier copy is moved to `.gifts-backup/`, outside the modules folder);
- starts the sidecar container `yuvomi-gifts` on `127.0.0.1:3101`, with its data in `gifts-data/` (back it up with your Yuvomi data);
- checks that the sidecar reaches Yuvomi, then prints the reverse-proxy block to add.

It does **not** edit your reverse proxy. Add the printed block (Caddy or Nginx) before the rule that sends everything to Yuvomi, reload, then turn **Gifts** on in Settings → Modules → Active modules.

Options: `GIFTS_YES=1` (no question), `GIFTS_REF` (branch or tag, default `v1.0.1`), `GIFTS_HTTP_PORT` (default `3101`), `GIFTS_DATA_DIR`.

Requirements: Docker with Compose v2 (or sudo for it), `curl`, `tar`. Not for Umbrel, TrueNAS or Unraid templates, which have no modules folder.

**Upload only:** Settings → Modules → Add custom module installs the page but not the sidecar or the proxy route. The page then cannot save anything. Use the script.

Update: run the same command again; the lists are kept.

## How it works

The sidecar keeps no session of its own. For each request it forwards the member's Yuvomi cookie to `GET /api/v1/auth/me` and `/api/v1/family/members` (cached for 5 seconds) and decides from those answers only. Writes need the same origin and Yuvomi's CSRF token. The module's permission (`ext:gifts`, set per member in Yuvomi's roles) is honoured: `none` refuses, `read` is read-only.

Rule, in one place: `api/access.js` (`access()`), covered by `npm test`.

## Limits

- Only the creator edits a list; other members cannot mark a gift bought on your behalf.
- Comments are visible to the recipient of a list. Do not write a spoiler in a comment.
- Rate limiting: all gift requests reach Yuvomi from the sidecar's address, so they share Yuvomi's per-IP budget; the 5-second cache keeps this small for a household.
- Data is not migrated if the schema changes: this is version 1.0.0.

## Develop

```sh
npm test       # Node 22.13+ (uses node:sqlite); no dependencies
```

## License

MIT, see [LICENSE](LICENSE).
