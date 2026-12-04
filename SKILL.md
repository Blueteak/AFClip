---
name: afclip
description: Edit and export video projects with AFClip, or find source media in its Content Library.
---

# AFClip

Use `af-clip` from any directory. It edits the same project as the desktop app and works with the GUI closed. From a checkout, `npm run afclip --` can stand in for `af-clip`.

Start with `af-clip inspect "<project-dir>"` for an existing edit or `af-clip create "<project-dir>"` for a new one. To view the timeline, open that folder in AFClip.

Run `af-clip --help` to find a command, then `af-clip help <command>` for its arguments and editing rules. Use `inspect` to look up IDs and revisions, `frame` to check a picture, and `export` to render the video.

For the shared Content Library, use `af-lib --help` and `af-lib help <command>`. Use `af-clip help library-import` to bring a library asset into the project.
