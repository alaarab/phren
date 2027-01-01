# Git accounts on a computer

Related to #1276. The CLI package ships [git-hosts.json](../packages/cli/git-hosts.json). The Hook imports it and the desktop serves that package export as `/vendor/git-hosts.json`. Swift and Kotlin can bundle the same file from the public submodule without running JavaScript or connecting to a computer. The keys are host kinds. Marks are local monochrome SVG fragments in a 24 by 24 view box with currentColor stroke and fill. Only render bundled marks. Use the request fields for labels and references, checks for run terminology, and mergeMethods in display order. Each method is a pair of wire value and label. Actions describe support, subject to repository permissions.

## Protocol

Look for `gitAccounts: 1` in capabilities. Without it, use the original pulls and host-token routes and hide account management. A computer without the Git module does not advertise the capability. All account calls are owner POSTs with JSON bodies and no query parameters. They need no pane. The prefix is `/v1/git/accounts/`. Examples abbreviate opaque IDs.

| Suffix | Body | Example reply |
| --- | --- | --- |
| list | `{}` | `{"gitlabDevice":false,"phone":true,"accounts":[{"id":"a1","domain":"gitlab.example","address":"gitlab.example","kind":"gitlab","user":"sam","source":"saved","state":"connected"}]}` |
| add | `{"domain":"gitboy.test","kind":"gitboy","token":"<from password field>"}` | `{"ok":true,"account":{"id":"a2","domain":"gitboy.test","address":"gitboy.test","kind":"gitboy","user":"lee","source":"saved","state":"connected"}}` |
| check | `{"id":"a1"}` | `{"account":{"id":"a1","domain":"gitlab.example","address":"gitlab.example","kind":"gitlab","user":"sam","source":"saved","state":"sign-in-again"}}` |
| remove | `{"id":"a2"}` | `{"ok":true}` |
| host | `{"domain":"code.example","shown":true}` | `{"ok":true,"domain":"code.example","shown":true}` |
| host | `{"domain":"code.example","kind":"later"}` | `{"ok":true,"domain":"code.example","kind":"later"}` |
| phone | `{}` | `{"phone":true}` |
| cancel | `{"press":"<uuid>"}` | `{"ok":true,"cancelled":true}` |
| forget | `{"domain":"gitboy.test"}` | `{"ok":true}` |
| device | `{}` | `{"id":"flow","url":"https://gitlab.com/oauth/device","userCode":"ABCD1234","expires":1800000000000,"interval":5}` |
| poll | `{"id":"flow"}` | `{"state":"pending","interval":10}` |

The domain identifies the remote. The address identifies the exact API authority including a non-default port. Sources are `gh`, `glab`, `environment` and `saved`. States are `connected`, `sign-in-again` and `unreachable`. User can be null when the host has never confirmed a name. Recheck after changing credentials. Remove deletes one saved credential. For an external login, remove disconnects it from this Hook and leaves the CLI and environment alone. To reconnect, post add with `{"kind":"github","domain":"github.com","user":"sam"}` after signing in. For an external account without a local username, omit user when the address has just one external login. Sign in to github.com through `gh auth login` on the computer, then list again. For a self-hosted server or gitlab.com without device sign-in, append the table's token path to the validated HTTPS origin. Never put the token in a URL.

When `PHREN_GITLAB_CLIENT_ID` names Phren's own public GitLab application, list reports gitlabDevice true. Only gitlab.com supports this flow here. Show the user code and open the verification URL. Poll no faster than the interval in seconds, updating it on every pending reply. Stop at expires (Unix milliseconds), refused, expired or connected. Success returns `{"state":"connected","account":{...}}` with the same account shape as add. After approval a pending reply can also mean account verification or saving needs another try. Keep polling the same ID. The Hook retains approval in memory until saved or expired. Restarting the Hook expires pending codes. No browser client receives the device secret or access token.

GitLab's access tokens from this flow last two hours. The Hook keeps the refresh token beside the access token and renews both shortly before they run out, on the next use. The account keeps its ID. When GitLab refuses the renewal the state is `sign-in-again`.

glab is asked only about hosts named in its own configuration, and gets no token from the Hook's environment. `GITLAB_TOKEN` and `GL_TOKEN` belong to gitlab.com or the host in `GITLAB_HOST`. `GH_ENTERPRISE_TOKEN` and `GITHUB_ENTERPRISE_TOKEN` belong to the host in `GH_HOST`. An account added by address uses the API address in `phren.<domain>.api` when the owner set one.

## The phone's yes

