# Memory

Memory carries short facts from one thread to the next: how you like replies, why a decision was made, a trap to avoid. It is on by default.

## How it works

Agents save a fact when they learn something worth keeping, or when you ask them to: "remember that prices are stored in cents". Each fact is one short line, and is either **global** or belongs to one **project**.

A new thread starts with a small note holding the global facts and its project's facts. The note is fixed when the thread begins, so a fact saved later reaches the next thread, not the ones already open. Agents can also search memory while they work, including facts the note had no room for.

Subagents and forks share the note of the thread they came from. They can search memory but not save to it.

## See and change what is saved

Open **Settings → Memory**. Choose a project at the top to see only its facts, or stay on **All projects**. There you can add, edit, pin, archive, restore, and delete facts, and open the thread a fact came from.

- **Pinned** facts get into the note first when space is short.
- **Search only** marks a fact the note has no room for. Agents still find it by searching. Pin it, or archive others, to bring it into the note.
- **Preview** shows the exact note a new thread would get.
- **Archived** facts stay out of new notes, but a search can still find them.

## Turn memory off

Use the switch at the top of **Settings → Memory**. With **All projects** selected it applies everywhere; choose a project first to turn off only that one. When memory is off for a project, its new threads get no note, its agents cannot save or search, and other projects cannot see its facts.

Turning memory off deletes nothing, and open threads keep the note they started with.

## Privacy

- Facts are stored in T3 Code's database on the environment that runs your threads. Memory does not sync between environments.
- The note goes to whichever provider runs the thread. **A fact learned in a Claude thread can be sent to OpenAI or any other provider you use.** Turn memory off for projects where that is not acceptable.
- Threads shared with a [guest link](./guest-links.md), threads started by a linked environment, and outside MCP clients get no note and no memory tools. Memory results already shown in a thread are visible to guests, like any other tool result.
- T3 Code stops agents from saving text that looks like a password, token, or key, and warns you when you do it yourself. The check catches common formats only, so do not rely on it.

## Delete a fact

Deleting a fact also deletes the older versions it replaced. Open threads keep the note they have unless you choose **Remove from open threads too**; those threads then reload once on their next message.

Some copies are out of reach. Droid sessions keep the text they started with, a provider keeps what was already sent to it, and database backups may hold deleted text for a while. If a secret was saved, change the secret.

Facts of a project you removed are no longer used. They stay under **Removed projects** until you delete them.
