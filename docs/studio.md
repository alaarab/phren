# Studio: make something from the phone

The Hook can offer the phone a program that runs on this computer, such as one
that makes videos. You type what you want, choose from the options the computer
lists, follow the progress and watch the result. It is off until you write a
configuration on the computer, and only a paired phone can use it.

## Set it up

Write `~/.local/share/phren/bridge/studio.json`, then `chmod 600` it and check
it with `phren studio`:

```json
{
  "version": 1,
  "jobs": "/home/sample/maker/jobs",
  "output": "/home/sample/maker/output",
  "choices": [{
    "id": "video", "name": "Video", "private": true, "image": "optional",
    "command": ["/usr/bin/python3", "/home/sample/maker/make.py"],
    "fixed": { "size": "832x480" },
    "seconds": { "min": 2, "max": 300, "default": 5 },
    "options": [{
      "id": "speed", "name": "Speed", "default": "quick",
      "values": [
        { "id": "quick", "name": "Quick", "request": { "model": "small" } },
        { "id": "fine", "name": "Fine", "request": { "model": "large" } }
      ]
    }]
  }]
}
```

The phone sees ids and names only. The command, the folders, `fixed` and what a
value puts in the `request` never leave the computer. `fixed` wins over a value.
`seconds` may have `perPart`, the least each part of a description with several needs.
`image` is `none`, `optional` or `required`; `private` asks the app to keep the
result out of Photos, backups and previews.

The file, `jobs` and `output` must be plain, belong to you and be writable by
you alone (`chmod 700` a folder). Otherwise the studio stays off and
`phren studio` says why; videos that wait are kept until it is valid again.
Removing the file also stops the one being made. Nothing here is synced. Windows is not supported.

## What the program does

- `command --request FILE` makes one job. FILE holds `job`, `prompt`, `then`
  (what follows, a list), `seconds`, `seed`, `image` (a path, if there is one)
  and the fields from `fixed` and the chosen values. The Hook drops its output.
- It keeps `<jobs>/<job>/state.json` up to date, written atomically: `state`
  (`starting`, `waiting`, `making`, `joining`, `done`, `failed`, `cancelled`), and
  where known `piece`, `pieces`, `fraction` (0 to 1 within the piece),
  `actualSeconds`, `waitingFor` (`memory`, `renderer`, `graphics`), and a `code` for a
  failure (`memory`, `disk`, `renderer`, `image`, `model`, `other`). The phone gets
  a fixed sentence for the code; the program's own words are never passed on,
  because they may repeat the description.
  The phone is told that a program is silent after three minutes without a change.
- When done, `output` in that file names the finished video: a plain file below
  the `output` folder, with the job's id in its name, reached without links.
- SIGTERM stops it, within 20 seconds. However it ends, the Hook then
  ends whatever is left of its process group, so it should start nothing that has
  to outlive it.
- Only one of it may work on a job: it locks the job, and a second one exits
  with 75.
- Started again with the same job, it continues where it was, also after
  `cancelled`: a Hook that restarts stops the program and starts it again.
  If the job is already done, it exits 0.
- `command --delete ID` removes everything it kept for a job.
- Exit codes: 0 done, 75 this job is busy (the Hook tries again), 130 stopped,
  anything else failed.

## Routes

Capability `studio: 1`, present only with a valid configuration. Every route is
a `POST` with a JSON body, signed by the phone from the first request
([owner proof](phren-hook.md)), with the job's id in the signed body. A query is
refused. Agents, other computers and scoped keys get 403, the same for a job that
exists and one that does not.

| Route under `/v1/studio/` | Body | Answer |
|---|---|---|
| `choices` | `{}` | `choices` with their options, and `limits` |
| `start` | `job` (a UUID made by the phone), `choice`, `prompt`, `seconds`; optional `then`, `options`, `seed`, `image: {type, data}` | `job`. The same request again answers the same job |
| `jobs` | `{}` | `jobs`, newest first, without descriptions |
| `job` | `job` | `job`, `prompt`, `then`, `seed` |
| `cancel` | `job` | `job` |
| `file` | `job`, `offset`, `length` (at most 4 MiB), `version` | as `/v1/files/range`, without a path |
| `delete` | `job` | `ok` |

A job has `id`, `choice`, `private`, `state`, `seconds`, `options`, `hasImage`,
`createdAt`, `updatedAt`, and where they apply `position` (1 is next), `piece`,
`pieces`, `fraction`, `actualSeconds`, `waitingFor`, `silent`, `reason`, `code`,
`startedAt`, `finishedAt` and `file: {bytes, contentType, version}`. States are the
program's, plus `queued` and `stopping`.

After a Hook restart a phone whose clock is ahead can get one 403 for up to two
seconds; it tries again once before it says anything.

Error codes: `studio-off`, `studio-slow` (the folders do not answer), `studio-owner-only`, `studio-choice`, `studio-option`,
`studio-seconds`, `studio-image`, `studio-disk`, `studio-full` (100 kept),
`studio-queue-full` (5 waiting), `studio-job-exists`, `studio-job`,
`studio-not-done`, `studio-running`, `studio-delete`.

One job runs at a time. The description is kept in private files under
`<bridge>/studio/jobs/<id>/` until the job is deleted. It is never in process
arguments, logs, the list or a notification. The studio sends no notifications.
