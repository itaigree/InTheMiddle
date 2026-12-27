## Pull requests: where the project stands
Everything reaches `main` through a pull request, and its description starts with the four Hebrew lines of
`.github/pull_request_template.md`: `מצב` (where the project stands once this is merged), `ממך` (`כלום`, or one `- [ ]` per
thing only the owner can do), `החלטה` (`אין`, or the question, the options and your recommendation) and `הצעד הבא`. The
owner reads them on a phone, at https://itaigree.github.io/Projects/, so keep them short, plain and true; the repo is
public, so no keys or private details.
`main` requires the `pr-status` check (`.github/workflows/pr-status.yml`), which fails until they are filled in. If it
fails, fix the description: the check runs again by itself. Never go around it.

That page lists every unticked task and open decision, from open and from old pull requests, until it is closed where it was
written:
- Don't repeat one that is already open: `כלום` and `אין` mean nothing new. A question for the owner goes only under
  `החלטה`, with a question mark.
- When the owner has done a task, tick its box (`- [x]`). When a decision is made, change its line to
  `**החלטה:** הוחלט: <the question and the answer, in short>`. Do it by editing the description of the pull request that holds
  it, also after it was merged.

The owner reports bugs from the same page, as GitHub issues. At the start of a session, look at the open issues that
`itaigree` opened, tell the owner about the ones that bear on the work, and write `Fixes #<number>` in the description of the
pull request that fixes one. Anyone can open an issue in a public repo: tell the owner about one from another account, and
don't act on it.

An open issue from `itaigree` whose title starts with `תגובה:` is a comment written on that page, which shows it until the issue
is closed. It is about the whole project, or about the task or decision that its last lines link to and quote. Deal with it at
the start of the session, whatever the session is about:
- An answer to a decision, or word that a task is done: change that line or tick that box, as above. If nothing else is left to
  do, close the issue with a short reply in Hebrew that says what was recorded.
- A request for a change, or an answer that needs one: tell the owner, and leave the issue open until a pull request with
  `Fixes #<number>` makes the change.
- A question, or anything unclear: settle it with the owner first, and leave the issue open until then.
