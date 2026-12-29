### Fixed

- OpenBot no longer closes when a very long Claude chat ends a turn with "Background compaction" on.
  Before, OpenBot loaded the full session file of the chat into memory to prepare the compacted copy.
  A chat with many screenshots could fill the memory and close the app for all agents. Now OpenBot
  copies the file in small parts, so background compaction also works for chats of 1 GB or more. On a
  joined server, the server must also be on the new version.
