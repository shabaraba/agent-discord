import {resolve} from 'node:path';
import {Store} from './store.mjs';
import {Events} from './events.mjs';
import {discordAdapter} from './discord.mjs';
import {rpcHandler,createMcpServer} from './mcp.mjs';

process.umask(0o077);
function requireEnv(key){const value=process.env[key]?.trim();if(!value)throw Error('Missing '+key);return value;}
function ids(key){const result=new Set(requireEnv(key).split(',').map(x=>x.trim()));if([...result].some(x=>!/^\d{17,20}$/.test(x)))throw Error('Invalid '+key);return result;}
const token=requireEnv('MCP_ACCESS_TOKEN');
if(token.length<32||/\s/.test(token))throw Error('MCP_ACCESS_TOKEN requires at least 32 non-whitespace characters');
const policy={channels:ids('DISCORD_CHANNEL_IDS'),authors:ids('DISCORD_EVENT_AUTHOR_IDS')};
const discord=discordAdapter(requireEnv('DISCORD_BOT_TOKEN'),policy);
const store=new Store(resolve(process.env.STATE_DIR??'data','events.sqlite'));
const events=new Events(store,policy,{canRead:id=>discord.canRead(id)});
const server=createMcpServer({token,handler:rpcHandler(events,discord,policy)});
try{
  await discord.start((message,botId)=>events.ingest(message,botId));
  server.listen(Number(process.env.PORT??8787),process.env.HOST??'127.0.0.1',()=>console.log('Dot Discord MCP listening'));
}catch{console.error('Discord startup failed; check token, privileged intent and connectivity');store.close();discord.close();process.exit(1);}
const interval=setInterval(()=>events.tick().catch(()=>console.error('Delivery worker failed')),1000);
let closing=false;
function stop(){
  if(closing)return;closing=true;clearInterval(interval);discord.close();
  server.close(()=>{const timer=setInterval(()=>{if(!events.busy){clearInterval(timer);store.close();process.exit(0);}},100);});
  setTimeout(()=>process.exit(1),20000).unref();
}
process.on('SIGINT',stop);process.on('SIGTERM',stop);
