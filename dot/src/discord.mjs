import { Client, Events as DiscordEvents, GatewayIntentBits, PermissionFlagsBits } from 'discord.js';
import { createHash } from 'node:crypto';
import { RpcError } from './events.mjs';

export function normalize(message) {
  return {
    channel_id:message.channelId,guild_id:message.guildId,id:message.id,
    author_id:message.author.id,author_is_bot:message.author.bot,
    mentions:[...message.mentions.users.keys()],text:message.content,
    timestamp:new Date(message.createdTimestamp).toISOString()
  };
}
export function discordAdapter(token, policy) {
  const client=new Client({intents:[GatewayIntentBits.Guilds,GatewayIntentBits.GuildMessages,GatewayIntentBits.MessageContent]});
  async function getChannel(id, write=false) {
    if (!policy.channels.has(id)) throw new RpcError(-32001,'Forbidden channel');
    if (!client.isReady()) throw new RpcError(-32000,'Discord gateway not ready');
    const ch=await client.channels.fetch(id,{force:true});
    const perms=ch?.permissionsFor?.(client.user);
    if (!ch?.guildId || !ch.isTextBased() || !perms?.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.ReadMessageHistory)) throw new RpcError(-32001,'Channel unavailable');
    if (write && (!ch.isSendable() || !perms.has(ch.isThread()?PermissionFlagsBits.SendMessagesInThreads:PermissionFlagsBits.SendMessages))) throw new RpcError(-32001,'No send permission');
    return ch;
  }
  return {
    async start(onMessage) {
      client.on(DiscordEvents.MessageCreate,message=>{
        if (!message.guildId || message.author.id===client.user?.id) return;
        try { onMessage(normalize(message),client.user.id); } catch { console.error('Discord event could not be queued'); }
      });
      client.on(DiscordEvents.Error,()=>console.error('Discord gateway error'));
      await client.login(token);
    },
    async canRead(id) { try { await getChannel(id);return true; } catch {return false;} },
    async history({channel_id,limit}) {
      const channel=await getChannel(channel_id);
      const messages=await channel.messages.fetch({limit});
      return [...messages.values()].map(normalize);
    },
    async post({channel_id,text,reply_to,idempotency_key}) {
      const channel=await getChannel(channel_id,true);
      const nonce=createHash('sha256').update(channel_id+'\0'+idempotency_key).digest('hex').slice(0,24);
      const message=await channel.send({content:text,nonce,enforceNonce:true,
        allowedMentions:{parse:[],repliedUser:false},
        ...(reply_to?{reply:{messageReference:reply_to,failIfNotExists:true}}:{})});
      return {message_id:message.id,channel_id,url:message.url};
    },
    close(){client.destroy();}
  };
}
