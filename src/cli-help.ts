const transformHelp=`af-clip params P C --group transform
af-clip param-set P C --group transform fit=fill cropX=0.75 zoom=1.3
cropX/Y are normalized source centers (0..1, default 0.5). zoom >= 1 crops before
output placement. Fill clamps the window to the source. Animate with --ops.
Inspect a visual clip: af-clip inspect <project-dir> --collection clips --id <clip-id>
Read result.items[0].transform. Omitted fields use these defaults:
  x=0, y=0: offset in project pixels from centered placement. Positive moves right/down.
  scale=1: size multiplier, greater than 0. rotation=0: clockwise degrees about the center.
  fit="fit": contain the whole image or video. "fill" covers the frame and crops excess.
  opacity=1: 0 is transparent, 1 is opaque. Clip fades multiply opacity.
Edit with af-clip apply <project-dir> <batch.json>. Copy inspect.result.revisions into batch.preconditions.
For a track in a folder, include its folder revision from inspect as well.
Example batch operation:
  {"op":"put","collection":"clips","value":{"id":"CLIP_ID","transform":{"x":120,"scale":1.25,"fit":"fill"}}}
put replaces transform. Copy fields and curves to keep, or use param-set to patch.
See help animation, effects, recipes, graphics, transitions, audio and limitations.
`;

