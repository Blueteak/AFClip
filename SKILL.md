---
name: afclip
description: Edit and export video projects with AFClip, or find source media in its Content Library.
---

# AFClip

Use whichever of `af-clip` or `afclip` launches AFClip on this machine. Both accept the commands below from any directory and edit the same project as the desktop app, even with the GUI closed. Apple's `/usr/bin/afclip` is an audio utility. From a checkout, use `npm run afclip --` with the same arguments.

Start with `af-clip inspect "<project-dir>"` for an existing edit or `af-clip create "<project-dir>"` for a new one. When the user wants to watch the cut, run `af-clip preview "<project-dir>"`. This opens a player on their desktop and returns control to the agent. The user can scrub or choose **Open editor** at the current playhead.

Run `af-clip --help` to find a command, then `af-clip help <command>` for its arguments and editing rules. Use `inspect` to look up IDs and revisions, `frame` to check a picture, and `export` to render the video.

For clip placement, zoom, rotation, fit/fill or opacity, run `af-clip help transform`. It lists units, defaults and an example edit.

When choosing type for a video, follow any existing brand or series style. Otherwise, take a cue from the footage itself. Let titles carry the character of that reference. For dialogue captions, use a cut that reads at phone size and at speaking pace. Carry those choices through the edit.

For the shared Content Library, use `af-lib --help` and `af-lib help <command>`. Use `af-clip help library-import` to bring a library asset into the project.