A desktop or a terminal cannot prove who pressed, so `add`, `remove`, `forget`, a finished `poll` and both `host-token` routes wait for the paired phone. The Hook writes the card from what it is about to do: the host, its kind and the account's name, never the key. Send `press`, a fresh UUID for each press. The answer is `{"ok":false,"reason":"confirm","confirm":{"title":"Add the GitLab account @sam for gitlab.example"}}` while the phone is asked and `working` once it said yes. A poll says it with `"state":"confirm"`. Send the same body with the same `press` again until another answer comes: it never makes a second card, and the result is kept five minutes for it. Two minutes without an answer end it.

Other reasons are `denied`, `timeout`, `cancelled` (after `cancel` with the press), `changed` (something differs from the card, or another change of the same account took its place) and `no-phone`. Each comes with a `message`, and nothing was done. After the yes the key is checked with the host again. `phone` tells whether a phone is paired, so a page can switch its button off and say what to do. A request that carries the phone's own signature (`X-Phren-Owner-Proof`) needs no card.

`phren bridge git-host set` and `remove` ask the paired phone through the Hook in the same way. Without a paired phone they work on that computer alone and say that no phone confirmed it.

## Requests

`POST /v1/git/pulls` and `GET /v1/projects/:project/git` can return `{"available":false,"reason":"unknown-host","ask":true,"suggested":"gitlab","host":{"domain":"code.example","kind":null}, "pulls":[],"current":null}`. `suggested` is what the server says it is, from one call without a key while the Hook runs. It is absent when the server does not say. Show it as a suggestion: the host counts as GitLab, GitHub or gitboy only after the person chose it. Background refreshes can return ask repeatedly. Only after the page actually shows the question, post host with the domain and shown true. This suppresses further prompts across repositories on that Hook until restart. A background reader must never acknowledge display. Send host with github, gitlab, gitboy or later (Not now) to persist the answer across restarts. Clients can still answer directly without acknowledging. Refresh after a choice. Git commands continue to work. The Hook keeps answers under `<bridge>/git-domains/` because the choice applies across checkouts, including repositories without write access, and Git's host overrides cannot express Not now. Explicit remote and domain git configuration still wins. The domain key for code.example is `phren.code.example.host`.

A successful read can include `"account":{"id":"a1","source":"file","user":"sam"}`. The original source names file, environment and cli are retained here. Issue lists carry the account on each issue and an issue item carries it beside the issue. Keep the ID with the reviewed card. Include `"expectedAccount":"a1"` in the existing write body alongside checkout, remote and head guards. Preserve it through delayed actions. HTTP 409 with code git-account-changed means refresh and require a fresh decision. A read remembers a working account under `<bridge>/git-repositories/` using the hosted repository URL. An earlier client without the ID can use that choice or an unambiguous login.

The private file `<bridge>/git-hosts.json` keeps the first compatible saved entry per domain under hosts. Additional accounts, Enterprise keys and GitLab device credentials live in `<bridge>/git-hosts.json.accounts` so an older writer cannot discard them. Both use mode 0600 and stay outside the synced store. When both files contain the same host kind, address and username, the private .accounts entry wins and the next account change clears the stale copy. Switching back from a browser login to a token keeps that account in .accounts, so older Hooks cannot use it. During removal, .accounts can hold the opaque ID of a stale legacy copy until cleanup. Early inline others move on the next account change. The original file needs no import command.

For legacy GitLab and gitboy logins without a recorded origin, the owner's global `phren.<domain>.api` sets the destination, otherwise the original HTTPS domain does. A port on a checkout URL alone cannot move a legacy credential. Explicitly pinned credentials require the exact saved origin. Reconnect those after changing the API address. Only a credential refusal or denied repository access permits trying the next login. A timeout, rate limit or server failure leaves the repository selection alone.


### Reviews

Comments on lines, approval and a request for changes go out as one review through `/v1/projects/:project/git/review`, after the phone's yes. See the [API reference](api-reference.md).

### Compatibility examples

- `POST /v1/git/pr` with the existing target, expectedRepository, expectedAccount and draft can return `{"ok":true,"url":"https://gitlab.example/team/app/-/merge_requests/7","number":7,"draft":false}` plus host and branch.
- `POST /v1/git/pr/merge` with the same guards and a method can return `{"ok":true,"number":7,"method":"squash","state":"MERGED"}` plus host.
- `POST /v1/issues/comment` with repo, number, body and expectedAccount can return `{"ok":true,"url":"https://gitlab.example/team/app/-/issues/7#note_5"}`. Existing owner proof rules still apply to issue writes.
- `POST /v1/git/host-token` and `POST /v1/projects/:project/git/host-token` keep the same response, for example `{"ok":true,"domain":"gitlab.example","kind":"gitlab","user":"sam"}` plus host. Send expectedHost from apiHost, expectedRepository and token. For disconnect send an empty token and the displayed expectedAccount. The page can use the new accounts routes without having a pane or checkout.
