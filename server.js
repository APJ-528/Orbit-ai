import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import OpenAI from 'openai';
import { createClient } from '@supabase/supabase-js';

const app = express();
const port = Number(process.env.PORT || 10000);
const root = path.dirname(fileURLToPath(import.meta.url));
const required = ['SUPABASE_URL','SUPABASE_ANON_KEY','SUPABASE_SERVICE_ROLE_KEY','OPENAI_API_KEY'];
const missing = required.filter(k => !process.env[k]);
if (missing.length) { console.error('Missing environment variables:', missing.join(', ')); process.exit(1); }
const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {auth:{persistSession:false,autoRefreshToken:false}});
const authClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {auth:{persistSession:false,autoRefreshToken:false}});
const openai = new OpenAI({apiKey:process.env.OPENAI_API_KEY});
app.disable('x-powered-by'); app.use(express.json({limit:'1mb'}));
app.get('/api/health',(_req,res)=>res.json({ok:true}));
app.get('/api/config',(_req,res)=>res.json({supabaseUrl:process.env.SUPABASE_URL, supabaseAnonKey:process.env.SUPABASE_ANON_KEY}));
async function signedImageMessages(messages=[]) {
  const paths = [...new Set(messages.map(m=>m.imagePath).filter(Boolean))];
  let urls = {};
  if (paths.length) {
    const {data,error}=await admin.storage.from('orbit-images').createSignedUrls(paths,3600);
    if(error) console.error('Image URL signing failed:',error.message);
    for(const item of data||[]) if(item.path&&item.signedUrl) urls[item.path]=item.signedUrl;
  }
  return messages.map(({imagePath,...m})=>({...m,...(imagePath&&urls[imagePath]?{imageUrl:urls[imagePath]}:{})}));
}
async function userOnly(req,res,next){
  try { const h=req.headers.authorization||''; const token=h.startsWith('Bearer ')?h.slice(7):''; if(!token)return res.status(401).json({error:'Please sign in.'});
    const {data,error}=await authClient.auth.getUser(token); if(error||!data?.user)return res.status(401).json({error:'Session expired. Sign in again.'}); req.user=data.user; next();
  } catch(e){res.status(401).json({error:'Could not verify sign-in.'});}
}
async function ownedConversation(id,userId){const {data,error}=await admin.from('conversations').select('*').eq('id',id).eq('user_id',userId).maybeSingle(); if(error)throw error; return data;}
app.get('/api/conversations',userOnly,async(req,res)=>{try{const {data,error}=await admin.from('conversations').select('id,title,messages,updated_at').eq('user_id',req.user.id).order('updated_at',{ascending:false}).limit(50);if(error)throw error;const conversations=await Promise.all((data||[]).map(async c=>({...c,messages:await signedImageMessages(c.messages||[])})));res.json({conversations});}catch(e){console.error(e);res.status(500).json({error:'Could not load conversations.'});}});
app.post('/api/conversations',userOnly,async(req,res)=>{try{const {data,error}=await admin.from('conversations').insert({user_id:req.user.id}).select('*').single();if(error)throw error;res.status(201).json({conversation:{...data,messages:[]}});}catch(e){console.error(e);res.status(500).json({error:'Could not create conversation.'});}});
app.post('/api/chat',userOnly,async(req,res)=>{try{const {conversationId,message}=req.body||{};if(!conversationId||typeof message!=='string'||!message.trim())return res.status(400).json({error:'Write a message first.'});const saved=await ownedConversation(conversationId,req.user.id);if(!saved)return res.status(404).json({error:'Conversation not found.'});const prev=Array.isArray(saved.messages)?saved.messages:[];const completion=await openai.chat.completions.create({model:process.env.OPENAI_CHAT_MODEL||'gpt-4.1-mini',messages:[{role:'system',content:'You are Orbit, a clear and helpful AI assistant. Answer accurately and explain uncertainty.'},...prev.filter(m=>['user','assistant'].includes(m.role)&&typeof m.content==='string').slice(-24).map(m=>({role:m.role,content:m.content})),{role:'user',content:message.trim()}],max_tokens:1800});const answer=completion.choices?.[0]?.message?.content?.trim()||'Please try again.';const messages=[...prev,{role:'user',content:message.trim()},{role:'assistant',content:answer}];const title=prev.length?saved.title:message.trim().slice(0,42);const {data,error}=await admin.from('conversations').update({title,messages,updated_at:new Date().toISOString()}).eq('id',conversationId).eq('user_id',req.user.id).select('*').single();if(error)throw error;res.json({conversation:{...data,messages}});}catch(e){console.error('Chat error:',e);res.status(e.status===429?429:502).json({error:e.status===429?'AI usage limit reached. Try later.':'Orbit could not answer. Check your OpenAI API billing and try again.'});}});
app.post('/api/images',userOnly,async(req,res)=>{try{const {conversationId,prompt}=req.body||{};if(!conversationId||typeof prompt!=='string'||!prompt.trim())return res.status(400).json({error:'Describe the image first.'});const saved=await ownedConversation(conversationId,req.user.id);if(!saved)return res.status(404).json({error:'Conversation not found.'});const result=await openai.images.generate({model:process.env.OPENAI_IMAGE_MODEL||'gpt-image-1',prompt:prompt.trim(),size:'1024x1024'});const b64=result.data?.[0]?.b64_json;if(!b64)throw new Error('No image data returned');const imagePath=`${req.user.id}/${conversationId}/${Date.now()}.png`;const {error:upErr}=await admin.storage.from('orbit-images').upload(imagePath,Buffer.from(b64,'base64'),{contentType:'image/png'});if(upErr)throw upErr;const prev=Array.isArray(saved.messages)?saved.messages:[];const messages=[...prev,{role:'user',content:prompt.trim()},{role:'assistant',content:'Image created from your prompt.',imagePath}];const {data,error}=await admin.from('conversations').update({title:prev.length?saved.title:prompt.trim().slice(0,42),messages,updated_at:new Date().toISOString()}).eq('id',conversationId).eq('user_id',req.user.id).select('*').single();if(error)throw error;res.json({conversation:{...data,messages:await signedImageMessages(messages)}});}catch(e){console.error('Image error:',e);res.status(e.status===429?429:502).json({error:'Image generation failed. Check image model access and OpenAI API billing.'});}});
app.delete('/api/conversations/:id',userOnly,async(req,res)=>{try{const {data,error}=await admin.from('conversations').delete().eq('id',req.params.id).eq('user_id',req.user.id).select('id');if(error)throw error;if(!data?.length)return res.status(404).json({error:'Conversation not found.'});res.json({deleted:true});}catch(e){console.error(e);res.status(500).json({error:'Could not delete conversation.'});}});
app.get('*',(_req,res)=>res.sendFile(path.join(root,'index.html')));
app.listen(port,'0.0.0.0',()=>console.log(`Orbit is running on port ${port}`));