const REFERENCE=`AFClip command reference. Commands return JSON.

  af-clip create <project-dir> [--name NAME] [--width 1920 --height 1080 --fps 30]
  af-clip collect <project-dir> <new-folder> [--revision N]
  af-clip inspect <project-dir> [--id ID | --collection NAME | --since REVISION]
  af-clip preview <project-dir>
  af-clip review <project-dir> [output.mp4|output.wav] --start SEC (--end SEC | --duration SEC) [--no-audio | --audio-only] [--image-size low|review|high|full] [--verify quick|full] [--wait false]
  af-clip endpoint <project-dir>
  af-clip agent <project-dir> [list|context|providers|settings|create|send|read|respond|stop|settle] [ID] [--text TEXT | --file JSON] [--offset N --limit N]
  af-clip generation-start <project-dir> [clip-id] --type music|sfx|speech --text TEXT [--file TEXT_FILE] [--track ID --start SEC --duration SEC] [--voice ID] [--add-video --refresh-video] [--wait]
  af-clip generation-status <project-dir> [clip-id] [--offset N --limit N]
  af-clip generation-voices <project-dir> [--next-page-token TOKEN]
  af-clip generation-select <project-dir> <clip-id> <take-id>
  af-clip generation-accept <project-dir> <clip-id> [--extend]
  af-clip import <project-dir> <source-file> [--kind video|audio|image|graphic]
  af-clip relink <project-dir> <media-id> <replacement-file> [--revision N]
  af-clip library-import <project-dir> <asset-or-range-id>
  af-clip library-sync|library-status <project-dir>
  af-clip source-inspect <project-dir> <media-id> [--start-frame N --frame-count N]
  af-clip source-frames <project-dir> <media-id> [--start-frame N --frame-count N]
  af-clip source-prepare <project-dir> <media-id> [--wait]
  af-clip source-jobs <project-dir> <media-id>
  af-clip source-cancel <project-dir> <media-id> <job-id>
  af-clip source-waveform <project-dir> <media-id> [--start SEC --duration SEC --bins N]
  af-clip source-insert <project-dir> <media-id> --at SEC [--track ID --selection JSON --preconditions FILE]
  af-clip apply <project-dir> <batch.json>
  af-clip asset-builtin <project-dir> <dissolve|wipe|blur-transition|spin|blur>
  af-clip asset-duplicate <project-dir> <asset-id>
  af-clip params <project-dir> <clip-or-transition-id> [--effect ID | --group transform|timing|audio] [--at SEC|N%,...]
  af-clip param-set <project-dir> <clip-or-transition-id> [--effect ID | --group transform|timing|audio] [name=value ...] [--ops JSON | --file ops.json] [--revision N --media-revision N]
  af-clip text-fields <project-dir> <clip-id>
  af-clip text-set <project-dir> <clip-id> <field-id> --text VALUE [--revision N --media-revision N]
  af-clip text-set <project-dir> <clip-id> <field-id> --file text.txt
  af-clip text-reset <project-dir> <clip-id> <field-id>
  af-clip folders <project-dir>
  af-clip sequences <project-dir>
  af-clip sequence-copy <project-dir> [--name NAME] [--revision N]
  af-clip sequence-select <project-dir> <sequence-id> [--revision N]
  af-clip sequence-rename <project-dir> <sequence-id> --name NAME [--revision N]
  af-clip folder-create <project-dir> --name NAME --tracks ID,ID [--id ID]
  af-clip folder-set <project-dir> <folder-id> [--name NAME --disabled true|false --locked true|false --collapsed true|false]
  af-clip folder-members <project-dir> <folder-id> --tracks ID,ID
  af-clip folder-move <project-dir> <folder-id> [--before TRACK_ID]
  af-clip folder-remove <project-dir> <folder-id>
  af-clip markers <project-dir>
  af-clip marker-add <project-dir> --time SEC --name NAME [--id ID]
  af-clip marker-set <project-dir> <marker-id> [--time SEC] [--name NAME]
  af-clip marker-remove <project-dir> <marker-id>
  af-clip marker-next|marker-previous <project-dir> --time SEC
  af-clip ripple-delete <project-dir> --start SEC --end SEC [--revision N]
  af-clip fade <project-dir> <clip-id> [--in SEC] [--out SEC] [--remove]
  af-clip detach-audio|unlink <project-dir> <clip-id> [--revision N]
  af-clip undo|redo <project-dir>
  af-clip export <project-dir> <output.mp4> [--mode gpu|software] [--start SEC --end SEC] [--verify quick|full] [--wait]
  af-clip frame <project-dir> <output.png> --time SEC [--image-size low|review|high|full] [--mode gpu|software] [--wait]
  af-clip status <project-dir> [job-id]
  af-clip cancel <project-dir> [job-id]
  af-clip close <project-dir>
  af-clip checkpoint <project-dir> --task DESCRIPTION
  af-clip checkpoints <project-dir>
  af-clip restore <project-dir> [checkpoint-id|latest] --confirm discard-later-edits

Edits return changes, removed IDs, reordered collections and changed revisions. inspect returns full state.
--full includes complete edit snapshots and default-valued fields; --pretty indents JSON.
Times accept decimal seconds or exact fractions, e.g. 1001/30000.
Find reusable clips: af-lib search --q TEXT --kind video
Import a result with one command: af-clip library-import <project-dir> <result.items[].id>
Asset IDs import the whole source; range IDs import the saved source selection into the project bin.
The response includes result.media.id for subsequent timeline edits. Import preserves library provenance.
source-inspect returns source monitor data, annotations, frame count, timing, sample rate and selectionContext.
source-insert adds the saved selection on a new track, or --track ID without overwriting overlaps.
For temporary In/Out, pass --selection with selectionContext.revision/sourceId and integer
startSample/endSample for audio or startFrame/endFrame for prepared video. End is exclusive.
Exact boundaries remain in media provenance. Placement and cuts fit the project frame grid.
Agent passes can supply --preconditions FILE containing inspect.result.revisions and --fps from that inspection.
Without explicit preconditions, source-insert reads project revisions immediately before insertion.
Graphics import copies a folder containing index.html into project assets.
Batch: {preconditions:{"clip:ID":1,"track:ID":1,"occupancy:ID":1,"media:ID":1},
 operations:[{op:"put",collection:"clips",value:{id:"ID",volume:0.5}}]}.
Clip volumePoints accepts [{time:{num,den},value:0.25}] in absolute source seconds.
Points use Ease In/Out between gains and multiply clip volume and fades. One point gets implicit
gain-1 anchors at clip edges; two or more hold endpoint values outside their span.
Use [] to clear automation. Inspect returns revision keys. New IDs and missing relationship keys have revision 0.
Put updates supplied fields. Remove uses {op:"remove",collection:"clips",id:"ID"}.
${transformHelp}
Fade: visual clips fade to transparent, revealing lower tracks or black; audio fades from/to silence.
Combined video/audio clips fade both; detach-audio first for independent picture and sound fades.
fade snaps to the nearest frame and leaves an omitted side unchanged; 0 or --remove clears it.
Clip effects: put clips.effects [{id,assetId,params:{},seed,space?}] in list order within each space. Source precedes output (default). Use role "effect" media.
Ripple delete removes [start,end) across all tracks in one undoable edit.
Its apply equivalent is {op:"ripple-delete",start:{num,den},end:{num,den}}
as the only operation, with preconditions.project set to the inspected revision.
Parameters: use --group transform|timing|audio on clips. Omit for HTML content, effects (--effect ID) and transitions. data-text fields are text parameters.
params lists id, type and value. curve points are [at,v,ease?]; at is seconds from the visible clip or transition start.
default appears once overridden. inactiveCurve is a retained curve while the value is constant.
--at evaluates number/color parameters, e.g. --at 0,1.5,50%.
param-set name=value converts by type. --ops takes one operation or an array; all form one undoable edit:
 {param,value} constant, drops curve | {param,reset:true} default | {param,curve:[[at,v,ease?],...]} replace
 {param,add:[at,v,ease?] or a list} add/replace by time | {param,move:AT|{index},to:{at?,v?,ease?}} | {param,delete:AT|{index}|list}
 {param,animate:false,at?} constant from the curve at that time, curve kept inactive | {param,animate:true,at?} restore or start a curve.
at: seconds, a/b, or N% of visible duration. Clip/effect points follow source content: trims hide them, splits keep them,
stretching/speed scales them. An unreachable key during an indefinite freeze shows {source:{num,den}}. Transition points scale with its duration. Values hold outside the first/last point.
ease: linear (default), hold, ease, ease-in, ease-out, ease-in-out, back-in, back-out, back-in-out, or [x1,y1,x2,y2].
Numbers clamp to min/max and round when integer. Colors are #rrggbb or #rrggbbaa and blend in OKLab with separate alpha.
param-set returns revisions and params for edited parameters; --full adds the changed object. Number and color animate.
Folders contain adjacent tracks. folder-members replaces membership; folder-remove ungroups without deleting tracks.
folder-move moves the whole block before a track, or to the end. Track order is bottom-to-top compositing order.
Folder Disable/Lock inherit without replacing individual track flags. Collapse is display-only.
Apply supports put/remove on folders, track.folderId, and {op:"reorder-tracks",trackIds:[all IDs]}.
Reorder requires project and order:tracks revisions; child edits also require their folder revision.
Project changes use {op:"project",value:{name?,fps?,resolution?}} and project revision.
Sequences share media and project settings. Edits and exports use activeSequenceId.
sequence-copy duplicates the active timeline with fresh IDs and selects the copy. Accept generated clips first.
sequence-select and sequence-rename require a sequence ID. Names are unique within a project.
Sequence operations are undoable. apply accepts {op:"sequence-copy",name?},
{op:"sequence-select",id} or {op:"sequence-rename",id,name}, alone with preconditions.project.
Default output omits inactive timeline bodies. inspect --id SEQUENCE_ID --full includes an inactive timeline;
the active timeline remains in the top-level project arrays. sequences lists IDs, names and revisions.
The engine keeps session undo for five idle minutes; close ends that session.
Review waits for a local MP4 of the active sequence with mixed audio. --no-audio omits the track. --audio-only writes stereo WAV with integrated LUFS and true peak in result.loudness (null if unmeasurable).
End is exclusive. Add start to file timestamps for timeline time. Rendering temporarily locks edits.
Read result.output (absolute path, defaults to cache/reviews/). --wait false returns a job for status or cancel.
Video keeps project fps. Longest edge in pixels is low 512, review 768 (default), high 1024 or full project size, without upscaling.
Frame PNGs default to a 768px longest edge; --image-size low caps at 512px, high caps at 1024px, full keeps project resolution. No upscaling.
Export verification defaults to quick container/timestamp checks. --verify full also decodes every output frame.
Render progress is available through status and /v1/events. --wait exits nonzero on failure.
`;

