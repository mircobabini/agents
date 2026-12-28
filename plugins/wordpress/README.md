# WordPress Plugin

Lets each person connect their own WordPress account (username plus an [application password](https://make.wordpress.org/core/2020/11/05/application-passwords-integration-guide/)) for one or more sites, and lets the sessions they start read the site, save drafts, set the details of media they uploaded and, where the site opts in, update the content of published posts as them. No session can change a post's status. The password is stored encrypted and never reaches the session.

## Setup

1. Add `wordpress` to `config/plugins.json` (it is in `config/plugins.example.json`).
2. Copy `config/wordpress.example.json` to `config/wordpress.json` (untracked) and list the sites:

   ```json
   { "sites": [{ "id": "blog", "label": "Example blog", "url": "https://www.example.com", "postTypes": ["posts", "pages"],
                 "taxonomies": ["add-on-category"], "updatePublished": false, "metaAllowlist": [] }] }
   ```

   `id` is lowercase letters, digits and dashes; the connection is `wordpress-<id>` and sessions see it as `AGENTS_WORDPRESS_<ID>_API`. `url` is the site home (https; http only for `localhost`, `*.localhost`, `*.test`, `*.local`), and the REST API is expected at `<url>/wp-json`. `postTypes` are the REST bases sessions may draft in (default `posts` and `pages`; add a custom post type's `rest_base` to allow it). Restart after changing the file.

   - **`taxonomies`**: extra taxonomy REST bases whose terms sessions may read (GET only). `categories` and `tags` are always included.
   - **`updatePublished`**: lets sessions change the content of published posts. It defaults to `false`; a site admin turns it on deliberately for that site (see below).
   - **`metaAllowlist`**: the meta keys sessions may set on published posts. It defaults to empty, which means no meta at all on published posts. Drafts aren't limited by it.
   - Neither list may name a core route such as `users`, `settings`, `comments`, `media` or `batch`, and a base can't be both a post type and a taxonomy.
3. Set `STRANGER_AGENTS_SECRET_KEY`. For sessions, turn on the `sessions.connections` flag (see "Personal connections" in `docs/sessions.md`).

Each person then opens Settings → General → *<label> (WordPress)*, creates an application password in their WordPress profile, and saves it with their username. Saving checks it against `wp/v2/users/me`; **Test connection** shows which WordPress user and roles it signs in as. **Remove** disconnects.

## What sessions may do

Through `$AGENTS_WORDPRESS_<ID>_API` (the site's `/wp-json` root):

- **Read:**
  - `wp/v2/<postType>[/<id>]`
  - `wp/v2/media[/<id>]`
  - `wp/v2/<taxonomy>[/<id>]` (terms of `categories`, `tags` and the site's `taxonomies`)
  - `wp/v2/types`, `wp/v2/taxonomies[/<taxonomy>]`, `wp/v2/search`, `wp/v2/users/me`
  - `wp/v2/users?has_published_posts=<true|post type>`: the people with a byline on the site, in the public `view` context (no `context=edit`), so a session can look up an author id. No other user listing.
- **Create** a post of an allowed type with `POST wp/v2/<postType>`. The body is JSON, and its `status` must be absent, `draft` or `pending`.
- **Change a draft.** `POST|PUT|PATCH wp/v2/<postType>/<id>` on a post that is still `draft`, `pending` or `auto-draft`. The body is JSON, with no `status` (see below).
- **Change a published post.** Only on a site with `updatePublished: true`. `POST|PUT|PATCH wp/v2/<postType>/<id>` on a `publish` post may set only:
  - `title`, `content` and `excerpt` (a string, or `{ "raw": string }`);
  - `featured_media` (a media id). It isn't ownership-checked: any item in the media library can be set, the same as in wp-admin;
  - `date` / `date_gmt`, **now or earlier only**. WordPress turns a published post with a future date into a scheduled one, which takes it off the site, so a future date is refused. The proxy reads the date the way WordPress does: an offset in the string (`Z`, `-05:00`) wins, `date_gmt` is otherwise UTC, and `date` is otherwise in the site's time zone (`gmt_offset` from the REST index). Schedule in WordPress;
  - `author` (see below);
  - the site's taxonomy fields (`categories`, `tags`, `<taxonomy>`: lists of term ids);
  - `meta`, only keys in the site's `metaAllowlist`. Keys that read like core fields, such as `status`, `post_author`, `_slug` or `post_date`, are refused even if listed. WordPress itself also drops keys that aren't registered with `show_in_rest`.
- **Set the author** with `author` on a new post, a draft, or (with `updatePublished`) a published post. It must be the id of a user who already has published posts on the site; the proxy checks with `wp/v2/users?include=<id>&has_published_posts=true`. WordPress also requires the connected account to be able to edit others' posts (editor or above) to set someone else.
- **Upload** an image or PDF: `POST wp/v2/media` with the raw file as the body, its own `Content-Type`, and `Content-Disposition: attachment; filename=...`.
- **Set media details.** `POST|PUT|PATCH wp/v2/media/<id>` with JSON `alt_text`, `title`, `caption` and/or `description`, only on an item this same WordPress account uploaded (the proxy compares the item's `author` with `users/me`). This works on **every** site, including draft-only ones without `updatePublished`. It is a write that #455 didn't allow.

**Status never changes.**
- An update may not carry `status` at all, so no session can publish a draft, unpublish, schedule, make private or trash.
- This is the status-unchanged check. The proxy first asks the site for the post's current status and allows only `draft`/`pending`/`auto-draft`, or `publish` with `updatePublished`.
- Because the write itself carries no status, a post that changes state between that check and the write keeps whatever status it has.
- Scheduled, private and trashed posts can't be changed at all.

**Undo is WordPress revisions.**
- Every update to a published post makes a revision.
- Roll back under *Revisions* in the post editor. Sessions can't read or restore revisions.
- **Keep revisions enabled** on any site with `updatePublished`: `WP_POST_REVISIONS` must not be `false` or `0`. Without revisions there is no undo.

**Before turning on `updatePublished`: choose the meta allowlist.** List the meta a post type exposes over REST with one authenticated GET as an editor, e.g.

```bash
curl -s -u 'you:application password' 'https://<site>/wp-json/wp/v2/<postType>/<id>?context=edit&_fields=meta'
```

Every key in `meta` there is writable by that account in wp-admin terms, typically SEO titles, descriptions and redirects, plus plugin fields. Put only the keys sessions should change into `metaAllowlist`. Leave it empty if they shouldn't change meta on live posts at all.

**Log.**
- Every call is in `connection_proxy_log`: user, session, connection, method, path (which carries the post id) and status. No bodies, query strings or credentials.
- A published-post change also writes `[wordpress] live update <site> <METHOD> wp/v2/<type>/<id> -> <status>` to the server log once the site answered (502 if it couldn't be reached).

There is no Lend step. Once a person connects, the chats they start can use it. Each chat's key stops working after 24 hours or when its session ends; resuming issues a new one.

**Refused:**
- deletes, and any status change;
- a body `id`, and an `author` with no published posts on the site;
- on published posts, a future `date`/`date_gmt`, and every field not listed above: slug, password, sticky, template, comment status, parent, and other taxonomies;
- form or multipart bodies on posts;
- query strings on writes;
- `rest_route`/`_method` in the query or body;
- replacing a media file, editing another person's media, attaching media to a post (`post`);
- term writes;
- revisions and autosaves;
- users other than `me` and the published-authors list, settings, plugins, themes, comments and `batch/v1`;
- every other route.

The account's own WordPress capabilities still apply on top. An Editor can change others' published posts through this; an Author only their own.

Example from a session:

```bash
curl -s -X POST "$AGENTS_WORDPRESS_BLOG_API/wp/v2/posts" \
  -H 'Content-Type: application/json' \
  -d '{"title":"Draft title","content":"<p>Body</p>","status":"draft"}'
```

## Known limits

- **Status-check race.** An edit is allowed after the proxy asks WordPress for the post's status. If someone publishes a draft between that check and the edit, the draft-edit rules apply to a now-published post for that one request: the edit could still set fields a published post would refuse, such as `slug` or `date`. It can never change the status, because an update carries no `status`. Publishing stays a human action in WordPress.
- **Pane keys and `/proc`.** A pane's key (never the password) is passed to herdr as `--env` on a command line, so for a moment it is in `/proc/<pid>/cmdline`. On a server where other unix users can log in, mount `/proc` with `hidepid=2` (e.g. `proc /proc proc defaults,hidepid=2 0 0` in `/etc/fstab`) so they can't read other users' process arguments. The key only works from that machine's loopback, for that person's allowed calls, for at most 24 hours.

