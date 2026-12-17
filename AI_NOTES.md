
# AI notes

## What I used it for

The only AI tool I used was Claude Code (Opus 5.5), running inside VS Code. I had it read the assignment and the simulator, and it suggested the overall architecture. It wrote the first version of the service, the dashboard, the tests, the `README.md`, `DESIGN.md`, the `Dockerfile` and `render.yaml`. It also ran the tests and the simulator on my machine, and set up the git remote and commits.

I did the rest. I created the GitHub repo and the Render service, and I set the webhook secret myself, so it never went into the AI session. I ran the simulator against the live deployment, and all 10 checks passed. I went through the technical decisions with the AI one at a time (stack, ingest, state, dashboard, operations), and for each one I either accepted it, pushed back on it or changed it. Nothing was committed or pushed without my say-so.

## Where I overrode it

**Error messages and unknown events.** The AI's validation was strict, which was good, but the `400` messages were too short to be useful. One example was `data.status is not a known status`. If the vendor adds a new status value, whoever gets that error shouldn't have to open our code to work out what went wrong. So I had the message changed to show the value we received and the values we accept.

The AI also threw away unknown event types completely. I didn't want that in production, so now they're saved exactly as received in a separate `unrecognized_events` table. That table never touches the stats, so we still meet the contract's "2xx and ignored" rule. It also means we can replay those events later, once we support them.

**Conflicts that were handled silently.** For calls, the earliest event wins. For agents, the latest one wins. I questioned this at first, because when two events disagree and the system quietly picks one, auditing and debugging get harder. The AI's reasoning held up, though. A call milestone happens only once, but an agent's status keeps changing, and both rules go by the vendor's timestamps. So I kept the rules, but I made conflicts visible. If two different events claim the same milestone, the service now logs an `event.conflict` warning with both event ids.

I also challenged rebuilding state from every event on each read, since that won't scale. We worked out an incremental version together. I chose not to build it yet, because it would mean rewriting the logic that every check depends on. I wrote it up in `DESIGN.md` instead.

## Where it got things wrong

- Its test command, `node --test test/`, didn't work on Windows. I switched it to a file pattern.
- It put a placeholder clone URL in the README. Anyone following the README step by step would have been stuck on the very first command. I fixed it after renaming the repo.
- It wrote a `Dockerfile` without being able to test it, because Docker wasn't running on my machine. Nobody knew the file worked until Render built it.

Chat transcript is attached as 2026-12-16-193040-assignment.txt file.
