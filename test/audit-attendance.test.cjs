'use strict';
// Attendance preview regressions from the independent audit 2026-11-26 (ATT-1, ATT-2). The producer
// stays inactive in production (no attendancePreview is installed at startup); this tests its code.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {ChannelType}=require('discord.js');
const {createAttendanceSnapshots}=require('../src/attendance-snapshot');
const id=n=>String(100000000000000000n+BigInt(n));
function fx(){let e=0;const snaps=createAttendanceSnapshots({now:()=>1000,newEpoch:()=>'epoch-'+ ++e});
 const guild={id:id(999),shardId:0,available:true,client:{isReady:()=>true},voiceStates:{cache:new Map()},channels:{cache:new Map()},members:{cache:new Map(),fetch(){throw Error('lookup');}}};
 const ch=i=>{const c={id:id(i),guild,viewable:true,type:ChannelType.GuildVoice,name:'c'+i};guild.channels.cache.set(c.id,c);return c;};
 const occupant=(u,c)=>guild.voiceStates.cache.set(id(u),{id:id(u),channelId:id(c),member:{user:{bot:false}}});
 return {snaps,guild,ch,occupant};}

test('ATT-1: only requested channels carry occupancy; session coverage is reported by ID only',()=>{
 const {snaps,guild,ch,occupant}=fx();const p1=ch(1),p2=ch(2),extra=ch(50);occupant(500,2);occupant(501,50);
 const r=snaps.read(guild,{sessionId:'s',logicalSessionId:'l',channels:[p1,p2]},[extra.id]);
 assert.equal(r.status,200);
 assert.deepEqual(r.observation.channels.map(c=>c.channelId),[extra.id]);
 assert.deepEqual(r.observation.sessionChannelIds,[p1.id,p2.id]);
 assert.equal(JSON.stringify(r.observation).includes(id(500)),false,'no occupant of an unrequested party leaks');
});

test('ATT-1: the 25-channel bound applies to the request, not to the union with session parties',()=>{
 const {snaps,guild,ch}=fx();const parties=Array.from({length:12},(_,i)=>ch(i+1));const extras=Array.from({length:25},(_,i)=>ch(i+100).id);
 assert.equal(snaps.read(guild,{sessionId:'s',channels:parties},extras).status,200);
 assert.equal(snaps.read(guild,{sessionId:'s',channels:parties},extras.slice(0,14)).status,200);
});

test('ATT-2: a pending party creation makes the observation retryable instead of silently complete',()=>{
 const {snaps,guild,ch,occupant}=fx();const p1=ch(1),p2=ch(2),pending=ch(3);occupant(600,3);
 const session={sessionId:'s',logicalSessionId:'l',channels:[p1,p2],pendingPartyAdd:{index:2,slot:2,name:'Party 3',channelId:pending.id},partyOperation:null};
 const r=snaps.read(guild,session,[p1.id,p2.id]);
 assert.equal(r.status,503);assert.equal(r.retryAfter,2);
 assert.equal(snaps.read(guild,{...session,pendingPartyAdd:{...session.pendingPartyAdd,channelId:null}},[p1.id]).status,503);
 assert.equal(snaps.read(guild,{...session,pendingPartyAdd:null,pendingCreate:1},[p1.id]).status,503);
 assert.equal(snaps.read(guild,{...session,pendingPartyAdd:null},[p1.id]).status,200);
});
