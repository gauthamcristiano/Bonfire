import {initializeApp} from 'firebase/app';
import {getAuth,GoogleAuthProvider,signInWithPopup,signInWithRedirect,onAuthStateChanged,signOut,reauthenticateWithPopup,deleteUser} from 'firebase/auth';
import {getFirestore,doc,getDoc,setDoc,deleteDoc,updateDoc,addDoc,collection,query,where,orderBy,limit,limitToLast,onSnapshot,getDocs,runTransaction,writeBatch,arrayUnion,arrayRemove} from 'firebase/firestore';

const cfg=window.BONFIRE_FIREBASE;
const BF={enabled:!!(cfg&&cfg.apiKey)};
window.BF=BF;
const RESERVED=['admin','bonfire','support','help','official','moderator','root','system'];

if(BF.enabled){
  const app=initializeApp(cfg),auth=getAuth(app),db=getFirestore(app);
  let me=null,profile=null;
  const chatId=(a,b)=>[a,b].sort().join('_');
  const genId=()=>{const c='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';const s=n=>Array.from(crypto.getRandomValues(new Uint8Array(n)),x=>c[x%c.length]).join('');return 'BNF-'+s(4)+'-'+s(4)};
  // Invitations stop working after 30 days (the database rules enforce the same limit).
  const INVITE_TTL=30*86400000;
  const rows=s=>s.docs.map(d=>({id:d.id,...d.data()}));

  /* ---------- sign in and profile ---------- */
  BF.onAuth=cb=>onAuthStateChanged(auth,u=>{me=u;if(!u)profile=null;cb(u)});
  BF.signIn=async()=>{
    const p=new GoogleAuthProvider();
    try{await signInWithPopup(auth,p)}
    catch(e){
      if(e&&(e.code==='auth/popup-blocked'||e.code==='auth/operation-not-supported-in-this-environment'))return signInWithRedirect(auth,p);
      throw e;
    }
  };
  BF.signOut=()=>signOut(auth);

  BF.loadProfile=async()=>{
    const ref=doc(db,'users',me.uid),pref=doc(db,'profiles',me.uid),snap=await getDoc(ref);
    if(snap.exists()){
      profile=snap.data();
      const p=await getDoc(pref);
      if(p.exists()){profile.username=p.data().username||'';profile.photo=p.data().photo||''}
      else{await setDoc(pref,{name:profile.name,username:'',photo:'',bondId:profile.bondId});profile.username='';profile.photo=''}
      // Tidy up after older versions: a hidden person must not stay in the directory.
      if(profile.vis!=='everyone')deleteDoc(doc(db,'directory',me.uid)).catch(()=>{});
      return profile;
    }
    const name=(me.displayName||'Friend').slice(0,40);
    for(let i=0;i<6;i++){
      const id=genId();
      const data={name,nameLower:name.toLowerCase(),bondId:id,vis:'nobody',allowed:[]};
      try{
        await runTransaction(db,async tx=>{
          const bref=doc(db,'bondIds',id);
          if((await tx.get(bref)).exists())throw new Error('taken');
          tx.set(bref,{uid:me.uid,name});
          tx.set(ref,data);
          tx.set(pref,{name,username:'',photo:'',bondId:id});
        });
        profile={...data,username:'',photo:''};return profile;
      }catch(e){if(e.message!=='taken')throw e}
    }
    throw new Error('Could not create an ID');
  };

  BF.acceptTerms=async()=>{
    const termsAt=Date.now();
    await updateDoc(doc(db,'users',me.uid),{termsAt});
    profile.termsAt=termsAt;
  };

  BF.updateProfile=async c=>{
    const b=writeBatch(db),pub={};
    if(c.name!==undefined)pub.name=c.name;
    if(c.photo!==undefined)pub.photo=c.photo;
    b.update(doc(db,'profiles',me.uid),pub);
    if(c.name!==undefined){
      const nameLower=c.name.toLowerCase();
      b.update(doc(db,'users',me.uid),{name:c.name,nameLower});
      b.update(doc(db,'bondIds',profile.bondId),{uid:me.uid,name:c.name});
      if(profile.vis==='everyone')b.update(doc(db,'directory',me.uid),{name:c.name,nameLower});
    }
    await b.commit();
    if(c.name!==undefined){profile.name=c.name;profile.nameLower=c.name.toLowerCase()}
    if(c.photo!==undefined)profile.photo=c.photo;
  };

  BF.setUsername=async value=>{
    const u=String(value).trim().toLowerCase().replace(/^@/,'');
    if(!/^[a-z0-9._]{3,20}$/.test(u))throw {code:'invalid'};
    if(RESERVED.indexOf(u)>-1)throw {code:'taken'};
    const old=profile.username;
    if(old===u)return;
    const open=profile.vis==='everyone';
    await runTransaction(db,async tx=>{
      const ref=doc(db,'usernames',u);
      if((await tx.get(ref)).exists())throw {code:'taken'};
      tx.set(ref,{uid:me.uid,open});
      if(old)tx.delete(doc(db,'usernames',old));
      tx.update(doc(db,'profiles',me.uid),{username:u});
      if(open)tx.update(doc(db,'directory',me.uid),{username:u,userLower:u});
    });
    profile.username=u;
  };

  BF.setVisibility=async(vis,allowedUids,friendUids)=>{
    const b=writeBatch(db),u=profile.username||'';
    b.update(doc(db,'users',me.uid),{vis,allowed:allowedUids});
    const dref=doc(db,'directory',me.uid);
    if(vis==='everyone')b.set(dref,{name:profile.name,nameLower:profile.nameLower,bondId:profile.bondId,username:u,userLower:u});else b.delete(dref);
    if(u)b.update(doc(db,'usernames',u),{uid:me.uid,open:vis==='everyone'});
    await b.commit();
    profile.vis=vis;profile.allowed=allowedUids;
    // One write per friend: the rules check each friendship, and one refusal must not undo the rest.
    await Promise.all(friendUids.map(f=>{
      const r=doc(db,'visibleTo',f,'by',me.uid);
      const w=vis==='selected'&&allowedUids.indexOf(f)>-1?setDoc(r,{name:profile.name,bondId:profile.bondId,username:u}):deleteDoc(r);
      return w.catch(()=>{});
    }));
  };

  /* ---------- finding people ---------- */
  BF.lookup=async value=>{
    const q=String(value||'').trim();
    if(/^BNF-/i.test(q)){const code=q.toUpperCase(),s=await getDoc(doc(db,'bondIds',code));return s.exists()?{...s.data(),code}:null}
    const u=q.replace(/^@/,'').toLowerCase();
    let s;try{s=await getDoc(doc(db,'usernames',u))}catch(e){return null}
    if(!s.exists()||!s.data().open)return null;
    let p;try{p=await getDoc(doc(db,'profiles',s.data().uid))}catch(e){return null}
    return {uid:s.data().uid,name:p.exists()?p.data().name:u};
  };

  BF.search=async value=>{
    const q=String(value||'').trim().toLowerCase().replace(/^@/,'');
    if(q.length<2)return [];
    const out=[];
    const add=(uid,x)=>{if(uid!==me.uid&&!out.some(o=>o.uid===uid))out.push({uid,...x})};
    for(const field of ['nameLower','userLower']){
      const s=await getDocs(query(collection(db,'directory'),where(field,'>=',q),where(field,'<',q+'\uf8ff'),limit(10)));
      s.forEach(d=>add(d.id,d.data()));
    }
    const v=await getDocs(collection(db,'visibleTo',me.uid,'by'));
    v.forEach(d=>{const x=d.data();if(String(x.name).toLowerCase().indexOf(q)===0||String(x.username||'').indexOf(q)===0)add(d.id,x)});
    return out;
  };

  /* ---------- pigeons and chat ---------- */
  BF.sendPigeon=async(target,note)=>{
    const t=await BF.lookup(target);
    if(!t)throw {code:'notfound'};
    if(t.uid===me.uid)throw {code:'self'};
    const ex=await getDoc(doc(db,'chats',chatId(me.uid,t.uid)));
    if(ex.exists())throw {code:'already'};
    // Remember who we wrote to, so account deletion can withdraw the invitation.
    await setDoc(doc(db,'users',me.uid,'sent',t.uid),{at:Date.now()});
    await setDoc(doc(db,'inbox',t.uid,'requests',me.uid),{fromName:profile.name,fromBondId:profile.bondId,note:String(note||'').slice(0,240),at:Date.now(),...(t.code?{toBondId:t.code}:{})});
    return t;
  };

  BF.onProfile=(uid,cb)=>onSnapshot(doc(db,'profiles',uid),s=>cb(s.exists()?s.data():null),()=>{});
  BF.onInbox=cb=>onSnapshot(collection(db,'inbox',me.uid,'requests'),s=>cb(s.docs.map(d=>({uid:d.id,...d.data()})).filter(r=>r.at>Date.now()-INVITE_TTL)),()=>{});
  BF.acceptRequest=async from=>{
    const rref=doc(db,'inbox',me.uid,'requests',from),r=await getDoc(rref);
    if(!r.exists())throw new Error('gone');
    const d=r.data(),members=[me.uid,from].sort();
    // Both sides invited each other: the chat is already there.
    if((await getDoc(doc(db,'chats',chatId(me.uid,from)))).exists()){await deleteDoc(rref);return}
    const b=writeBatch(db);
    b.set(doc(db,'chats',chatId(me.uid,from)),{members,names:{[me.uid]:profile.name,[from]:d.fromName},at:Date.now(),last:null,opening:{from,text:d.note||''}});
    b.delete(rref);
    await b.commit();
  };
  BF.declineRequest=from=>deleteDoc(doc(db,'inbox',me.uid,'requests',from));

  BF.onChats=cb=>onSnapshot(query(collection(db,'chats'),where('members','array-contains',me.uid)),s=>cb(rows(s)),()=>{});
  BF.onMessages=(cid,cb)=>onSnapshot(query(collection(db,'chats',cid,'messages'),orderBy('at'),limitToLast(100)),s=>cb(rows(s)),()=>{});
  BF.sendMessage=async(cid,m)=>{
    const at=Date.now(),text=String(m.text||'').slice(0,2000),kind=m.kind==='letter'?'letter':m.kind==='photo'?'photo':'text';
    await addDoc(collection(db,'chats',cid,'messages'),{from:me.uid,text,kind,at,...(kind==='photo'?{photo:m.photo}:{})});
    await updateDoc(doc(db,'chats',cid),{last:{text:kind==='photo'?'Sent a photo':text.slice(0,80),at,from:me.uid}});
  };

  // "Delete chat" hides older messages for this person only.
  BF.onCleared=cb=>onSnapshot(collection(db,'users',me.uid,'cleared'),s=>{const m={};s.forEach(d=>{m[d.id]=d.data().at});cb(m)},()=>{});
  BF.clearChat=(cid,at)=>setDoc(doc(db,'users',me.uid,'cleared',cid),{at});

  /* ---------- Sparks ---------- */
  BF.createSpark=async c=>{
    const ref=await addDoc(collection(db,'sparks'),{owner:me.uid,ownerName:profile.name,title:String(c.title).slice(0,60),text:String(c.text||'').slice(0,300),photo:c.photo||'',members:[me.uid],at:Date.now(),closed:false});
    for(const m of [...new Set(c.members)].filter(m=>m!==me.uid).slice(0,29)){
      // Refused for anyone who is not a friend or has blocked you.
      try{await updateDoc(ref,{members:arrayUnion(m)})}catch(e){if(e.code!=='permission-denied')throw e}
    }
    return ref.id;
  };
  BF.onSparks=cb=>onSnapshot(query(collection(db,'sparks'),where('members','array-contains',me.uid)),s=>cb(rows(s)),()=>{});
  BF.onContribs=(id,cb)=>onSnapshot(query(collection(db,'sparks',id,'contribs'),orderBy('at')),s=>cb(rows(s)),()=>{});
  BF.addContrib=(id,c)=>addDoc(collection(db,'sparks',id,'contribs'),{by:me.uid,byName:profile.name,type:c.type,text:String(c.text||'').slice(0,400),media:c.media||'',...(c.mkey?{mkey:c.mkey}:{}),at:Date.now()});
  BF.setSparkCover=(id,key)=>updateDoc(doc(db,'sparks',id),{pkey:key});
  BF.closeSpark=id=>updateDoc(doc(db,'sparks',id),{closed:true,closedAt:Date.now()});
  BF.idToken=()=>auth.currentUser.getIdToken();

  /* ---------- trust and safety ---------- */
  BF.onBlocks=cb=>onSnapshot(collection(db,'blocks',me.uid,'list'),s=>{const m={};s.forEach(d=>{m[d.id]=d.data()});cb(m)},()=>{});
  BF.block=async(uid,name)=>{
    const b=writeBatch(db);
    b.set(doc(db,'blocks',me.uid,'list',uid),{name:String(name||'').slice(0,40),at:Date.now()});
    b.delete(doc(db,'inbox',me.uid,'requests',uid));
    b.delete(doc(db,'visibleTo',uid,'by',me.uid));
    await b.commit();
    // Take them out of the Sparks I started.
    const mine=await getDocs(query(collection(db,'sparks'),where('members','array-contains',me.uid)));
    for(const s of mine.docs)if(s.data().owner===me.uid&&s.data().members.indexOf(uid)>-1)await updateDoc(s.ref,{members:arrayRemove(uid)});
  };
  BF.unblock=uid=>deleteDoc(doc(db,'blocks',me.uid,'list',uid));
  BF.report=r=>addDoc(collection(db,'reports'),{by:me.uid,target:String(r.target||''),reason:String(r.reason||'').slice(0,60),detail:String(r.detail||'').slice(0,500),context:r.context||{},at:Date.now()});

  /* ---------- account deletion ---------- */
  BF.deleteAccount=async({progress=()=>{},deleteMedia}={})=>{
    const uid=me.uid;
    progress('Confirming with Google');
    await reauthenticateWithPopup(auth.currentUser,new GoogleAuthProvider());
    const dropMedia=async key=>{if(key&&deleteMedia){const r=await deleteMedia(key);if(r&&!r.ok&&r.status!==404)throw new Error('media')}};

    progress('Removing Sparks');
    const sparks=await getDocs(query(collection(db,'sparks'),where('members','array-contains',uid)));
    for(const s of sparks.docs){
      const mine=s.data().owner===uid;
      const cs=await getDocs(collection(db,'sparks',s.id,'contribs'));
      for(const c of cs.docs){
        if(!mine&&c.data().by!==uid)continue;
        // Media uploaded by others in my Spark may be refused by the media server.
        if(c.data().by===uid)await dropMedia(c.data().mkey);
        await deleteDoc(c.ref);
      }
      if(mine){await dropMedia(s.data().pkey);await deleteDoc(s.ref)}
      else await updateDoc(s.ref,{members:arrayRemove(uid)});
    }

    progress('Removing messages');
    const friends=new Set(profile.allowed||[]);
    const chats=await getDocs(query(collection(db,'chats'),where('members','array-contains',uid)));
    for(const c of chats.docs){
      c.data().members.forEach(m=>{if(m!==uid)friends.add(m)});
      const ms=await getDocs(query(collection(db,'chats',c.id,'messages'),where('from','==',uid)));
      for(const m of ms.docs)await deleteDoc(m.ref);
      const d=c.data();
      // Only my own words are erased from the chat summary.
      await updateDoc(c.ref,{['names.'+uid]:'Deleted user',...(d.last&&d.last.from===uid?{last:null}:{}),...(d.opening&&d.opening.from===uid?{opening:null}:{})});
    }

    progress('Removing invitations and settings');
    const sent=await getDocs(collection(db,'users',uid,'sent'));
    for(const d of sent.docs){await deleteDoc(doc(db,'inbox',d.id,'requests',uid));await deleteDoc(d.ref)}
    for(const f of friends)await deleteDoc(doc(db,'visibleTo',f,'by',uid));
    for(const path of [['inbox',uid,'requests'],['visibleTo',uid,'by'],['blocks',uid,'list'],['users',uid,'cleared']]){
      const s=await getDocs(collection(db,...path));
      for(const d of s.docs)await deleteDoc(d.ref);
    }

    progress('Removing your profile');
    await deleteDoc(doc(db,'feedback',uid));
    const b=writeBatch(db);
    if(profile.username)b.delete(doc(db,'usernames',profile.username));
    b.delete(doc(db,'directory',uid));
    b.delete(doc(db,'bondIds',profile.bondId));
    b.delete(doc(db,'profiles',uid));
    b.delete(doc(db,'users',uid));
    await b.commit();
    await deleteUser(auth.currentUser);
  };

  BF.saveFeedback=data=>setDoc(doc(db,'feedback',me.uid),{...data,uid:me.uid,at:Date.now()});
}
