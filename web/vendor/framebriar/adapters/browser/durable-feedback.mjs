import {DAY,LIMITS,leaveOutDiagnostics,normalizeReport} from '../../src/protocol.mjs';
import {migrateLegacyOutbox} from './migration.mjs';
import {OfflineQueue} from './queue.mjs';
import {sendPreparedFeedback} from './submit-feedback.mjs';

// Report diagnostics: call captureDiagnostics() when the composer opens and put the result on the
// capture context as `diagnostics` (docs/feedback-diagnostics-v1.md).
export {captureDiagnostics,leaveOutDiagnostics,normalizeDiagnostics,DIAGNOSTICS_LIMITS,DIAGNOSTICS_CONTRACT} from '../../src/protocol.mjs';
const digest=async blob=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer())),b=>b.toString(16).padStart(2,'0')).join('');
const cancelled=()=>Object.assign(new DOMException('Local save cancelled','AbortError'),{stage:'pre-commit'});
const terminal=new Set(['conflict','invalid-input','invalid-endpoint','invalid-media','permanent']);
const UNBOUND='unbound';
// How often coming back online may retry reports parked by access-required.
const STATUS_WAIT_MS=1000;
const ACCESS_RETRY_MS=30000;
// The host must supply SILENT access lookup/refresh, never a credential prompt/redemption.
// start() on page mount resumes durable work. stop() aborts delivery but never purges it.
// enrollment: {enrollmentState(), getTokenFor(ref)}, from createPlaytestAccess or loadFeedbackRuntime.
// Each report is bound to the enrollment it was saved under, and only reports bound to the current
// one are sent. Others are held: never sent, never removed, no retries spent and no token taken,
// until the host calls releaseHeldReports() or a clear (docs/general-feedback-v2.md).
export function createDurableFeedback({gameId,buildSha=null,endpoint,enrollment,
  queue,indexedDB=globalThis.indexedDB,legacyBuildShas,now=()=>Date.now(),setTimer=setTimeout,clearTimer=clearTimeout,random=Math.random,
  onChange=()=>{},events=globalThis.window,isOnline=()=>globalThis.navigator?.onLine!==false,
  send=sendPreparedFeedback,onReceipt=()=>{},telemetry}){
  const url=new URL(endpoint);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||
    !/^[a-z0-9-]{1,60}$/.test(gameId)||(buildSha!==null&&!/^[a-f0-9]{7,40}$/.test(buildSha))||typeof enrollment?.enrollmentState!=='function'||typeof enrollment.getTokenFor!=='function')throw Error('Invalid durable feedback configuration');
  const base=url.href.replace(/\/$/,'');
  // Stable game/service scope. Each immutable report retains its original build provenance.
  const scope=`outbox-v2-${encodeURIComponent(base)}-${gameId}`;
  const storage=queue??new OfflineQueue(scope,{now,indexedDB});
  let running=false,timer,inflight,controller,migrating,migrationAbort,clearing=false,generation=0,migration={state:'not-checked'},accessRetry=false,lastAccessRetry=-Infinity;
  const matches=r=>r?.gameId===gameId;
  // null when storage can't say; nothing is sent, bound or released on an unknown enrollment.
  const enrollmentNow=async()=>{try{return await enrollment.enrollmentState();}catch{return null;}};
  // A fenced report (held:true) stays held until released, whatever its binding says.
  const isHeld=(x,ref)=>matches(x.report)&&(x.held===true||(x.code!=='permanent'&&x.enrollmentRef!==ref));
  // Changes with the current enrollment or the set of held reports; can't be reversed to the ref.
  const heldToken=async(label,ref,held)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode([label,ref,...held.map(x=>x.report.id).sort()].join('\n')))),b=>b.toString(16).padStart(2,'0')).join('');
  const releaseTokenFor=(ref,held)=>heldToken('framebriar-release-v1',ref,held);
  // Exists while unenrolled too, when releaseToken is null. Neither works in place of the other.
  const clearTokenFor=(ref,held)=>heldToken('framebriar-clear-v1',ref,held);
  // Release, held-clear and settling run one at a time, so a second release sees the first's result.
  let tail=Promise.resolve(),subscription;
  const serial=fn=>{const work=tail.then(fn);tail=work.catch(()=>{});return work;};
  // Reports from an older SDK can't be told apart: bind them once to the enrollment present now,
  // or persist 'unbound' so a later enrollment can never claim them. Then fence held reports with
  // the permanent code, which older SDKs skip and keep, so a downgrade can't send them under its
  // token. held:true tells this code the difference from a real rejection. Attempts are unchanged.
  // reread: state came from before the queue, and waiting in it can outlast that enrollment. A fence
  // written against an old ref would hold a report saved since. enqueue isn't in this queue, so read
  // the rows first: enqueue checks its ref against this same enrollment before it adds, so any row
  // read here was saved under an enrollment the read after it can see.
  const settle=(given,reread=false)=>given?serial(async()=>{
    const rows=await storage.all();
    const state=reread?await enrollmentNow():given;if(!state)return;
    const legacyRef=state.active&&state.enrollmentRef?state.enrollmentRef:UNBOUND;
    const needed=x=>matches(x.report)&&(x.enrollmentRef===undefined||(x.held===true?x.code!=='permanent':isHeld(x,state.enrollmentRef)));
    for(const row of rows.filter(needed)){
      await storage.patch(row.report.id,old=>{
        // An old writer can overwrite a fence's code. Repair only a row still held now:
        // another tab may have released, cleared or replaced it since all() above.
        if(row.held===true)return matches(old.report)&&old.held===true&&old.code!=='permanent'
          ?{...old,code:'permanent',nextAttemptAt:0}:old;
        if(!needed(old))return old;
        const next={...old,enrollmentRef:old.enrollmentRef??legacyRef};
        return next.held!==true&&isHeld(next,state.enrollmentRef)?{...next,code:'permanent',nextAttemptAt:0,held:true}:next;
      }).catch(()=>{/* retried on the next pass; an unfenced held report still isn't sent here */});
    }
  }).catch(()=>{}):Promise.resolve();
  const safeReceipt=ack=>{try{onReceipt(ack);}catch{/* Host callbacks cannot alter delivery. */}};
  async function schedule(){
    clearTimer(timer);timer=undefined;if(!running)return;
    try{
      const rows=await storage.all(),state=await enrollmentNow();await statusSoon();if(!running||!rows.length)return;
      const retryable=rows.filter(x=>x.code!=='permanent'&&(!state||!isHeld(x,state.enrollmentRef)));if(!retryable.length)return;
      const at=Math.min(...retryable.map(x=>accessRetry&&x.code==='access-required'?lastAccessRetry+ACCESS_RETRY_MS:x.nextAttemptAt||0));
      // Offline scheduling never deletes unsent feedback.
      timer=setTimer(()=>{void wake();},Math.max(isOnline()?1000:60000,at-now()));
    }catch{if(running)timer=setTimer(()=>{void wake();},60000);}
  }
  async function drain(ticket){
    if(!isOnline())return;
    await settle(await enrollmentNow(),true);
    if(!running||ticket!==generation||!isOnline())return;
    const rows=await storage.all();
    // access-required is this client's own guess, so a returning connection overrides it, unlike a
    // deadline from the server or from backoff.
    const retryAccess=accessRetry&&now()-lastAccessRetry>=ACCESS_RETRY_MS;
    if(retryAccess){accessRetry=false;lastAccessRetry=now();}
    for(const item of rows){
      if(!running||ticket!==generation||!isOnline())return;
      if(!matches(item.report)){
        await storage.defer(item.report.id,{attempts:item.attempts||0,code:'permanent',nextAttemptAt:0});
        continue; // A scoped store must never authorize another game.
      }
      if(item.held===true||item.code==='permanent'||((item.nextAttemptAt||0)>now()&&!(retryAccess&&item.code==='access-required')))continue;
      // Before any token. getTokenFor then refuses if the enrollment moved after this check.
      const state=await enrollmentNow();if(!running||ticket!==generation||!isOnline()||!state)return;
      if(item.enrollmentRef!==state.enrollmentRef)continue;
      const abort=new AbortController();controller=abort;
      try{
        const ack=await send({report:item.report,media:item.blob,endpoint:base,getToken:()=>enrollment.getTokenFor(item.enrollmentRef),signal:abort.signal});
        if(!running||ticket!==generation)return;
        // Defense in depth if a host injects a transport for tests/integration.
        if(ack?.id!==item.report.id||ack.gameId!==gameId||!['ready','processed'].includes(ack.status))throw Object.assign(Error(),{code:'invalid-ack'});
        await storage.remove(item.report.id);safeReceipt(Object.freeze({id:ack.id,gameId,status:ack.status}));
      }catch(e){
        if(!running||ticket!==generation)return;
        // The enrollment moved during this attempt: the report is held now. No retry is spent,
        // and nothing is written, so the attempt can't rebind or lose it.
        if((await enrollmentNow())?.enrollmentRef!==item.enrollmentRef)continue;
        const attempts=Math.min(32,(item.attempts||0)+1),code=typeof e?.code==='string'?e.code:'network';
        const backoff=Math.min(300000,2000*2**Math.min(attempts,8))+Math.floor(random()*1000);
        // Access may refresh/reconnect later; never dispose its family or mint new access here.
        const delay=code==='access-required'?300000:Math.max(backoff,e?.retryAfterMs||0,code==='quota'?60000:0);
        await storage.defer(item.report.id,{attempts,code:terminal.has(code)?'permanent':
          ['access-required','quota','network','invalid-ack','unavailable'].includes(code)?code:'network',
          nextAttemptAt:terminal.has(code)?0:now()+Math.min(delay,DAY)});
      }finally{if(controller===abort)controller=undefined;}
    }
  }
  function wake(){
    clearTimer(timer);timer=undefined;if(!running)return Promise.resolve();
    if(inflight)return inflight;
    const ticket=generation;
    const work=drain(ticket).catch(()=>{/* Persistence failure retains work; never claim delivery. */});
    inflight=work.finally(async()=>{if(inflight===result)inflight=undefined;await schedule();});
    const result=inflight;return result;
  }
  const accessBack=()=>{accessRetry=true;void wake();};
  const online=accessBack;
  let view=Object.freeze({items:0,bytes:0,maxItems:LIMITS.queueItems,maxBytes:LIMITS.queueBytes,retention:'until-delivered-or-cleared',state:'checking',heldForEnrollment:0,heldBytes:0,releaseToken:null,clearToken:null});
  const listeners=new Set([onChange]);
  // Runs overlap, and one can read older state yet finish later. Only the latest started publishes.
  // An earlier run waits for that one and resolves with its view, so it can wait as long as that run
  // does. Anything with a result to return uses statusSoon.
  let statusRuns=0,latestStatus;
  function changed(){
    const run=++statusRuns;
    return latestStatus=(async()=>{
      const next=await readView();
      if(run!==statusRuns)return latestStatus;
      view=next;
      for(const fn of listeners)try{fn(view);}catch{}
      return view;
    })();
  }
  // A result that has committed returns after this at most, with whatever view is current. The status
  // run carries on and publishes when it can, so a stalled enrollment read can't hold the result back.
  // The timer stays referenced: it's short and cleared when done, and with nothing else alive it's what
  // keeps a headless host's process running to get the result.
  function statusSoon(){
    const run=changed();let timeout;
    return Promise.race([run,new Promise(r=>{timeout=setTimeout(()=>r(view),STATUS_WAIT_MS);})]).finally(()=>clearTimeout(timeout));
  }
  async function readView(){try{
    const state=await enrollmentNow();await settle(state,true);
    const rows=await storage.all(),ref=state?.enrollmentRef??null,held=state?rows.filter(x=>isHeld(x,ref)):null;
    return Object.freeze({items:rows.length,bytes:rows.reduce((n,x)=>n+(x.blob?.size??0),0),maxItems:LIMITS.queueItems,maxBytes:LIMITS.queueBytes,retention:'until-delivered-or-cleared',blocked:rows.filter(x=>x.code==='permanent'&&x.held!==true).length,state:'available',migration,
      heldForEnrollment:held?held.length:view.heldForEnrollment,heldBytes:held?held.reduce((n,x)=>n+(x.blob?.size??0),0):view.heldBytes,
      releaseToken:held?.length&&state.active?await releaseTokenFor(ref,held):null,clearToken:held?.length?await clearTokenFor(ref,held):null});}catch{return Object.freeze({...view,state:'storage-unavailable'});}}
  function stop(){running=false;generation++;subscription?.();subscription=undefined;clearTimer(timer);timer=undefined;events?.removeEventListener('online',online);controller?.abort();controller=undefined;migrationAbort?.abort();}
  // Fence during the change itself, before the new token can be used. A source without this hook,
  // such as loadFeedbackRuntime, falls back to the next status or delivery pass; sending stays gated.
  // 'unbound' for anything still legacy here: it never belonged to the new enrollment.
  enrollment.onEnrollmentChange?.(({enrollmentRef})=>settle({enrollmentRef,active:false}));
  return Object.freeze({
    status:()=>view,subscribe(fn){listeners.add(fn);fn(view);return()=>listeners.delete(fn);},
    // Discards everything, held or not.
    async clear(){stop();clearing=true;try{await migrating?.catch(()=>{});await inflight;await serial(()=>storage.clear());return await statusSoon();}finally{clearing=false;}},
    storage,
    // The only way a held report gets a new enrollment. Pass the releaseToken from the status the
    // user saw: if the enrollment or the held set has changed since, nothing rebinds. Each report
    // rebinds durably or stays held. Rebinding doesn't change report bytes, and delivery follows
    // asynchronously, so released doesn't mean delivered.
    async releaseHeldReports({releaseToken}={}){
      let result;
      try{
        result=await serial(async()=>{
          const state=await enrollment.enrollmentState(),ref=state.enrollmentRef;
          const held=(await storage.all()).filter(x=>isHeld(x,ref));
          if(!state.active||!ref)return {released:0,remaining:held.length,failed:0,code:'not-enrolled'};
          if(!held.length||releaseToken!==await releaseTokenFor(ref,held))return {released:0,remaining:held.length,failed:0,code:'stale-release'};
          let released=0,failed=0,gone=0;
          for(const item of held){
            try{
              // One transaction: the binding and the fence change together or not at all.
              const found=await storage.patch(item.report.id,({held:_fence,code:_code,...row})=>({...row,enrollmentRef:ref,nextAttemptAt:0}));
              if(found)released++;else gone++;
            }catch{failed++;}
          }
          return {released,remaining:held.length-released-gone,failed};
        });
      }catch{return Object.freeze({released:0,remaining:view.heldForEnrollment,failed:0,code:'storage-unavailable'});}
      await statusSoon();
      if(running&&result.released)void wake();
      return Object.freeze(result);
    },
    // Discards held reports only, and only the ones the user confirmed. Pass the clearToken from the
    // status they saw: if the enrollment or the held set has changed since, nothing is removed and
    // status carries the new count and token, so the host can ask again. Removes all or none. Never
    // takes an access token or sends, so it works while unenrolled.
    async clearHeldReports({clearToken}={}){
      let result;
      try{
        result=await serial(async()=>{
          const {enrollmentRef:ref}=await enrollment.enrollmentState();
          const heldNow=async()=>(await storage.all()).filter(x=>isHeld(x,ref));
          const stale=remaining=>({cleared:0,remaining,failed:0,code:'stale-release'});
          const held=await heldNow(),ids=held.map(x=>x.report.id);
          if(!ids.length||clearToken!==await clearTokenFor(ref,held))return stale(ids.length);
          // Hashing can't happen inside a transaction, so the transaction checks the IDs the token
          // named. Another tab can't change the rows between that check and the delete.
          return await storage.removeIfSame(ids,x=>isHeld(x,ref))?{cleared:ids.length,remaining:0,failed:0}:stale((await heldNow()).length);
        });
      }catch{return Object.freeze({cleared:0,remaining:view.heldForEnrollment,failed:0,code:'storage-unavailable'});}
      await statusSoon();
      return Object.freeze(result);
    },
    // includeDiagnostics is the review screen's "Include recent app diagnostics" (default on).
    // enrollmentRef: enrollment.enrollmentState().enrollmentRef, recorded when the composer opened.
    // A different or missing ref saves nothing and rejects with code 'enrollment-changed'. To
    // send, re-open: read the ref again and build a new report with a new ID, trace, timestamp, context and diagnostics. The reviewed note and flattened image may carry over.
    async enqueue({report,media,signal,includeDiagnostics=true,enrollmentRef}){
      if(clearing)throw Object.assign(Error('Local storage is being cleared'),{code:'storage-unavailable',stage:'pre-commit'});
      if(signal?.aborted)throw cancelled();
      let frozen;
      try{frozen=normalizeReport(structuredClone(report));}catch(e){throw Object.assign(e instanceof Error?e:Error('Invalid reviewed feedback'),{code:'invalid-input',stage:'pre-commit'});}
      // The review screen's opt-out wins over the capture taken when the composer opened.
      if(frozen.diagnostics&&!includeDiagnostics)frozen.diagnostics=leaveOutDiagnostics(frozen.diagnostics);
      if(!matches(frozen)||(frozen.media===null?media!==null:!(media instanceof Blob)||media.type!=='image/png'||media.size!==frozen.media.bytes||media.size>LIMITS.media))throw Object.assign(Error('Invalid reviewed feedback'),{code:'invalid-input',stage:'pre-commit'});
      if(frozen.media!==null){
        let hash;
        try{hash=await digest(media);}catch{throw Object.assign(Error('Reviewed feedback media is unavailable'),{code:'storage-unavailable',stage:'pre-commit'});}
        if(frozen.media.sha256!==hash)throw Object.assign(Error('Reviewed feedback hash mismatch'),{code:'invalid-input',stage:'pre-commit'});
      }
      if(signal?.aborted)throw cancelled();
      let state;
      try{state=await enrollment.enrollmentState();}catch{throw Object.assign(Error('Local storage is unavailable'),{code:'storage-unavailable',stage:'pre-commit'});}
      if(typeof enrollmentRef!=='string'||enrollmentRef!==state.enrollmentRef)throw Object.assign(Error('The enrollment changed after this report was prepared'),{code:'enrollment-changed',stage:'pre-commit'});
      if(signal?.aborted)throw cancelled();
      try{await storage.add({report:frozen,blob:media,enrollmentRef},{signal});}catch(error){void changed();throw error;}
      void changed();
      // After the local commit: telemetry marker, consented excerpt, immediate flush.
      try{void telemetry?.feedbackSubmitted?.({reportId:frozen.id,traceId:frozen.traceId,spanId:frozen.spanId,includeDiagnostics})?.catch?.(()=>{});}catch{/* telemetry never affects feedback */}
      // Cancellation after IDB commit cannot discard accepted work or abort its delivery.
      if(running)void wake();
      return Object.freeze({id:frozen.id,gameId,status:'saved-local',sent:false});
    },
    async start(){
      if(clearing)return;if(!running){running=true;generation++;events?.addEventListener('online',online);
        subscription=enrollment.subscribe?.(v=>{if(v?.state==='connected'&&running)accessBack();if(['connected','disconnected','expired','access-required','connection-uncertain','enrollment-response-rejected'].includes(v?.state))void changed();});}
      const ticket=generation;
      if(!queue){
        if(!migrating){const abort=new AbortController();migrationAbort=abort;
          migrating=migrateLegacyOutbox({endpoint:base,gameId,queue:storage,indexedDB,buildShas:legacyBuildShas,signal:abort.signal})
            .then(value=>{migration=value;},()=>{migration={state:'unavailable',sourcePreserved:true};})
            .finally(()=>{migrating=undefined;if(migrationAbort===abort)migrationAbort=undefined;});}
        await migrating;
      }
      if(!running||ticket!==generation)return;return wake();
    },
    // Call after successful access connection; respects persisted retry deadlines.
    resume:wake,
    stop,
  });
}
