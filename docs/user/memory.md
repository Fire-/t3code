# Memory

Memory carries what one thread learned to the next: how you like replies, why a decision was made, what was done last week. It is on by default.

## How it works

Memory has two parts.

**Facts** are short lines that agents save when they learn something worth keeping, or when you ask them to: "remember that prices are stored in cents". Each fact is either **global** or belongs to one **project**.

The **timeline** says what was done in a project. When a thread has been quiet for about ten minutes, T3 Code writes one line about the work in it. A thread with only a few new messages since its last line waits a day. As lines add up, older ones are merged into broader summaries, so the timeline stays short however long the project runs. Only work done while memory is set to **Full** gets a line. Subagents, side chats, and workflow steps do not.

A new thread starts with a small note: the global facts, its project's facts, and its project's timeline, with the latest line of up to three other projects. The note is fixed when the thread begins, so something saved later reaches the next thread, not the ones already open. While they work, agents can also search memory and open a timeline line to find the thread behind it.

Subagents and forks share the note of the thread they came from. They can search memory but not save to it.

## See and change what is saved

Open **Settings → Memory**. Choose a project at the top to see only its facts, or stay on **All projects**. There you can add, edit, pin, archive, restore, and delete facts, and open the thread a fact came from.

- **Pinned** facts get into the note first when space is short.
- **Search only** marks a fact the note has no room for. Agents still find it by searching. Pin it, or archive others, to bring it into the note.
- **Preview** shows the exact note a new thread would get.
- **Archived** facts stay out of new notes, but a search can still find them.
- **Timeline** shows the lines of the project you chose, newest first. Open a line to see the two it sums up, down to single threads. You can delete one thread's line, or clear the whole timeline.

## Choose how much is remembered

Set **Agent memory** at the top of **Settings → Memory**. With **All projects** selected it applies everywhere; choose a project first to change only that one.

- **Full** keeps facts and the timeline. This is the default.
- **Facts** keeps facts only. No chat is summarized.
- **Off** turns memory off. New threads get no note, agents cannot save or search, and other projects cannot see this one's facts or timeline.

Changing the setting deletes nothing, and open threads keep the note they started with. Work done while the timeline was off is never summarized, even after you turn it on again.

## Privacy

- Facts and the timeline are stored in T3 Code's database on the environment that runs your threads. Memory does not sync between environments.
- To write the timeline, T3 Code sends parts of your chats to the **Memory model**. By default that is the model that writes thread titles, set in **Settings → Threads → [Text generation model](./text-generation.md)**, and it follows that setting when it changes. To keep summaries on one model, such as a local one, pick it in **Settings → Memory → Memory model**. If the model fails, T3 Code tries it again later instead of sending the chat to another one. While it is turned off or removed, no lines are written. They follow once it is back or you pick another model. Choose **Facts** for projects where that is not acceptable.
- The note goes to whichever provider runs the thread. **What a Claude thread learned can be sent to OpenAI or any other provider you use.** Turn memory off for projects where that is not acceptable.
- Threads shared with a [guest link](./guest-links.md), threads started by a linked environment, and outside MCP clients get no note and no memory tools. Memory results already shown in a thread are visible to guests, like any other tool result.
- Threads shared with a guest link or started by a linked environment are not summarized either.
- T3 Code stops agents from saving text that looks like a password, token, or key, and warns you when you do it yourself. A summary that looks like that is replaced by the thread's title. E-mail addresses in summaries become `[email]`; facts keep them. The check catches common formats only, so do not rely on it.

## Delete what is saved

Deleting a fact also deletes the older versions it replaced. Open threads keep the note they have unless you choose **Remove from open threads too**; those threads then reload once on their next message.

Deleting a thread, or its line in the timeline, removes that line at once. The broader summaries above it are then written again from what is left. Clearing a timeline deletes every line but keeps the threads.

Some copies are out of reach. Droid sessions keep the text they started with, a provider keeps what was already sent to it, and database backups may hold deleted text for a while. If a secret was saved, change the secret.

Facts of a project you removed are no longer used. They stay under **Removed projects** until you delete them.