const usage=REFERENCE.split('\n').filter(line=>line.startsWith('  af-clip '));
const section=(from:string,to:string)=>REFERENCE.slice(REFERENCE.indexOf(from),REFERENCE.indexOf(to));
const guides:Record<string,string>={
 transform:transformHelp,
 graphics:`Import a local folder with index.html and asset.json. Editable HTML/CSS, Canvas 2D
and WebGL share window.render({time,progress,width,height,params,inputs,random}).
Example asset.json and index.html for a title
  {"apiVersion":1,"role":"content","name":"Title"}
  <h1 data-text="title" style="color:white">Goal</h1><script>window.render=({progress})=>document.body.style.opacity=Math.min(1,progress*8)</script>
  af-clip import P ./title --kind graphic
  af-clip source-insert P MEDIA --at 0
  af-clip param-set P CLIP title=Replay
Use returned media and clip IDs. Edit the project copy at metadata.authoringPath.
Render deterministically at any time. Bundle dependencies locally. See help effects, animation.
`,
 effects:`Effects process one image. Import a graphic folder with role "effect" or use a built-in.
  af-clip inspect P --collection media
Use the blur media ID, or run af-clip asset-builtin P blur if missing.
Append to the clip's effects array in an apply put, e.g.
  {"op":"put","collection":"clips","value":{"id":"C","effects":[{"id":"soft","assetId":"MEDIA","space":"source","seed":1}]}}
  af-clip apply P batch.json
  af-clip param-set P C --effect soft --ops '{"param":"radius","curve":[[0,0],[1,8]]}'
Default input is the transformed project frame. Add "space":"source" to the effect
instance for the full original before crop. Source effects precede output effects.
Example index.html for either space
  <canvas id="c"></canvas><script>window.render=({inputs,width,height})=>{c.width=width;c.height=height;c.getContext('2d').drawImage(inputs[0],0,0);return c}</script>
Pair with {"apiVersion":1,"role":"effect","name":"Copy"}. See help graphics, transform, apply.
`,
 transitions:`Join adjacent clips A and B on track T. Use this apply operation (default dissolve)
  {"op":"put","collection":"transitions","value":{"id":"cut1","trackId":"T","fromClipId":"A","toClipId":"B","duration":{"num":1,"den":2}}}
Add "transition:cut1":0 to inspect.result.revisions for batch preconditions.
  af-clip apply P batch.json
  af-clip params P cut1
For a custom asset import a graphic with role "transition" and set assetId.
Blend inputs[0] to inputs[1] by progress. Alignment center/start/end keeps the cut.
Audio crossfades by default or set audio to "cut". See help apply, graphics, animation.
`,
 animation:`Address clip transform, timing or audio with --group. Omit for HTML content and
transitions or pass --effect ID. Number and color curves use [local seconds or %,value,ease].
  af-clip param-set P C --group transform --ops '{"param":"scale","curve":[[0,1,"ease-out"],["50%",1.2],["100%",1]]}'
  af-clip params P C --group transform --at '0,50%,100%'
  af-clip param-set P C --group timing --ops '{"param":"rate","curve":[[0,1],["40%",0,"hold"],["55%",0.25],["100%",1]]}'
  af-clip params P C --group timing --at '0,40%,55%,100%'
Read evaluated.sourceSeconds. Rate multiplies base speed. Its integral determines source time. Zero freezes picture
and silences source audio. Duration stays fixed. Trim first for faster ramps.
Other curves follow source time through trims and speed changes. Transition keys use progress.
See help param-set for point edits and easing, help recipes for reframing.
`,
 audio:`Keep speech, music and SFX on separate tracks. Use detach-audio for independent controls.
  af-clip detach-audio P C
  af-clip param-set P AUDIO --group audio lowpass=650 pitch=-3 pan=-0.3 reverb=0.2
  af-clip param-set P MUSIC --group audio --ops '{"param":"gain","curve":[[0,1],[0.3,0.2],[1,0.2],[1.3,1]]}'
  af-clip param-set P AUDIO --group audio mix=voice normalize=-16 threshold=-18 ratio=3
  af-clip param-set P MUSIC --group audio mix=duck delay=0.15 delayMs=200
  af-clip params P AUDIO --group audio
  af-clip review P --audio-only --start 0 --duration 2
Use lowpass for underwater sound, highpass for rumble (Hz). Pitch uses semitones.
Pan spans -1..1. Gain, filters, compressor, reverb and delay accept curves.
All voice clips trigger ducking on duck clips. normal bypasses ducking.
normalize targets source LUFS (-14/-16/-23/off) before effects. Check the mix
in review.result.loudness. See help fade, animation, apply and generation-start.
`,
 recipes:`Landscape to vertical, with a hand-keyed pan and punch-in. Replace MEDIA and C
with result.media.id from import and result.clip.id from source-insert.
  af-clip create P --width 1080 --height 1920 --fps 30
  af-clip import P match.mp4
  af-clip source-insert P MEDIA --at 0
  af-clip param-set P C --group transform fit=fill --ops '[{"param":"cropX","curve":[[0,0.2,"ease-in-out"],["100%",0.8]]},{"param":"zoom","curve":[[0,1],["50%",1.5],["100%",1]]}]'
  af-clip preview P
  af-clip review P --start 0 --duration 2
  af-clip export P final.mp4 --wait
For saved selects use af-lib search --q goal --kind video then af-clip library-import P ID.
For paid SFX on an empty track with a configured ElevenLabs key
  af-clip generation-start P --type sfx --track TRACK --start 0 --duration 1 --text "Crowd cheer" --wait
Accept the take with generation-accept before editing it. Insert on a new track for overlays. Tracks composite bottom to top in array order.
See help graphics, transitions, audio, generation-start, limitations.
`,
 limitations:`Use tagged limited-range BT.709 video and even output dimensions up to 4096 per side.
One track cannot overlap itself. Transitions require adjacent clips. Missing handles
hold video and contribute silence. Ramps sample existing frames. Key tracking manually.
Source-bound keys hold during freezes. Pitch shifts can color transients. Delay and room
tails end at clip boundaries. Normalization needs measurable audio and caps peaks at -1 dBTP.
HTML assets run offline. Heavy effects can skip preview frames. Check an exact excerpt
with af-clip review P --start 0 --duration 1 --image-size full. See help review, recipes.
`
};
export function clipHelp(topic?:string){
 if(!topic)return `af-clip <command> <project-dir> [options]
  Build     create  import  library-import  source-insert  generation-start
  Edit      inspect  apply  param-set  fade  detach-audio  ripple-delete  undo
  Check     preview  frame  review  export  status

af-clip help <command> for usage, or help all for the reference.
Guides    recipes  transform  animation  graphics  effects  transitions  audio  limitations
JSON output. --full includes raw data. --pretty indents.
`;
 if(topic==='all')return REFERENCE+Object.entries(guides).filter(([k])=>k!=='transform').map(([k,v])=>'\n'+k+'\n'+v).join('');
 if(Object.hasOwn(guides,topic))return guides[topic];
 const lines=usage.filter(line=>line.trim().split(' ')[1].split('|').includes(topic));
 if(!lines.length)throw new Error(`Unknown command: ${topic}`);
 let notes='';
 if(topic==='preview')return lines.join('\n')+"\nOpen or refresh this project's compact player and return its process ID. Choose Open editor to edit at the current playhead. Use review for a headless excerpt.\n";
 if(topic==='review')notes=section('Review waits','Frame PNGs');
 if(topic.startsWith('generation-'))notes='Generation uses the ElevenLabs key saved in API settings, including headless CLI calls. New slots require --track, --start and --duration. Existing clip-id generates another take; unspecified settings are reused. One paid request per submission; no automatic retries. Music: 3-600 seconds, SFX: 0.5-30 seconds. Speech requires --voice and literal dialogue. --add-video is Music only; --add-video false clears it. First completed take enters the mix automatically; select switches the mix. Accept creates normal audio and removes alternatives, with session Undo. --extend permits overlong Speech only into empty space. --wait returns final status and exits nonzero on failure. Status defaults to 30 slots, max 100; voices returns up to 100 with nextPageToken.\n';
 if(topic==='agent')notes='Local agent conversations use installed Codex/Claude logins. context returns the last GUI snapshot (receivedAt) and active discussions, not a guaranteed live selection. list returns up to 50 discussion summaries (max 100); nextOffset continues. --full includes transcripts/settings. read ID returns 20 messages (max 100); nextOffset continues. Tool output is summarized to its command; --full retains complete diagnostics. create/send/settings/respond accept --file JSON. create: {provider:codex|claude,anchor:{kind,items:[{kind,id}],trackId?,time?:{num,den}},context:{}}. send: {id,text,context?,images?:[{dataUrl,name}]}. respond: {id,requestId,answer}. settings: {providers:{codex|claude:{executable?,model?,effort?,access?,delivery:steer|queue}}}. Model/thinking/access are copied into new chats; delivery is read for each message. stop interrupts; settle requires idle/stopped and deletes AFClip image copies. All editing still uses the ordinary CLI.\n';
 if(topic==='apply')notes=section('Batch:', 'af-clip params P C')+section('Clip effects:', 'Parameters:')+section('Apply supports','Sequences share')+'Tracks composite bottom to top. Timeline times use the frame grid. Source in may be fractional. See help sequences, fade.\n';
 if(topic==='import')notes='Use a media file or a folder with index.html (--kind graphic). Insert result.media.id with source-insert P MEDIA --at 0. See help library-import.\n';
 if(topic.startsWith('source-'))notes=section('source-inspect returns','Graphics import');
 if(topic.startsWith('folder'))notes=section('Folders contain','Project changes');
 if(topic.startsWith('sequence'))notes=section('Sequences share','The engine keeps');
 if(topic.startsWith('library-'))notes=section('Find reusable clips','source-inspect returns');
 if(['export','frame','status'].includes(topic))notes=section('Export verification','Render progress')+'--wait exits nonzero on failure.\n';
 if(topic==='frame')notes+='Images default to review: 768px longest edge. --image-size low caps at 512px; high caps at 1024px; full keeps project resolution for small text and fine detail. Aspect ratio is preserved, with no upscaling. --full only expands JSON.\n';
 if(topic==='fade')notes=section('Fade:','Clip effects:');
 if(['params','param-set'].includes(topic))notes=section('Parameters:','Folders contain');
 if(topic==='inspect')notes='--id ID or --collection media|tracks|clips|transitions|markers|folders|sequences selects objects. --since REVISION returns changes from retained session history; unavailable history returns HISTORY_UNAVAILABLE. Use --since separately from filters. Inactive sequence timelines require --full; active timeline arrays remain at project level.\n';
 if(topic==='inspect')notes+='For clip position, scale, rotation, fit/fill and opacity, see help transform.\n';
 if(['source-inspect','source-frames'].includes(topic))notes+='Frame windows use --start-frame N --frame-count N (default 120, max 10000). nextFrame continues the exact stored index. --full includes all timestamps.\n';
 if(['import','apply','params','param-set'].includes(topic))notes+='See help graphics, effects, transitions, transform, animation, audio, recipes and limitations.\n';
 return lines.join('\n')+'\n'+notes+'Times accept decimal seconds or fractions. --full includes raw data; --pretty indents.\n';
}
