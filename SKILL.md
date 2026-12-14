---
name: afclip
description: Edit and export video projects with AFClip, or find source media in its Content Library.
---

# AFClip

Use whichever of `af-clip` or `afclip` launches AFClip on this machine. Both accept the commands below from any directory and edit the same project as the desktop app, even with the GUI closed. Apple's `/usr/bin/afclip` is an audio utility. From a checkout, use `npm run afclip --` with the same arguments.

Start with `af-clip inspect "<project-dir>"` for an existing edit or `af-clip create "<project-dir>"` for a new one. When the user wants to watch the cut, run `af-clip preview "<project-dir>"`. This opens a player on their desktop and returns control to the agent. The user can scrub or choose **Open editor** at the current playhead.

Run `af-clip --help` to find a command, then `af-clip help <command>` for its arguments and editing rules. Use `inspect` to look up IDs and revisions and `export` for delivery.

For your own checks, bracket a cut or cue with a short window. Run `af-clip review "<project-dir>" --start 11 --end 14` for the active edit with sound. Use `--no-audio` for picture alone or `--audio-only` for a stereo WAV. The command waits and returns an absolute path in `result.output`.

When Video Understanding is available and uploading the excerpt is appropriate, pass the MP4 path to `get_metadata` once. Reuse its `source_ref` with `video_view`. Start with about 8–12 frames across the excerpt and include audio for dialogue, music or sync. Add the review start to file timestamps. For example, 1.2s here is 12.2s on the timeline. Check fine detail with `af-clip frame "<project-dir>" detail.png --time 12.2 --image-size full --wait`. After an edit, render the same window again and inspect the new file. Rendering alone doesn't verify what you see or hear.

For clip placement, zoom, rotation, fit/fill or opacity, run `af-clip help transform`. It lists units, defaults and an example edit.

When choosing type for a video, follow any existing brand or series style. Otherwise, take a cue from the footage itself. Let titles carry the character of that reference. For dialogue captions, use a cut that reads at phone size and at speaking pace. Carry those choices through the edit.

For the shared Content Library, use `af-lib --help` and `af-lib help <command>`. Use `af-clip help library-import` to bring a library asset into the project.
