'use strict';
const reviewButton=document.createElement('button');reviewButton.id='review-artifacts';reviewButton.textContent='Review artifacts';reviewButton.type='button';$('prepare').before(reviewButton);
reviewButton.onclick=()=>reviewArtifacts().catch(e=>say(e.message,true));
async function reviewArtifacts(){
  const a=state.selected;if(!a)return;
  dialog('Review artifacts',`<p>Reusable source evidence. These files are disposable cache entries, not catalog assets or exports.</p><label>Artifact<select id="artifact-type">${a.kind==='video'?'<option value="frame">Inspection frame</option><option value="contact-sheet">Contact sheet</option>':''}<option value="excerpt">Bounded excerpt</option></select></label><div class="filters"><label>Start / frame time, seconds<input id="artifact-start" type="number" min="0" step="0.001" value="${time.toFixed(3)}"></label><label>End, seconds<input id="artifact-end" type="number" min="0" step="0.001" value="${Math.min(a.duration,time+10).toFixed(3)}"></label></div><label>Width<input id="artifact-width" type="number" min="64" max="1920" step="2" value="640"></label><div id="artifact-result"></div>`,async()=>{
    const button=$('dialog-submit');button.disabled=true;
    const r=await api('artifact',{id:a.id,type:$('artifact-type').value,time:Number($('artifact-start').value),start:Number($('artifact-start').value),end:Number($('artifact-end').value),width:Number($('artifact-width').value)});
    // The dialog remains open while its job runs; cancellation uses the normal job API.
    const show=()=>{$('artifact-result').innerHTML=r.artifact.type==='excerpt'?`<video controls src="${r.artifact.url}" style="max-width:100%"></video>`:`<img src="${r.artifact.url}" alt="Generated review artifact" style="max-width:100%">`;const p=document.createElement('p');p.textContent=r.artifact.path;$('artifact-result').append(p);};
    if(r.cacheHit)show();else{
      $('artifact-result').innerHTML='<p>Generating artifact…</p><button type="button" id="artifact-cancel">Cancel generation</button>';
      $('artifact-cancel').onclick=()=>api('cancel',{id:r.jobs[0].id});
      while($('dialog').open){const j=await api('jobs',{id:r.jobs[0].id});if(j.status==='completed'){show();break;}if(['failed','cancelled'].includes(j.status))throw new Error(j.error||'Generation cancelled');await new Promise(r=>setTimeout(r,250));}
    }
    button.disabled=false;
  },'Generate');
  // Override the generic close-on-save handler for this inspection dialog.
  const generation=submitDialog;submitDialog=null;$('dialog-submit').onclick=async e=>{e.preventDefault();try{await generation();}catch(error){$('dialog-submit').disabled=false;say(error.message,true);}};
  $('dialog').addEventListener('close',()=>{$('dialog-submit').onclick=null;},{once:true});
}
