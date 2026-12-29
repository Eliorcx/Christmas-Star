require("dotenv").config();

const { Telegraf, Markup } = require("telegraf");
const { Pool } = require("pg");
const http = require("http");

const BOT_TOKEN = process.env.BOT_TOKEN;
const DATABASE_URL = process.env.DATABASE_URL;
const OWNER_IDS = (process.env.ADMIN_IDS || "")
  .split(",").map(x => x.trim()).filter(Boolean);

if (!BOT_TOKEN) throw new Error("BOT_TOKEN is missing.");
if (!DATABASE_URL) throw new Error("DATABASE_URL is missing.");

const bot = new Telegraf(BOT_TOKEN);
const healthServer = http.createServer((req, res) => {
  if (req.url === "/health" || req.url === "/") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("Christmas-Star is running");
    return;
  }
  res.writeHead(404);
  res.end("Not found");
});
const PORT = Number(process.env.PORT || 3000);
healthServer.listen(PORT, "0.0.0.0", () => {
  console.log("Health server listening on 0.0.0.0:" + PORT);
});

const db = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : false
});

// A dedicated PostgreSQL session lock prevents duplicate instances from polling Telegram.
const STARTUP_LOCK_ID = 724190269;
let startupLockClient = null;
let botLaunched = false;
let shuttingDown = false;

async function releaseStartupLock() {
  if (!startupLockClient) return;
  const client = startupLockClient;
  startupLockClient = null;
  try {
    await client.query("SELECT pg_advisory_unlock($1)", [STARTUP_LOCK_ID]);
  } catch (e) {
    console.error("Could not release startup lock cleanly:", e.message);
  } finally {
    client.release();
  }
}

const money = n => Number(n || 0).toLocaleString("en-NG", {
  minimumFractionDigits: 2, maximumFractionDigits: 2
});
const uid = ctx => String(ctx.from.id);
const isOwner = ctx => OWNER_IDS.includes(uid(ctx));
const mainMenu = Markup.keyboard([
  ["📊 Dashboard", "👥 Invite"],
  ["💳 Wallet", "💸 Withdraw"],
  ["🎯 Tasks", "📈 Statistics"],
  ["📩 Support"]
]).resize().persistent();
const back = (target = "main_menu") => Markup.inlineKeyboard([
  [Markup.button.callback("⬅️ Back", target)]
]);

async function init() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      user_id BIGINT PRIMARY KEY, username TEXT, first_name TEXT,
      balance NUMERIC(20,2) NOT NULL DEFAULT 0,
      total_withdrawals NUMERIC(20,2) NOT NULL DEFAULT 0,
      referred_by BIGINT, verified BOOLEAN NOT NULL DEFAULT FALSE,
      wallet TEXT, referral_reward_paid BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
  await db.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet TEXT");
  await db.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_reward_paid BOOLEAN NOT NULL DEFAULT FALSE");
  await db.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_reward_amount NUMERIC(20,2) NOT NULL DEFAULT 0");
  await db.query(`
    CREATE TABLE IF NOT EXISTS settings (
      setting_key TEXT PRIMARY KEY, setting_value TEXT
    )`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS tasks (
      id SERIAL PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
      link TEXT, reward NUMERIC(20,2) NOT NULL DEFAULT 0,
      active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
  await db.query("ALTER TABLE tasks ADD COLUMN IF NOT EXISTS reward NUMERIC(20,2) NOT NULL DEFAULT 0");
  await db.query("ALTER TABLE tasks ADD COLUMN IF NOT EXISTS verification_type TEXT NOT NULL DEFAULT 'screenshot'");
  await db.query(`
    CREATE TABLE IF NOT EXISTS task_submissions (
      id SERIAL PRIMARY KEY, user_id BIGINT REFERENCES users(user_id),
      task_id INTEGER REFERENCES tasks(id), status TEXT NOT NULL DEFAULT 'pending',
      proof_file_id TEXT, reviewed_by BIGINT, reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(), UNIQUE(user_id, task_id)
    )`);
  await db.query("ALTER TABLE task_submissions ADD COLUMN IF NOT EXISTS proof_file_id TEXT");
  await db.query("ALTER TABLE task_submissions ADD COLUMN IF NOT EXISTS reviewed_by BIGINT");
  await db.query("ALTER TABLE task_submissions ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ");
  await db.query("ALTER TABLE task_submissions ADD COLUMN IF NOT EXISTS rejection_reason TEXT");
  await db.query(`
    CREATE TABLE IF NOT EXISTS withdrawals (
      id SERIAL PRIMARY KEY, user_id BIGINT REFERENCES users(user_id),
      amount NUMERIC(20,2) NOT NULL, fee NUMERIC(20,2) NOT NULL DEFAULT 0,
      payout_amount NUMERIC(20,2) NOT NULL, payout_channel TEXT,
      status TEXT NOT NULL DEFAULT 'pending', payment_link TEXT,
      payment_file_id TEXT, rejection_reason TEXT, refunded BOOLEAN,
      created_at TIMESTAMPTZ DEFAULT NOW(), reviewed_at TIMESTAMPTZ
    )`);
  await db.query("ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS payment_file_id TEXT");
  await db.query("ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS refunded BOOLEAN");
  await db.query(`
    CREATE TABLE IF NOT EXISTS support_messages (
      id SERIAL PRIMARY KEY, user_id BIGINT REFERENCES users(user_id),
      message TEXT NOT NULL, reply TEXT, status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
  // Indexes keep oldest pending reviews fast and consistently ordered.
  await db.query("CREATE INDEX IF NOT EXISTS withdrawals_pending_queue_idx ON withdrawals(status, created_at, id)");
  await db.query("CREATE INDEX IF NOT EXISTS task_submissions_pending_queue_idx ON task_submissions(status, created_at, id)");
  await db.query("CREATE INDEX IF NOT EXISTS support_pending_queue_idx ON support_messages(status, created_at, id)");
  await db.query("CREATE TABLE IF NOT EXISTS admin_review_queue (queue_type TEXT PRIMARY KEY CHECK(queue_type IN ('support','tasks','withdrawals')), active_item_id BIGINT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await db.query(`
    CREATE TABLE IF NOT EXISTS channels (
      id SERIAL PRIMARY KEY, channel_name TEXT NOT NULL,
      channel_link TEXT NOT NULL, channel_type TEXT NOT NULL
    )`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS channel_membership_events (
      id BIGSERIAL PRIMARY KEY,
      chat_id BIGINT NOT NULL,
      chat_title TEXT,
      user_id BIGINT NOT NULL,
      username TEXT,
      first_name TEXT,
      last_name TEXT,
      event_type TEXT NOT NULL CHECK(event_type IN ('joined','left')),
      event_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await db.query("CREATE INDEX IF NOT EXISTS channel_membership_events_recent_idx ON channel_membership_events(chat_id,event_at DESC)");
  await db.query(`
    CREATE TABLE IF NOT EXISTS admins (
      user_id BIGINT PRIMARY KEY, added_by BIGINT, created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_states (
      user_id BIGINT PRIMARY KEY, state TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);
  const defaults = {
    referral_reward: "0", minimum_withdrawal: "0", maximum_withdrawal: "0",
    withdrawal_fee: "0", bot_enabled: "true", payment_channel: ""
  };
  for (const [k, v] of Object.entries(defaults)) {
    await db.query("INSERT INTO settings(setting_key,setting_value) VALUES($1,$2) ON CONFLICT(setting_key) DO NOTHING", [k, v]);
  }
  await db.query("UPDATE users SET referral_reward_amount=COALESCE(NULLIF((SELECT setting_value FROM settings WHERE setting_key='referral_reward'),'')::numeric,0) WHERE referral_reward_paid=TRUE AND referral_reward_amount=0");
  // Remove the old hard-coded default minimum; 0 means no minimum is imposed.
  await db.query("UPDATE settings SET setting_value='0' WHERE setting_key='minimum_withdrawal' AND setting_value='500'");
  console.log("Christmas-Star database ready.");
}

async function setting(key, fallback = "") {
  const r = await db.query("SELECT setting_value FROM settings WHERE setting_key=$1", [key]);
  return r.rows[0]?.setting_value ?? fallback;
}
async function setSetting(key, value) {
  await db.query(`INSERT INTO settings(setting_key,setting_value) VALUES($1,$2)
    ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value`, [key, String(value)]);
}
async function admins() {
  const r = await db.query("SELECT user_id FROM admins");
  return [...new Set([...OWNER_IDS, ...r.rows.map(x => String(x.user_id))])];
}
async function isAdmin(ctx) { return (await admins()).includes(uid(ctx)); }
async function sendAdmins(text, extra = {}) {
  for (const id of await admins()) {
    try { await bot.telegram.sendMessage(id, text, extra); }
    catch (e) { console.error("Admin notification failed:", id, e.message); }
  }
}
async function stateSet(userId, state, data = {}) {
  await db.query(`INSERT INTO user_states(user_id,state,data) VALUES($1,$2,$3)
    ON CONFLICT(user_id) DO UPDATE SET state=EXCLUDED.state,data=EXCLUDED.data,updated_at=NOW()`,
    [userId, state, JSON.stringify(data)]);
}
async function stateGet(userId) {
  const r = await db.query("SELECT state,data FROM user_states WHERE user_id=$1", [userId]);
  return r.rows[0] || null;
}
async function stateClear(userId) {
  await db.query("DELETE FROM user_states WHERE user_id=$1", [userId]);
}
async function register(ctx) {
  const u = ctx.from;
  await db.query(`INSERT INTO users(user_id,username,first_name)
    VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE
    SET username=EXCLUDED.username,first_name=EXCLUDED.first_name`,
    [u.id, u.username || null, u.first_name || "User"]);
}
async function userRow(id) {
  const r = await db.query("SELECT * FROM users WHERE user_id=$1", [id]);
  return r.rows[0];
}
async function showMenu(ctx) {
  return ctx.reply("🎄 CHRISTMAS STAR\n\nWelcome! Choose an option below.", mainMenu);
}
async function ensureVerified(ctx) {
  const u=await userRow(uid(ctx));
  if(!u?.verified){await showMembershipPrompt(ctx,await missingRequiredChannels(uid(ctx)));return false;}
  const missing=await missingRequiredChannels(uid(ctx));
  if(missing.length){await showMembershipPrompt(ctx,missing);return false;}
  return true;
}
function channelUsername(link) {
  const m = String(link || "").match(/(?:t\.me\/|@)([A-Za-z0-9_]+)/);
  return m ? "@" + m[1] : null;
}
function channelTarget(value) {
  const raw = String(value || "").trim();
  if (/^-?\d+$/.test(raw)) return raw;
  return channelUsername(raw);
}
async function verifyBotChannelAdmin(value, requirePosting = false) {
  const target = channelTarget(value);
  if (!target) throw new Error("Use a public channel @username/link or numeric channel ID. Private invite links cannot be checked.");
  const me = await bot.telegram.getMe();
  const member = await bot.telegram.getChatMember(target, me.id);
  if (!["creator", "administrator"].includes(member.status)) throw new Error("The bot is not an administrator in that channel.");
  if (requirePosting && member.status !== "creator" && member.can_post_messages === false) throw new Error("The bot cannot post messages in that channel.");
  return target;
}
function channelButtonUrl(value) {
  const raw=String(value||"").trim();
  if(/^https?:\/\//i.test(raw)) return raw;
  if(/^@[A-Za-z0-9_]+$/.test(raw)) return "https://t.me/"+raw.slice(1);
  const target=channelTarget(raw);
  return target&&target.startsWith("@")?"https://t.me/"+target.slice(1):null;
}
async function canonicalChannelId(value) {
  const target=channelTarget(value);
  if(!target)return null;
  try{return String((await bot.telegram.getChat(target)).id);}
  catch{return target;}
}
async function getRequiredChannels(userId) {
  const [channels,payment,autoTasks]=await Promise.all([
    db.query("SELECT channel_name,channel_link,channel_type FROM channels WHERE channel_type IN ('join','normal') ORDER BY id"),
    setting("payment_channel",""),
    db.query("SELECT link FROM tasks WHERE verification_type='membership'")
  ]);
  const autoTaskTargets=new Set((await Promise.all(autoTasks.rows.map(x=>canonicalChannelId(x.link)))).filter(Boolean));
  const all=[];
  for(const x of channels.rows){
    const canonical=await canonicalChannelId(x.channel_link);
    if(canonical&&autoTaskTargets.has(canonical))continue;
    all.push({name:x.channel_name,link:x.channel_link,type:x.channel_type});
  }
  if(payment){
    const paymentId=await canonicalChannelId(payment);
    if(paymentId&&!autoTaskTargets.has(paymentId)&&!all.some(x=>channelTarget(x.link)===channelTarget(payment)))all.push({name:"Payment Channel",link:payment,type:"payment"});
  }
  const seen=new Set(),unique=[];
  for(const x of all){
    const target=await canonicalChannelId(x.link);
    const key=target||String(x.link||"").trim();
    if(!key||seen.has(key))continue;
    seen.add(key);unique.push(x);
  }
  return unique;
}

// Auto Verify Task channels are checked only inside their own task flow.
async function getAccessRequiredChannels(userId) {
  const [visible, tasks] = await Promise.all([
    getRequiredChannels(userId),
    db.query("SELECT title,link FROM tasks WHERE active=TRUE AND verification_type='membership' ORDER BY id")
  ]);
  const all = [...visible];
  for (const task of tasks.rows) {
    if (!task.link) continue;
    all.push({name: task.title || "Auto Verify Task Channel", link: task.link, type: "membership_task"});
  }
  const seen = new Set();
  const unique = [];
  for (const channel of all) {
    const key = await canonicalChannelId(channel.link) || String(channel.link || "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(channel);
  }
  return unique;
}

async function missingRequiredChannels(userId) {
  // Only normal compulsory channels can restrict general bot access.
  const required=await getRequiredChannels(userId),missing=[];
  for(const channel of required){
    const target=channelTarget(channel.link);
    if(!target){missing.push({...channel,error:"This channel link cannot be checked."});continue;}
    try{
      const member=await bot.telegram.getChatMember(target,userId);
      const joined=["creator","administrator","member"].includes(member.status)||(member.status==="restricted"&&member.is_member===true);
      if(!joined)missing.push(channel);
    }catch(e){console.error("Required channel membership check failed:",channel.name,e.message);missing.push({...channel,error:"Membership could not be verified."});}
  }
  return missing;
}
async function getLeftAutoTask(userId) {
  const r = await db.query(
    `SELECT t.id,t.title,t.description,t.link
     FROM task_submissions s JOIN tasks t ON t.id=s.task_id
     WHERE s.user_id=$1 AND s.status='rejected'
       AND s.rejection_reason='AUTO_VERIFY_MEMBERSHIP_LEFT'
       AND t.active=TRUE AND t.verification_type='membership'
     ORDER BY s.reviewed_at DESC,s.id DESC LIMIT 1`,
    [userId]
  );
  return r.rows[0] || null;
}
async function showLeftAutoTask(ctx, task) {
  const rows=[];
  const joinUrl=channelButtonUrl(task.link);
  if(joinUrl) rows.push([Markup.button.url("📢 Rejoin Channel",joinUrl)]);
  rows.push([Markup.button.callback("✅ I have rejoined — Done","auto_task_done:"+task.id)]);
  return ctx.reply(
    "⚠️ TASK ACCESS REQUIRED\\n\\nYou left the channel for a task you had already completed. You must rejoin and complete this task again before using your dashboard.\\n\\n🎯 "+task.title+"\\n"+(task.description||"") ,
    Markup.inlineKeyboard(rows)
  );
}
async function revokeLeftAutoTaskRewards(userId, chatId) {
  const tasks = await db.query(
    `SELECT t.id,t.title,t.reward,s.id AS submission_id
     FROM tasks t
     JOIN task_submissions s ON s.task_id=t.id
     WHERE t.verification_type='membership' AND s.user_id=$1 AND s.status='approved'`,
    [userId]
  );
  for (const task of tasks.rows) {
    const target = channelTarget((await db.query("SELECT link FROM tasks WHERE id=$1",[task.id])).rows[0]?.link);
    if (!target) continue;
    try {
      const chat = await bot.telegram.getChat(target);
      if (String(chat.id) !== String(chatId)) continue;
      const client = await db.connect();
      let reversed = false;
      try {
        await client.query("BEGIN");
        const locked = await client.query(
          `SELECT s.id,t.reward,t.title FROM task_submissions s
           JOIN tasks t ON t.id=s.task_id
           WHERE s.id=$1 AND s.user_id=$2 AND s.status='approved'
           FOR UPDATE OF s`,
          [task.submission_id,userId]
        );
        if (locked.rows.length) {
          const item = locked.rows[0];
          await client.query("UPDATE users SET balance=balance-$1 WHERE user_id=$2",[item.reward,userId]);
          await client.query(
            "UPDATE task_submissions SET status='rejected',rejection_reason=$1,reviewed_at=NOW() WHERE id=$2",
            ["AUTO_VERIFY_MEMBERSHIP_LEFT",task.submission_id]
          );
          reversed = true;
        }
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }
      if (reversed) {
        try {
          await bot.telegram.sendMessage(String(userId),
            "⚠️ AUTO VERIFY TASK REVOKED\\n\\nTask: "+task.title+
            "\\nReason: You left the task channel.\\nReward deducted: -⭐"+money(task.reward)+
            "\\n\\nRejoin the channel and open the task again to tap Done.");
        } catch (e) { console.error("Auto task revocation notice failed:",e.message); }
      }
    } catch (e) {
      console.error("Auto task membership revocation failed:",task.id,e.message);
    }
  }
}
async function syncReferralRewardStatus(referredUserId) {
  const referred=await userRow(referredUserId);
  if(!referred?.referred_by || !referred.verified) return;
  const amount=Number(referred.referral_reward_amount||0);
  if(!(amount>0)) return;
  const missing=await missingRequiredChannels(referredUserId);
  const shouldBePaid=missing.length===0;
  const client=await db.connect();
  let change=null;
  try {
    await client.query("BEGIN");
    const locked=await client.query(
      "SELECT referred_by,referral_reward_paid,referral_reward_amount,username,first_name FROM users WHERE user_id=$1 FOR UPDATE",
      [referredUserId]
    );
    const row=locked.rows[0];
    if(!row?.referred_by){await client.query("COMMIT");return;}
    const reward=Number(row.referral_reward_amount||0);
    if(!(reward>0) || Boolean(row.referral_reward_paid)===shouldBePaid){await client.query("COMMIT");return;}
    if(shouldBePaid){
      await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2",[reward,row.referred_by]);
      await client.query("UPDATE users SET referral_reward_paid=TRUE WHERE user_id=$1",[referredUserId]);
      change={type:"restored",inviter:row.referred_by,reward,name:row.username?"@"+row.username:(row.first_name||"Your referral")};
    }else{
      await client.query("UPDATE users SET balance=balance-$1 WHERE user_id=$2",[reward,row.referred_by]);
      await client.query("UPDATE users SET referral_reward_paid=FALSE WHERE user_id=$1",[referredUserId]);
      change={type:"deducted",inviter:row.referred_by,reward,name:row.username?"@"+row.username:(row.first_name||"Your referral")};
    }
    await client.query("COMMIT");
  }catch(e){await client.query("ROLLBACK");throw e;}
  finally{client.release();}
  if(change){
    const notice=change.type==="deducted"
      ? "⚠️ REFERRAL REWARD DEDUCTED\n\n"+change.name+" left a required channel.\n\nDeducted: -⭐"+money(change.reward)+"\n\nAsk them to join all required channels again to restore this reward."
      : "✅ REFERRAL REWARD RESTORED\n\n"+change.name+" joined all required channels again.\n\nAdded back: +⭐"+money(change.reward);
    try{await bot.telegram.sendMessage(String(change.inviter),notice);}
    catch(e){console.error("Referral balance notice failed:",e.message);}
  }
}
async function showMembershipPrompt(ctx,missing){
  if(!ctx.from||ctx.chat?.type!=="private")return;
  const items=missing||[];
  let message=items.length?"⚠️ You have left one or more required channels.\n\nKindly join back to continue:":"Please join the required channels, then tap I have joined to continue.";
  const buttons=[];
  for(const item of items){const url=channelButtonUrl(item.link);if(url)buttons.push([Markup.button.url("📢 "+item.name,url)]);else message+="\n\n"+item.name+": "+item.link+"\nKindly join back to continue.";}
  buttons.push([Markup.button.callback("✅ I have joined","verify_join")]);
  return ctx.reply(message,Markup.inlineKeyboard(buttons));
}
async function notifyPaymentChannel(text, proof = {}) {
  const target = await setting("payment_channel");
  if (!target) { console.error("Payment channel is not configured."); return false; }
  const chat = channelTarget(target) || target;
  try {
    if (proof.fileId) await bot.telegram.sendPhoto(chat, proof.fileId, {caption:text});
    else await bot.telegram.sendMessage(chat, text);
    return true;
  } catch (e) {
    console.error("Payment channel notification failed:", e.message);
    return false;
  }
}
async function sendAdminNotification(send) {
  const recipients = await admins();
  const results = await Promise.allSettled(recipients.map(id => send(id)));
  for (let i = 0; i < results.length; i++) {
    if (results[i].status === "rejected") {
      console.error("Admin notification failed for", recipients[i], results[i].reason?.message || results[i].reason);
    }
  }
}
async function dispatchReviewQueue(type) {
  const configs = {
    support: {
      table: "support_messages",
      select: "SELECT s.id,s.user_id,s.message,s.created_at,u.username,u.first_name FROM support_messages s JOIN users u ON u.user_id=s.user_id WHERE s.status='pending' ORDER BY s.created_at ASC,s.id ASC LIMIT 1",
      pending: "SELECT 1 FROM support_messages WHERE id=$1 AND status='pending'",
      send: async (adminId,x,count) => bot.telegram.sendMessage(adminId,
        "📩 SUPPORT QUEUE\n\nMessage: #"+x.id+"\nPending in queue: "+count+
        "\nName: "+(x.first_name||"Telegram user")+"\nUsername: "+(x.username?"@"+x.username:"None")+
        "\nUser ID: "+x.user_id+"\nReceived: "+new Date(x.created_at).toLocaleString("en-NG")+
        "\n\nMessage:\n"+x.message,
        Markup.inlineKeyboard([[Markup.button.callback("↩️ Reply","support_reply:"+x.id),Markup.button.callback("⏭ Ignore","support_ignore:"+x.id)]]))
    },
    tasks: {
      table: "task_submissions",
      select: "SELECT s.id,s.user_id,s.proof_file_id,s.created_at,t.title,t.reward,u.username,u.first_name FROM task_submissions s JOIN tasks t ON t.id=s.task_id JOIN users u ON u.user_id=s.user_id WHERE s.status='pending' AND t.verification_type='screenshot' ORDER BY s.created_at ASC,s.id ASC LIMIT 1",
      pending: "SELECT 1 FROM task_submissions WHERE id=$1 AND status='pending'",
      send: async (adminId,x,count) => bot.telegram.sendPhoto(adminId,x.proof_file_id,{
        caption:"🎯 TASK REVIEW QUEUE\n\nSubmission: #"+x.id+"\nPending in queue: "+count+
          "\nTask: "+x.title+"\nReward: ⭐"+money(x.reward)+
          "\nUser: "+(x.username?"@"+x.username:(x.first_name||"Telegram user"))+
          "\nUser ID: "+x.user_id+"\nSubmitted: "+new Date(x.created_at).toLocaleString("en-NG"),
        ...Markup.inlineKeyboard([[Markup.button.callback("✅ Approve","task_review:approve:"+x.id),Markup.button.callback("❌ Decline","task_review:reject:"+x.id)]])
      })
    },
    withdrawals: {
      table: "withdrawals",
      select: "SELECT w.*,u.username,u.first_name FROM withdrawals w JOIN users u ON u.user_id=w.user_id WHERE w.status='pending' ORDER BY w.created_at ASC,w.id ASC LIMIT 1",
      pending: "SELECT 1 FROM withdrawals WHERE id=$1 AND status='pending'",
      send: async (adminId,w,count) => bot.telegram.sendMessage(adminId,
        "💸 WITHDRAWAL REVIEW QUEUE\n\nRequest: #"+w.id+"\nPending in queue: "+count+
        "\nUser: "+(w.username?"@"+w.username:(w.first_name||"Telegram user"))+
        "\nUser ID: "+w.user_id+"\n\nAmount requested: ⭐"+money(w.amount)+
        "\n\nFee: ⭐"+money(w.fee)+"\n\nAmount to be paid: ⭐"+money(w.payout_amount)+
        "\n\nWallet: "+(w.payout_channel||"Not provided")+
        "\n\nPaid to: "+(await setting("payment_channel","Not configured"))+
        "\n\nSubmitted: "+new Date(w.created_at).toLocaleString("en-NG"),
        Markup.inlineKeyboard([[Markup.button.callback("✅ Approve / Pay","wd_approve:"+w.id),Markup.button.callback("❌ Decline","wd_decline:"+w.id)]]))
    }
  };
  const config=configs[type];
  if(!config) throw new Error("Unknown review queue: "+type);
  const client=await db.connect();
  let item=null,count=0;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)",[724190270+({support:1,tasks:2,withdrawals:3}[type])]);
    await client.query("INSERT INTO admin_review_queue(queue_type) VALUES($1) ON CONFLICT(queue_type) DO NOTHING",[type]);
    const state=await client.query("SELECT active_item_id FROM admin_review_queue WHERE queue_type=$1 FOR UPDATE",[type]);
    const activeId=state.rows[0]?.active_item_id;
    if(activeId) {
      const active=await client.query(config.pending,[activeId]);
      if(active.rows.length) {
        await client.query("COMMIT");
        return;
      }
    }
    const next=await client.query(config.select);
    if(!next.rows.length) {
      await client.query("UPDATE admin_review_queue SET active_item_id=NULL,updated_at=NOW() WHERE queue_type=$1",[type]);
      await client.query("COMMIT");
      return;
    }
    item=next.rows[0];
    const pendingCount=await client.query("SELECT COUNT(*)::int AS total FROM "+config.table+" WHERE status='pending'");
    count=pendingCount.rows[0].total;
    await client.query("UPDATE admin_review_queue SET active_item_id=$2,updated_at=NOW() WHERE queue_type=$1",[type,item.id]);
    await client.query("COMMIT");
  } catch(e) {
    await client.query("ROLLBACK");
    throw e;
  } finally { client.release(); }
  const recipients=await admins();
  const results=await Promise.allSettled(recipients.map(adminId=>config.send(adminId,item,count)));
  results.forEach((result,index)=>{if(result.status==="rejected") console.error("Queue notification failed:",type,recipients[index],result.reason?.message||result.reason);});
}
async function showNextTaskSubmission(ctx) {
  const r = await db.query(`SELECT s.id,s.user_id,s.proof_file_id,s.created_at,t.title,t.reward,u.username,u.first_name
    FROM task_submissions s JOIN tasks t ON t.id=s.task_id JOIN users u ON u.user_id=s.user_id
    WHERE s.status='pending' ORDER BY s.created_at ASC,s.id ASC LIMIT 1`);
  if (!r.rows.length) return ctx.reply("✅ The task review queue is empty.", back("admin_back"));
  const x = r.rows[0];
  const count = await db.query("SELECT COUNT(*) FROM task_submissions WHERE status='pending'");
  const caption = "🎯 TASK REVIEW QUEUE\n\nSubmission: #" + x.id +
    "\nPending in queue: " + count.rows[0].count + "\nTask: " + x.title +
    "\nReward: ⭐" + money(x.reward) + "\nUser: " + (x.username ? "@" + x.username : x.first_name) +
    "\nUser ID: " + x.user_id + "\nSubmitted: " + new Date(x.created_at).toLocaleString("en-NG");
  return ctx.replyWithPhoto(x.proof_file_id, {caption,
    ...Markup.inlineKeyboard([
      [Markup.button.callback("✅ Approve","task_review:approve:"+x.id),Markup.button.callback("❌ Decline","task_review:reject:"+x.id)],
      [Markup.button.callback("🔄 Refresh queue","task_queue"),Markup.button.callback("⚙️ Admin panel","admin_back")]
    ])
  });
}

async function showNextWithdrawal(ctx) {
  const r = await db.query("SELECT w.*,u.username,u.first_name FROM withdrawals w JOIN users u ON u.user_id=w.user_id WHERE w.status='pending' ORDER BY w.created_at ASC,w.id ASC LIMIT 1");
  if (!r.rows.length) return ctx.reply("✅ The withdrawal review queue is empty.", back("admin_back"));
  const w=r.rows[0], count=await db.query("SELECT COUNT(*) FROM withdrawals WHERE status='pending'");
  const caption="💸 WITHDRAWAL REVIEW QUEUE\n\nRequest: #"+w.id+"\n\nPending in queue: "+count.rows[0].count+"\n\nUser: "+(w.username?"@"+w.username:w.first_name)+"\n\nUser ID: "+w.user_id+"\n\nAmount requested: ⭐"+money(w.amount)+"\n\nFee: ⭐"+money(w.fee)+"\n\nAmount to be paid: ⭐"+money(w.payout_amount)+"\n\nWallet: "+(w.payout_channel||"Not provided")+"\n\nPaid to: "+(await setting("payment_channel","Not configured"))+"\n\nSubmitted: "+new Date(w.created_at).toLocaleString("en-NG");
  return ctx.reply(caption,Markup.inlineKeyboard([[Markup.button.callback("✅ Approve / Pay","wd_approve:"+w.id),Markup.button.callback("❌ Decline","wd_decline:"+w.id)],[Markup.button.callback("🔄 Refresh queue","withdraw_queue"),Markup.button.callback("⚙️ Admin panel","admin_back")]]));
}
async function showNextSupport(ctx) {
  const r=await db.query("SELECT s.*,u.username,u.first_name FROM support_messages s JOIN users u ON u.user_id=s.user_id WHERE s.status='pending' ORDER BY s.created_at ASC,s.id ASC LIMIT 1");
  if(!r.rows.length) return ctx.reply("✅ The support queue is empty.",back("admin_back"));
  const x=r.rows[0],count=await db.query("SELECT COUNT(*) FROM support_messages WHERE status='pending'");
  return ctx.reply("📩 SUPPORT QUEUE\n\nMessage: #"+x.id+"\nPending in queue: "+count.rows[0].count+"\nName: "+x.first_name+"\nUsername: "+(x.username?"@"+x.username:"None")+"\nUser ID: "+x.user_id+"\nReceived: "+new Date(x.created_at).toLocaleString("en-NG")+"\n\nMessage:\n"+x.message,Markup.inlineKeyboard([[Markup.button.callback("↩️ Reply","support_reply:"+x.id),Markup.button.callback("⏭ Ignore","support_ignore:"+x.id)],[Markup.button.callback("🔄 Refresh queue","support_queue"),Markup.button.callback("⚙️ Admin panel","admin_back")]]));
}

async function adminStatsPage(ctx,type="all") {
  if(type==="tasks") {
    const a=await db.query("SELECT t.title,COUNT(s.id) FILTER(WHERE s.status='approved') AS joined,COUNT(s.id) FILTER(WHERE s.status='pending') AS pending FROM tasks t LEFT JOIN task_submissions s ON s.task_id=t.id WHERE t.active=TRUE GROUP BY t.id,t.title ORDER BY t.id");
    let msg="🎯 TASK STATISTICS\n\n";
    if(!a.rows.length) msg+="No active tasks.";
    for(const t of a.rows) msg+=t.title+"\nPeople approved/completed: "+t.joined+"\nPending review: "+t.pending+"\n\n";
    return ctx.reply(msg,back("admstats:all"));
  }
  if(type==="channels") {
    const [chans,payment,autoTasks]=await Promise.all([
      db.query("SELECT channel_name,channel_link,channel_type FROM channels WHERE channel_type IN ('join','normal') ORDER BY id"),
      setting("payment_channel",""),
      db.query("SELECT link FROM tasks WHERE verification_type='membership'")
    ]);
    const autoTaskTargets=new Set((await Promise.all(autoTasks.rows.map(x=>canonicalChannelId(x.link)))).filter(Boolean));
    const entries=[];
    for(const x of chans.rows){
      const canonical=await canonicalChannelId(x.channel_link);
      if(canonical&&autoTaskTargets.has(canonical))continue;
      entries.push({name:x.channel_name,link:x.channel_link});
    }
    if(payment){
      const paymentId=await canonicalChannelId(payment);
      if(paymentId&&!autoTaskTargets.has(paymentId)&&!entries.some(x=>channelTarget(x.link)===channelTarget(payment)))entries.push({name:"Payment Channel",link:payment});
    }
    const seen=new Set();
    const unique=entries.filter(x=>{const key=channelTarget(x.link)||String(x.link||"").trim();if(!key||seen.has(key))return false;seen.add(key);return true;});
    let msg="📊 CHANNEL STATISTICS\\n\\n";
    if(!unique.length) msg+="No channels configured.";
    for(const ch of unique) {
      const target=channelTarget(ch.link);
      try {
        const chat=await bot.telegram.getChat(target);
        const count=await db.query(`
          SELECT COUNT(*)::int AS total
          FROM (
            SELECT DISTINCT ON (user_id) user_id,event_type
            FROM channel_membership_events
            WHERE chat_id=$1
            ORDER BY user_id,event_at DESC,id DESC
          ) latest
          WHERE event_type='joined'
        `,[String(chat.id)]);
        const username=chat.username ? "@"+chat.username : "Not available";
        msg+=ch.name+"\\n";
        msg+="Username: "+username+"\\n";
        msg+="Total Users: "+count.rows[0].total+"\\n\\n";
      } catch(e) {
        msg+=ch.name+"\\n";
        msg+="Username: Not available\\n";
        msg+="Total Users: 0\\n\\n";
      }
    }
    return ctx.reply(msg,back("admstats:all"));
  }
  if(type==="withdrawals") {
    const r=await db.query("SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE status='pending') AS pending,COUNT(*) FILTER(WHERE status='paid') AS paid,COUNT(*) FILTER(WHERE status='declined') AS declined,COALESCE(SUM(payout_amount) FILTER(WHERE status='paid'),0) AS payout FROM withdrawals");
    const x=r.rows[0];
    return ctx.reply("💸 WITHDRAWAL STATISTICS\n\nRequests: "+x.total+"\nPending: "+x.pending+"\nPaid: "+x.paid+"\nDeclined: "+x.declined+"\nTotal payout: ⭐"+money(x.payout),back("admstats:all"));
  }
  if(type==="referrals") {
    const r=await db.query("SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE referral_reward_paid) AS rewarded FROM users WHERE referred_by IS NOT NULL");
    return ctx.reply("👥 REFERRAL STATISTICS\n\nReferrals: "+r.rows[0].total+"\nRewards credited: "+r.rows[0].rewarded,back("admstats:all"));
  }
  if(type==="support") {
    const r=await db.query("SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE status='pending') AS pending,COUNT(*) FILTER(WHERE status='replied') AS replied FROM support_messages");
    const x=r.rows[0];
    return ctx.reply("📩 SUPPORT STATISTICS\n\nMessages: "+x.total+"\nPending: "+x.pending+"\nReplied: "+x.replied,back("admstats:all"));
  }
  const [u,t,w,f,p]=await Promise.all([
    db.query("SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE verified) AS verified,COALESCE(SUM(balance),0) AS balance FROM users"),
    db.query("SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE active) AS active FROM tasks"),
    db.query("SELECT COUNT(*) FILTER(WHERE status='pending') AS pending,COUNT(*) FILTER(WHERE status='paid') AS paid,COALESCE(SUM(payout_amount) FILTER(WHERE status='paid'),0) AS payout FROM withdrawals"),
    db.query("SELECT COUNT(*) AS total FROM users WHERE referred_by IS NOT NULL"),
    db.query("SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE status='pending') AS pending FROM support_messages")
  ]);
  const x=w.rows[0],y=p.rows[0];
  return ctx.reply("📊 CHRISTMAS STAR STATISTICS\n\nUsers: "+u.rows[0].total+" (Verified: "+u.rows[0].verified+")\nCombined balances: ⭐"+money(u.rows[0].balance)+"\n\nActive tasks: "+t.rows[0].active+" (Total: "+t.rows[0].total+")\nPending withdrawals: "+x.pending+"\nPaid withdrawals: "+x.paid+"\nTotal payout: ⭐"+money(x.payout)+"\n\nReferrals: "+f.rows[0].total+"\nSupport messages: "+y.total+" (Pending: "+y.pending+")",
    Markup.inlineKeyboard([[Markup.button.callback("Channel statistics","admstats:channels"),Markup.button.callback("Task statistics","admstats:tasks")],[Markup.button.callback("Withdrawal statistics","admstats:withdrawals"),Markup.button.callback("Referral statistics","admstats:referrals")],[Markup.button.callback("Support statistics","admstats:support"),Markup.button.callback("View users","adm:view_users")],[Markup.button.callback("Admin panel","admin_back")]]));
}


async function adminUsersPage(ctx,page=0) {
  const size=10,offset=Math.max(0,page)*size;
  const r=await db.query("SELECT user_id,username,first_name,balance FROM users ORDER BY created_at DESC,user_id DESC LIMIT $1 OFFSET $2",[size+1,offset]);
  const rows=r.rows.slice(0,size);
  const keys=rows.map(u=>[Markup.button.callback((u.username?"@"+u.username:u.first_name||"User")+" · "+u.user_id,"admuser:"+u.user_id)]);
  const nav=[];
  if(page>0) nav.push(Markup.button.callback("⬅️ Previous","admusers:"+(page-1)));
  if(r.rows.length>size) nav.push(Markup.button.callback("Next ➡️","admusers:"+(page+1)));
  if(nav.length) keys.push(nav);
  keys.push([Markup.button.callback("📊 Statistics","admstats:all"),Markup.button.callback("⚙️ Admin panel","admin_back")]);
  return ctx.reply("👥 REGISTERED USERS\nPage "+(page+1)+" — "+rows.length+" users shown.\nSelect a user to inspect their account.",Markup.inlineKeyboard(keys));
}
async function adminUserDetails(ctx,id) {
  const r=await db.query("SELECT * FROM users WHERE user_id=$1",[id]);
  if(!r.rows.length) return ctx.reply("User not found.");
  const u=r.rows[0];
  const [refs,tasks,wd,sup]=await Promise.all([
    db.query("SELECT COUNT(*) AS n FROM users WHERE referred_by=$1",[id]),
    db.query("SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE status='approved') AS approved,COUNT(*) FILTER(WHERE status='pending') AS pending FROM task_submissions WHERE user_id=$1",[id]),
    db.query("SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE status='pending') AS pending,COUNT(*) FILTER(WHERE status='paid') AS paid,COALESCE(SUM(payout_amount) FILTER(WHERE status='paid'),0) AS payout FROM withdrawals WHERE user_id=$1",[id]),
    db.query("SELECT COUNT(*) AS total FROM support_messages WHERE user_id=$1",[id])
  ]);
  const a=tasks.rows[0],w=wd.rows[0];
  return ctx.reply("👤 USER DETAILS\n\nName: "+(u.first_name||"User")+"\nUsername: "+(u.username?"@"+u.username:"Not set")+"\nUser ID: "+u.user_id+"\nJoined: "+(u.created_at?new Date(u.created_at).toLocaleString("en-NG"):"Unknown")+"\nVerified: "+(u.verified?"Yes":"No")+"\nBalance: ⭐"+money(u.balance)+"\nWallet: "+(u.wallet||"Not set")+"\nTotal withdrawals: ⭐"+money(u.total_withdrawals)+"\n\nReferrals: "+refs.rows[0].n+"\nTask submissions: "+a.total+" (Approved: "+a.approved+", Pending: "+a.pending+")\nWithdrawals: "+w.total+" (Pending: "+w.pending+", Paid: "+w.paid+")\nTotal payout: ⭐"+money(w.payout)+"\nSupport messages: "+sup.rows[0].total,
    Markup.inlineKeyboard([[Markup.button.callback("⬅️ Back to users","admusers:0"),Markup.button.callback("⚙️ Admin panel","admin_back")]]));
}

async function adminPanel(ctx, edit = false) {
  const rows = [
    [["Add for-join channel","add_for_join_channel"],["Remove for-join channel","remove_for_join_channel"]],
    [["Add task","add_task"],["Auto Verify Task","add_auto_verify_task"]],
    [["Add task reward","add_task_reward"],["Remove task","remove_task"]],
    [["Add balance","add_balance"],["Remove balance","remove_balance"]],
    [["Add normal channel","add_normal_channel"],["Remove normal channel","remove_normal_channel"]],
    [["Set minimum withdrawal","set_minimum_withdrawal"],["Set maximum withdrawal","set_maximum_withdrawal"]],
    [["Set fee","set_fee"],["Set payment channel","set_payment_channel"]],
    [["Set referral reward","set_referral_reward"],["Turn off withdrawals","turn_off_withdrawals"]],
    [["Turn on withdrawals","turn_on_withdrawals"],["Start bot","start_bot"]],
    [["Stop bot","stop_bot"],["Add admin","add_admin"]],
    [["Manage admins","manage_admins"],["Review task submissions","review_task_submissions"]],
    [["Review withdrawal requests","review_withdrawal_requests"],["Review support messages","review_support_messages"]],
    [["Broadcast","broadcast"],["View users","view_users"]],
    [["Statistics","statistics"],["Back to user menu","back_to_user_menu"]]
  ];
  const keyboard = rows.map(row => row.map(([label,action]) => Markup.button.callback(label, "adm:" + action)));
  const text = "⚙️ CHRISTMAS STAR ADMIN PANEL\n\nSelect an administration option:";
  if (edit && ctx.callbackQuery) {
    try { return await ctx.editMessageText(text, Markup.inlineKeyboard(keyboard)); } catch {}
  }
  return ctx.reply(text, Markup.inlineKeyboard(keyboard));
}

bot.use(async (ctx, next) => {
  try {
    // User-facing bot interactions are private only. Channel membership updates
    // still pass through so statistics and referral tracking continue to work.
    if(ctx.chat&&ctx.chat.type!=="private"&&!ctx.update?.chat_member)return;
    if ((await setting("bot_enabled", "true")) !== "true" && !(await isAdmin(ctx))) {
      if (ctx.callbackQuery) await ctx.answerCbQuery("The bot is temporarily stopped.", { show_alert: true });
      else if (ctx.message) await ctx.reply("⏸ Christmas-Star is temporarily unavailable. Please try again later.");
      return;
    }
    if(ctx.from&&!(await isAdmin(ctx))){
      const isStart=!!ctx.message?.text&&/^\/start(?:\s|$)/.test(ctx.message.text);
      const isVerify=ctx.callbackQuery?.data==="verify_join";
      const isMembershipEvent=!!ctx.update?.chat_member;
      if(!isStart&&!isVerify&&!isMembershipEvent){const user=await userRow(uid(ctx));if(user){const missing=await missingRequiredChannels(uid(ctx));if(!user.verified||missing.length){if(ctx.callbackQuery)await ctx.answerCbQuery("Please join back to the required channels.",{show_alert:true});await showMembershipPrompt(ctx,missing);return;}}}
    }
    return next();
  } catch (e) {
    console.error("Bot availability check:", e);
    return next();
  }
});

bot.start(async ctx => {
  try {
    await register(ctx);
    const args = (ctx.message.text || "").split(" ");
    const ref = args[1];
    if (ref && /^\d+$/.test(ref) && ref !== uid(ctx)) {
      await db.query("UPDATE users SET referred_by=$1 WHERE user_id=$2 AND referred_by IS NULL", [ref, uid(ctx)]);
    }
    const required=await getRequiredChannels(uid(ctx));
    let message="🎄 Welcome to Christmas Star!\n\nKindly join all the channels below to access your main menu.\n";
    const buttons=[];
    for(const c of required){const url=channelButtonUrl(c.link);if(url)buttons.push(Markup.button.url(c.name,url));else message+="\n"+c.name+": "+c.link;}
    if(!required.length)message+="\n\nCurrently there are no channels listed below.";
    const rows=[];for(let i=0;i<buttons.length;i+=2)rows.push(buttons.slice(i,i+2));
    rows.push([Markup.button.callback("✅ I have joined","verify_join")]);
    await ctx.reply(message, Markup.inlineKeyboard(rows));
  } catch (e) {
    console.error("Start:", e);
    await ctx.reply("Unable to open the bot right now. Please try again.");
  }
});

bot.action("verify_join", async ctx => {
  await ctx.answerCbQuery();
  try {
    const missing=await missingRequiredChannels(uid(ctx));
    if(missing.length)return showMembershipPrompt(ctx,missing);
    const leftTask=await getLeftAutoTask(uid(ctx));
    if(leftTask) return showLeftAutoTask(ctx,leftTask);
    const previousUser=await userRow(uid(ctx));
    if(previousUser?.verified) return showMenu(ctx);
    await db.query("UPDATE users SET verified=TRUE WHERE user_id=$1", [uid(ctx)]);
    const u=await userRow(uid(ctx));
    if(u?.referred_by) {
      const reward=Number(await setting("referral_reward","0"));
      let credited=false;
      const client=await db.connect();
      try {
        await client.query("BEGIN");
        const fresh=await client.query("SELECT referred_by,referral_reward_paid FROM users WHERE user_id=$1 FOR UPDATE",[uid(ctx)]);
        if(fresh.rows[0]?.referred_by&&!fresh.rows[0].referral_reward_paid) {
          if(reward>0) {
            await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2",[reward,fresh.rows[0].referred_by]);
            credited=true;
          }
          await client.query("UPDATE users SET referral_reward_paid=TRUE,referral_reward_amount=$1 WHERE user_id=$2",[reward,uid(ctx)]);
        }
        await client.query("COMMIT");
      } catch(e) { await client.query("ROLLBACK"); throw e; }
      finally { client.release(); }
      const label=u.username?"@"+u.username:(u.first_name||"New user");
      let notice="🎉 NEW REFERRAL\n\nUser: "+label+"\nUser ID: "+uid(ctx)+"\nStatus: Joined";
      if(credited) notice+="\nReferral reward: ⭐"+money(reward);
      try { await bot.telegram.sendMessage(String(u.referred_by),notice); }
      catch(e) { console.error("Referral notification failed:",e.message); }
    }
    await showMenu(ctx);
  } catch (e) {
    console.error("Verification:", e);
    await ctx.reply("Verification failed. Please try again.");
  }
});

bot.action("main_menu", async ctx => {
  await ctx.answerCbQuery();
  if (!(await ensureVerified(ctx))) return;
  await showMenu(ctx);
});




bot.action("dashboard", async ctx => {
  await ctx.answerCbQuery();
  if (!(await ensureVerified(ctx))) return;
  const u = await userRow(uid(ctx));
  const count = await db.query("SELECT COUNT(*) FROM users WHERE referred_by=$1 AND verified=TRUE", [uid(ctx)]);
  await ctx.reply(
    "📊 YOUR DASHBOARD\n\n" +
    "Current balance:\n⭐" + money(u.balance) + "\n\n" +
    "Total invites: " + count.rows[0].count + "\n" +
    "Wallet: " + (u.wallet || "Wallet not set"),
    back()
  );
});

bot.action("wallet", async ctx => {
  await ctx.answerCbQuery();
  if (!(await ensureVerified(ctx))) return;
  const u = await userRow(uid(ctx));
  if (u.wallet) {
    await ctx.reply("💳 YOUR WALLET\n\nCurrent wallet:\n" + u.wallet,
      Markup.inlineKeyboard([[Markup.button.callback("✏️ Change Wallet", "wallet_change")], [Markup.button.callback("⬅️ Back", "main_menu")]]));
  } else {
    await stateSet(uid(ctx), "wallet");
    await ctx.reply("Kindly enter your wallet/payment link.", back());
  }
});
bot.action("wallet_change", async ctx => {
  await ctx.answerCbQuery();
  await stateSet(uid(ctx), "wallet");
  await ctx.reply("Kindly enter your new wallet/payment link.", back());
});

bot.action("tasks", async ctx => {
  await ctx.answerCbQuery();
  if (!(await ensureVerified(ctx))) return;
  const total = await db.query("SELECT COUNT(*) FROM tasks WHERE active=TRUE");
  const t = await db.query(`SELECT t.* FROM tasks t
    WHERE t.active=TRUE AND NOT EXISTS (
      SELECT 1 FROM task_submissions s
      WHERE s.task_id=t.id AND s.user_id=$1 AND s.status <> 'rejected'
    ) ORDER BY t.id`, [uid(ctx)]);
  const done = await db.query("SELECT COUNT(*) FROM task_submissions s JOIN tasks t ON t.id=s.task_id WHERE s.user_id=$1 AND s.status='approved' AND t.active=TRUE", [uid(ctx)]);
  const pending = await db.query("SELECT COUNT(*) FROM task_submissions s JOIN tasks t ON t.id=s.task_id WHERE s.user_id=$1 AND s.status='pending' AND t.active=TRUE", [uid(ctx)]);
  const rows = [];
  for (let i = 0; i < t.rows.length; i += 2) rows.push(t.rows.slice(i, i + 2).map(x => Markup.button.callback(x.title, "task:" + x.id)));
  rows.push([Markup.button.callback("⬅️ Back", "main_menu")]);
  const status = t.rows.length ? "\n\nSelect a task below:" :
    Number(total.rows[0].count) === 0 ? "\n\nThere are currently no available tasks." :
    Number(pending.rows[0].count) > 0 ? "\n\nYou have submitted all currently available tasks. Your pending screenshots are awaiting review." :
    "\n\nYou have completed all current tasks. Check back when new tasks are added.";
  await ctx.reply("🎯 DO TASKS, EARN MORE\n\nCompleted tasks: " + done.rows[0].count + "/" + total.rows[0].count + status, Markup.inlineKeyboard(rows));
});
bot.action(/^task:(\d+)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await ensureVerified(ctx))) return;
  const r = await db.query("SELECT * FROM tasks WHERE id=$1 AND active=TRUE", [Number(ctx.match[1])]);
  if (!r.rows.length) return ctx.reply("This task is no longer available.");
  const task = r.rows[0];
  const s = await db.query("SELECT status FROM task_submissions WHERE user_id=$1 AND task_id=$2", [uid(ctx), task.id]);
  if (s.rows[0]?.status === "approved") return ctx.reply("✅ You have already completed this task.", back("tasks"));
  if (s.rows[0]?.status === "pending") return ctx.reply("⏳ Your screenshot has already been submitted.", back("tasks"));
  if(task.verification_type==="membership") {
    const taskButtons=[];
    const joinUrl=channelButtonUrl(task.link);
    if(joinUrl) taskButtons.push([Markup.button.url("📢 Join Channel",joinUrl)]);
    taskButtons.push([Markup.button.callback("✅ Done","auto_task_done:"+task.id)]);
    taskButtons.push([Markup.button.callback("⬅️ Back to Tasks","tasks")]);
    return ctx.reply("🎯 "+task.title+"\n\n"+task.description+"\n\nJoin the channel, then tap Done. Your membership will be checked automatically.",Markup.inlineKeyboard(taskButtons));
  }
  return ctx.reply("🎯 " + task.title + "\n\n" + task.description +
    (task.link ? "\n\n🔗 " + task.link : "") +
    "\n\nWhen you finish, tap the button below to submit your screenshot.",
    Markup.inlineKeyboard([
      [Markup.button.callback("📸 Submit Screenshot", "task_proof:" + task.id)],
      [Markup.button.callback("⬅️ Back to Tasks", "tasks")]
    ]));
});
bot.action(/^auto_task_done:(\d+)$/,async ctx=>{
  await ctx.answerCbQuery();
  if(!(await ensureVerified(ctx)))return;
  const taskId=Number(ctx.match[1]);
  const found=await db.query("SELECT * FROM tasks WHERE id=$1 AND active=TRUE AND verification_type='membership'",[taskId]);
  if(!found.rows.length)return ctx.reply("This auto verify task is no longer available.");
  const task=found.rows[0],target=channelTarget(task.link);
  if(!target)return ctx.reply("The task channel link cannot be verified. Please contact support.");
  try{
    const member=await ctx.telegram.getChatMember(target,ctx.from.id);
    const joined=["creator","administrator","member"].includes(member.status)||(member.status==="restricted"&&member.is_member===true);
    if(!joined)return ctx.reply("❌ You are not a member of this task channel yet.\n\nKindly join the channel below, then tap Done again.\n"+task.link);
  }catch(e){console.error("Auto task membership check:",e.message);return ctx.reply("I couldn't verify your membership right now. Please make sure the bot is an administrator in the task channel and try again.");}
  const client=await db.connect();
  try{
    await client.query("BEGIN");
    const user=await client.query("SELECT balance FROM users WHERE user_id=$1 FOR UPDATE",[uid(ctx)]);
    const lockedTask=await client.query("SELECT reward FROM tasks WHERE id=$1 AND active=TRUE AND verification_type='membership' FOR UPDATE",[taskId]);
    if(!user.rows.length||!lockedTask.rows.length){await client.query("ROLLBACK");return ctx.reply("This task or user account is no longer available.");}
    const prior=await client.query("SELECT status FROM task_submissions WHERE user_id=$1 AND task_id=$2 FOR UPDATE",[uid(ctx),taskId]);
    if(prior.rows[0]?.status==="approved"){await client.query("COMMIT");return ctx.reply("✅ You have already completed this task.",back("tasks"));}
    if(prior.rows[0]?.status==="pending"){await client.query("COMMIT");return ctx.reply("Your task is already awaiting review.",back("tasks"));}
    const saved=await client.query("INSERT INTO task_submissions(user_id,task_id,status,reviewed_at) VALUES($1,$2,'approved',NOW()) ON CONFLICT(user_id,task_id) DO UPDATE SET status='approved',proof_file_id=NULL,reviewed_at=NOW(),rejection_reason=NULL WHERE task_submissions.status='rejected' RETURNING id",[uid(ctx),taskId]);
    if(!saved.rows.length){await client.query("COMMIT");return ctx.reply("✅ You have already completed this task.",back("tasks"));}
    const reward=Number(lockedTask.rows[0].reward);
    const balance=await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2 RETURNING balance",[reward,uid(ctx)]);
    await client.query("COMMIT");
    return ctx.reply("🎉 TASK COMPLETED SUCCESSFULLY!\n\nTask: "+task.title+"\nReward credited: ⭐"+money(reward)+"\nYour updated balance: ⭐"+money(balance.rows[0].balance),back("tasks"));
  }catch(e){await client.query("ROLLBACK");console.error("Auto verify task completion:",e);return ctx.reply("Unable to complete this task right now. Please try again.");}
  finally{client.release();}
});
bot.action(/^task_proof:(\d+)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await ensureVerified(ctx))) return;
  const taskId = Number(ctx.match[1]);
  const task = await db.query("SELECT id FROM tasks WHERE id=$1 AND active=TRUE", [taskId]);
  if (!task.rows.length) return ctx.reply("This task is no longer available.");
  const existing = await db.query("SELECT status FROM task_submissions WHERE user_id=$1 AND task_id=$2", [uid(ctx), taskId]);
  if (existing.rows[0]?.status === "approved") return ctx.reply("✅ You have already completed this task.");
  if (existing.rows[0]?.status === "pending") return ctx.reply("⏳ Your screenshot has already been submitted.");
  await stateSet(uid(ctx), "task_proof", { taskId });
  return ctx.reply("📸 Please send your task screenshot as a photo.");
});

bot.action("referral", async ctx => {
  await ctx.answerCbQuery();
  if (!(await ensureVerified(ctx))) return;
  const u = await userRow(uid(ctx));
  const parent = u?.referred_by ? await userRow(u.referred_by) : null;
  const r = await db.query("SELECT username,first_name FROM users WHERE referred_by=$1 AND verified=TRUE ORDER BY created_at DESC", [uid(ctx)]);
  const me = await bot.telegram.getMe();
  let msg = "👥 INVITE MORE, EARN MORE, WITHDRAW MORE\n\nTotal invites: " + r.rows.length +
    "\n\nYour invite link:\nhttps://t.me/" + me.username + "?start=" + uid(ctx) +
    "\n\n📊 YOUR REFERRALS\n\n";
  if (!r.rows.length) msg += "No joined referrals yet.\n";
  else r.rows.forEach((x,i) => { msg += (i+1) + ". " + (x.username ? "@"+x.username : x.first_name) + " — Joined\n"; });
  msg += "\nInvited by: " + (parent ? (parent.username ? "@"+parent.username : parent.first_name) : "Nobody");
  await ctx.reply(msg, back());
});
bot.action("referral_stats", async ctx => {
  await ctx.answerCbQuery();
  if (!(await ensureVerified(ctx))) return;
  const r = await db.query("SELECT username,first_name FROM users WHERE referred_by=$1 AND verified=TRUE ORDER BY created_at DESC", [uid(ctx)]);
  const u = await userRow(uid(ctx));
  const parent = u?.referred_by ? await userRow(u.referred_by) : null;
  let msg = "📊 INVITE STATISTICS\n\n";
  msg += "Total invites: "+r.rows.length+"\n\n";
  if (!r.rows.length) msg += "No joined referrals yet.";
  else r.rows.forEach((person, i) => { msg += (i + 1) + ". " + (person.username ? "@" + person.username : person.first_name) + " — Joined\n"; });
  msg += "\nInvited by: " + (parent ? (parent.username ? "@"+parent.username : parent.first_name) : "Nobody");
  await ctx.reply(msg, back("referral"));
});

bot.action("statistics", async ctx => {
  await ctx.answerCbQuery();
  if (!(await ensureVerified(ctx))) return;
  const u = await db.query("SELECT COUNT(*) AS n FROM users");
  const w = await db.query("SELECT COALESCE(SUM(payout_amount),0) AS paid,COUNT(*) FILTER(WHERE status='paid') AS count FROM withdrawals WHERE status='paid'");
  await ctx.reply("📈 CHRISTMAS STAR STATISTICS\n\n👥 Total users: " + u.rows[0].n +
    "\n💸 Total withdrawn: ⭐" + money(w.rows[0].paid) +
    "\n✅ Total paid: " + w.rows[0].count + "\n\nCreated by Elior", back());
});

bot.action("support", async ctx => {
  await ctx.answerCbQuery();
  if (!(await ensureVerified(ctx))) return;
  await stateSet(uid(ctx), "support");
  await ctx.reply("📩 Send your support message now.", back());
});

async function startWithdrawal(ctx) {
  if (!(await ensureVerified(ctx))) return;
  if ((await setting("withdrawals_enabled","true"))!=="true") return ctx.reply("Withdrawals are currently closed. Please try again later.",back());
  const tasks=await db.query("SELECT COUNT(*) FROM tasks WHERE active=TRUE");
  const total=Number(tasks.rows[0].count);
  if(total>0) {
    const done=await db.query("SELECT COUNT(*) FROM task_submissions s JOIN tasks t ON t.id=s.task_id WHERE s.user_id=$1 AND s.status='approved' AND t.active=TRUE",[uid(ctx)]);
    if(Number(done.rows[0].count)<total) return ctx.reply("❌ You must complete all active tasks before withdrawal.\n\nCurrent status: "+done.rows[0].count+" out of "+total+" tasks completed.",back());
  }
  const u=await userRow(uid(ctx));
  await stateSet(uid(ctx),"withdraw_amount");
  return ctx.reply("💸 WITHDRAWAL\n\nHow much do you want to withdraw?\nAvailable balance: ⭐"+money(u.balance)+"\n\nEnter the amount:",back());
}
bot.action("withdraw",async ctx=>{await ctx.answerCbQuery();return startWithdrawal(ctx);});

async function showWithdrawalConfirmation(ctx,data,wallet) {
  const rate=Number(await setting("withdrawal_fee","0"));
  const feeLine=data.fee>0 ? "\nFee ("+rate+"%): ⭐"+money(data.fee) : "\nFee: ⭐0.00";
  await stateSet(uid(ctx),"withdraw_confirm",data);
  return ctx.reply("🧾 CONFIRM WITHDRAWAL\n\nAmount requested: ⭐"+money(data.amount)+feeLine+
    "\n\nAmount to be paid: ⭐"+money(data.payout)+"\n\nWallet: "+wallet+
    "\n\nPlease review these details carefully.\n\nConfirm this withdrawal request?",
    Markup.inlineKeyboard([[Markup.button.callback("✅ Confirm","withdraw_confirm"),Markup.button.callback("❌ Cancel","withdraw_cancel")]]));
}
async function createWithdrawal(ctx,amount) {
  const min=Number(await setting("minimum_withdrawal","0")),max=Number(await setting("maximum_withdrawal","0"));
  const rate=Number(await setting("withdrawal_fee","0")),u=await userRow(uid(ctx));
  if(!Number.isFinite(amount)||amount<=0) return ctx.reply("Enter a valid amount.");
  if(amount<min) return ctx.reply("❌ Minimum withdrawal is ⭐"+money(min)+".");
  if(max>0&&amount>max) return ctx.reply("❌ Maximum withdrawal is ⭐"+money(max)+".");
  if(amount>Number(u.balance)) return ctx.reply("❌ Insufficient balance. Your balance is ⭐"+money(u.balance)+".");
  const fee=Math.round(amount*rate)/100,payout=amount-fee;
  if(payout<=0) return ctx.reply("The fee must be lower than the withdrawal amount.");
  const data={amount,fee,payout};
  if(!u.wallet) { await stateSet(uid(ctx),"withdraw_wallet_after_amount",data); return ctx.reply("💳 Enter your wallet/payment details for this withdrawal:",back()); }
  return showWithdrawalConfirmation(ctx,data,u.wallet);
}
bot.action("withdraw_cancel", async ctx => {
  await ctx.answerCbQuery();
  await stateClear(uid(ctx));
  await ctx.reply("Withdrawal cancelled.", back());
});
bot.action("withdraw_confirm", async ctx => {
  await ctx.answerCbQuery();
  if ((await setting("withdrawals_enabled", "true")) !== "true") {
    await stateClear(uid(ctx));
    return ctx.reply("⏸ Withdrawals have been closed by the administrator. Your request was not submitted.", back());
  }
  const s = await stateGet(uid(ctx));
  if (!s || s.state !== "withdraw_confirm") return ctx.reply("No pending withdrawal confirmation was found.");
  const { amount, fee, payout } = s.data;
  const client = await db.connect();
  let request;
  try {
    await client.query("BEGIN");
    const u = await client.query("SELECT balance,wallet FROM users WHERE user_id=$1 FOR UPDATE", [uid(ctx)]);
    if (!u.rows[0] || Number(u.rows[0].balance) < amount) throw new Error("Insufficient balance.");
    if (!u.rows[0].wallet) throw new Error("Wallet is not set.");
    const ins = await client.query(`INSERT INTO withdrawals(user_id,amount,fee,payout_amount,payout_channel)
      VALUES($1,$2,$3,$4,$5) RETURNING id`, [uid(ctx), amount, fee, payout, u.rows[0].wallet]);
    request = ins.rows[0].id;
    await client.query("UPDATE users SET balance=balance-$1 WHERE user_id=$2", [amount, uid(ctx)]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    await ctx.reply("Unable to place withdrawal: " + e.message);
    return;
  } finally { client.release(); }
  await stateClear(uid(ctx));
  await ctx.reply("✅ Withdrawal request submitted successfully.", mainMenu);
  const u = await userRow(uid(ctx));
  const requester = u.username ? "@"+u.username : (u.first_name || "Telegram user");
  const w = await db.query("SELECT * FROM withdrawals WHERE id=$1",[request]);
  if (w.rows.length) {
    const item = w.rows[0];
    const message = "💸 NEW WITHDRAWAL REQUEST\n\nRequest: #"+item.id+
      "\n\nUser: "+requester+"\n\nUser ID: "+item.user_id+
      "\n\nAmount requested: ⭐"+money(item.amount)+"\n\nFee: ⭐"+money(item.fee)+
      "\n\nAmount to be paid: ⭐"+money(item.payout_amount)+
      "\n\nWallet: "+(item.payout_channel||"Not provided");
    await dispatchReviewQueue("withdrawals");
  }
});

bot.command("admin", async ctx => {
  if (!(await isAdmin(ctx))) return ctx.reply("❌ You are not authorized.");
  await adminPanel(ctx);
});
bot.action(/^adm:(.+)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx))) return ctx.reply("❌ Unauthorized.");
  const a = ctx.match[1];
  const map = {
    add_for_join_channel: ["channel_join", "Enter the channel title. This is the display name that will appear in the bot and statistics."],
    remove_for_join_channel: ["remove_join", "Choose a mandatory channel to remove."],
    add_normal_channel: ["channel_normal", "Enter the channel title. This is the display name that will appear in the bot and statistics."],
    remove_normal_channel: ["remove_normal", "Choose a normal channel to remove."],
    add_task: ["task_title", "Send the new task title."],
    add_auto_verify_task: ["auto_task_title", "Enter the auto verify task title."],
    add_task_reward: ["task_reward_choose", "Choose the task whose reward you want to set."],
    add_balance: ["balance_add_user", "Enter the Telegram user ID to add Stars to."],
    remove_balance: ["balance_remove_user", "Enter the Telegram user ID to remove Stars from."],
    remove_task: ["remove_task", "Choose the task to remove."],
    set_minimum_withdrawal: ["set_min", "Enter the minimum withdrawal amount in Stars."],
    set_maximum_withdrawal: ["set_max", "Enter the maximum withdrawal amount in Stars. Enter 0 for no maximum."],
    set_fee: ["set_fee", "Enter the withdrawal fee percentage. Example: 5 means 5%."],
    set_payment_channel: ["set_payment_channel", "Send the payment channel @username or channel link. The bot must be an administrator there."],
    set_referral_reward: ["set_referral", "Enter the referral reward amount in Stars."],
    turn_off_withdrawals: ["toggle_withdrawals", "false"],
    turn_on_withdrawals: ["toggle_withdrawals", "true"],
    add_admin: ["add_admin", "Send the Telegram numeric user ID to add as an admin."],
    review_task_submissions: ["task_queue", "Open pending task screenshot reviews."],
    review_withdrawal_requests: ["withdraw_queue", "Open pending withdrawal requests."],
    review_support_messages: ["support_queue", "Open pending support messages."],
    broadcast: ["broadcast", "Send the broadcast message. Text and photos with captions are supported."],
    view_users: ["view_users", "Showing the latest registered users."],
    statistics: ["statistics", "Opening admin statistics."],
    manage_admins: ["manage_admins", "Choose an admin to remove."],
    start_bot: ["toggle_bot", "true"],
    stop_bot: ["toggle_bot", "false"],
    back_to_user_menu: ["menu", ""]
  };
  const item = map[a];
  if (!item) return ctx.reply("⚠️ Unregistered admin action: " + a + ". Please report this button so it can be connected.");
  const [state, prompt] = item;
  if ((state === "balance_add_user" || state === "balance_remove_user") && !isOwner(ctx)) return ctx.reply("Only the bot owner can adjust user balances.");
  if (state === "task_queue") return showNextTaskSubmission(ctx);
  if (state === "withdraw_queue") return showNextWithdrawal(ctx);
  if (state === "support_queue") return showNextSupport(ctx);
  if (state === "toggle_bot") {
    await setSetting("bot_enabled", prompt);
    return ctx.reply(prompt === "true" ? "✅ Bot started." : "⏸ Bot stopped for users.");
  }
  if (state === "toggle_withdrawals") {
    await setSetting("withdrawals_enabled", prompt);
    return ctx.reply(prompt === "true"
      ? "✅ Withdrawals are now OPEN. Users can submit withdrawal requests."
      : "⏸ Withdrawals are now CLOSED. Existing pending requests remain in the review queue.");
  }
  if (state === "menu") return showMenu(ctx);
  if ((state === "add_admin" || state === "manage_admins") && !isOwner(ctx)) {
    return ctx.reply("Only the bot owner can add or remove administrators.", back("admin_back"));
  }
  if (state === "statistics") return adminStatsPage(ctx,"all");
  if (state === "view_users") return adminUsersPage(ctx,0);
  if (state === "remove_join" || state === "remove_normal" || state === "remove_task" || state === "manage_admins" || state === "task_reward_choose") {
    let r, buttons = [];
    if (state === "remove_join" || state === "remove_normal") {
      const type = state === "remove_join" ? "join" : "normal";
      r = await db.query("SELECT id,channel_name FROM channels WHERE channel_type=$1", [type]);
      buttons = r.rows.map(x => [Markup.button.callback("🗑 "+x.channel_name, "admremove_channel:"+x.id)]);
    } else if (state === "remove_task" || state === "task_reward_choose") {
      r = await db.query("SELECT id,title,reward FROM tasks WHERE active=TRUE ORDER BY id");
      buttons = r.rows.map(x => [Markup.button.callback(x.title+(state==="task_reward_choose" ? " — ⭐"+money(x.reward) : ""), (state==="remove_task" ? "admremove_task:" : "admtask_reward:")+x.id)]);
    } else {
      r = await db.query("SELECT user_id FROM admins");
      buttons = r.rows.filter(x => !OWNER_IDS.includes(String(x.user_id))).map(x => [Markup.button.callback("Remove admin "+x.user_id, "admremove_admin:"+x.user_id)]);
    }
    if (!buttons.length) return ctx.reply("There are no items to display.", back("admin_back"));
    buttons.push([Markup.button.callback("⬅️ Back", "admin_back")]);
    return ctx.reply(prompt, Markup.inlineKeyboard(buttons));
  }
  await stateSet(uid(ctx), state);
  await ctx.reply(prompt, back("admin_back"));
});

bot.action(/^admstats:(all|tasks|withdrawals|referrals|support|channels)$/,async ctx=>{
  await ctx.answerCbQuery();
  if(!(await isAdmin(ctx))) return ctx.reply("Unauthorized.");
  return adminStatsPage(ctx,ctx.match[1]);
});


bot.action(/^admusers:(\d+)$/,async ctx=>{
  await ctx.answerCbQuery();
  if(!(await isAdmin(ctx))) return ctx.reply("Unauthorized.");
  return adminUsersPage(ctx,Number(ctx.match[1]));
});
bot.action(/^admuser:(\d+)$/,async ctx=>{
  await ctx.answerCbQuery();
  if(!(await isAdmin(ctx))) return ctx.reply("Unauthorized.");
  return adminUserDetails(ctx,ctx.match[1]);
});

bot.action("admin_back", async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx))) return ctx.reply("Unauthorized.");
  await stateClear(uid(ctx));
  await adminPanel(ctx, true);
});

bot.action(/^admremove_channel:(\d+)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx))) return ctx.reply("Unauthorized.");
  const channelId=Number(ctx.match[1]);
  const found=await db.query("SELECT channel_name,channel_type FROM channels WHERE id=$1",[channelId]);
  if(!found.rows.length) return ctx.reply("This channel is already removed.",back("admin_back"));
  await db.query("DELETE FROM channels WHERE id=$1",[channelId]);
  if(found.rows[0].channel_type==="join" && found.rows[0].channel_name==="Payment Channel") {
    await setSetting("payment_channel","");
  }
  await ctx.reply("✅ Channel removed successfully.",back("admin_back"));
});
bot.action(/^admremove_task:(\d+)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx))) return;
  await db.query("UPDATE tasks SET active=FALSE WHERE id=$1", [Number(ctx.match[1])]);
  await ctx.reply("Task removed from the active task list.", back("admin_back"));
});
bot.action(/^admtask_reward:(\d+)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx))) return;
  await stateSet(uid(ctx), "set_task_reward", { taskId: Number(ctx.match[1]) });
  await ctx.reply("Enter the reward amount in Stars for this task.", back("admin_back"));
});
bot.action(/^admremove_admin:(\d+)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!isOwner(ctx)) return ctx.reply("Only the bot owner can remove admins.");
  await db.query("DELETE FROM admins WHERE user_id=$1", [ctx.match[1]]);
  await ctx.reply("Admin removed.", back("admin_back"));
});

bot.action(/^wd_approve:(\d+)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx))) return ctx.reply("Unauthorized.");
  const id = Number(ctx.match[1]);
  const r = await db.query("SELECT * FROM withdrawals WHERE id=$1 AND status='pending'", [id]);
  if (!r.rows.length) return ctx.reply("This withdrawal is no longer pending.");
  await stateSet(uid(ctx), "withdraw_payment", { withdrawalId: id });
  await ctx.reply("Upload the payment screenshot/photo, or send the payment link as text. It will be delivered to the user.");
});
bot.action(/^wd_decline:(\d+)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx))) return ctx.reply("Unauthorized.");
  const id = Number(ctx.match[1]);
  const r = await db.query("SELECT id FROM withdrawals WHERE id=$1 AND status='pending'", [id]);
  if (!r.rows.length) return ctx.reply("This withdrawal is no longer pending.");
  await stateSet(uid(ctx), "withdraw_reason", { withdrawalId: id });
  await ctx.reply("Enter the reason for declining withdrawal #" + id + ".");
});
bot.action(/^wd_refund:(\d+):(yes|no)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx))) return;
  const id = Number(ctx.match[1]), refund = ctx.match[2] === "yes";
  const s = await stateGet(uid(ctx));
  if (!s || s.state !== "withdraw_refund" || Number(s.data.withdrawalId) !== id) return ctx.reply("This decline action has expired.");
  const client = await db.connect();
  let w;
  try {
    await client.query("BEGIN");
    const r = await client.query("SELECT * FROM withdrawals WHERE id=$1 AND status='pending' FOR UPDATE", [id]);
    if (!r.rows.length) throw new Error("Withdrawal is no longer pending.");
    w = r.rows[0];
    await client.query("UPDATE withdrawals SET status='declined',rejection_reason=$1,refunded=$2,reviewed_at=NOW() WHERE id=$3", [s.data.reason, refund, id]);
    if (refund) await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2", [w.amount, w.user_id]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    return ctx.reply(e.message);
  } finally { client.release(); }
  await stateClear(uid(ctx));
  const text = "❌ WITHDRAWAL DECLINED\n\nYour withdrawal of ⭐" + money(w.amount) + " has been declined.\n\nReason: " + s.data.reason +
    (refund ? "\n\nYour funds have been refunded." : "\n\nYour funds have not been refunded.");
  await bot.telegram.sendMessage(String(w.user_id), text);
  const paidTo=await setting("payment_channel","Not configured");
  await notifyPaymentChannel("❌ NEW WITHDRAWAL REQUEST DECLINED\n\nUser ID: "+w.user_id+
    "\n\nAmount requested: ⭐"+money(w.amount)+"\n\nFee: ⭐"+money(w.fee)+
    "\n\nAmount to be paid: ⭐"+money(w.payout_amount)+
    "\n\nWallet: "+(w.payout_channel||"Not provided")+
    "\n\nPaid to: "+paidTo+
    "\n\nStatus: DECLINED\n\nRefunded: "+(refund?"Yes":"No")+
    "\n\nBot: @"+(await bot.telegram.getMe()).username);
  await ctx.reply("Withdrawal declined. User and payment channel notified.");
  await dispatchReviewQueue("withdrawals");
});


async function clearAbandonedWithdrawalPrompt(ctx) {
  const current = await stateGet(uid(ctx));
  if (current?.state === "withdraw_amount") await stateClear(uid(ctx));
}

bot.hears("📊 Dashboard", async ctx => {
  await clearAbandonedWithdrawalPrompt(ctx);
  if (!(await ensureVerified(ctx))) return;
  const u=await userRow(uid(ctx));
  const r=await db.query("SELECT COUNT(*) FROM users WHERE referred_by=$1 AND verified=TRUE",[uid(ctx)]);
  const account = u.username ? "@"+u.username : (u.first_name || "Telegram user");
  const msg="📊 YOUR DASHBOARD\n\n"+
    "Account: "+account+"\n\n"+
    "Total balance: ⭐"+money(u.balance)+"\n\n"+
    "Total invites: "+r.rows[0].count+"\n\n"+
    "Wallet: "+(u.wallet||"Wallet not set")+
    "\n\n👥 Refer more, earn more, withdraw more!";
  return ctx.reply(msg,mainMenu);
});
bot.hears("👥 Invite", async ctx => {
  await clearAbandonedWithdrawalPrompt(ctx);
  if (!(await ensureVerified(ctx))) return;
  const u=await userRow(uid(ctx)),parent=u?.referred_by?await userRow(u.referred_by):null;
  const r=await db.query("SELECT username,first_name FROM users WHERE referred_by=$1 AND verified=TRUE ORDER BY created_at DESC",[uid(ctx)]);
  const me=await bot.telegram.getMe();
  const msg="👥 INVITE MORE, EARN MORE, WITHDRAW MORE\n\n"+
    "Total invites: "+r.rows.length+
    "\n\nYour invite link:\nhttps://t.me/"+me.username+"?start="+uid(ctx);
  return ctx.reply(msg,Markup.inlineKeyboard([[Markup.button.callback("📊 Invite Statistics","referral_stats")]]));
});
bot.hears("💳 Wallet", async ctx => {
  await clearAbandonedWithdrawalPrompt(ctx);
  if (!(await ensureVerified(ctx))) return;
  const u=await userRow(uid(ctx));
  return ctx.reply("💳 YOUR WALLET\n\nCurrent wallet:\n"+(u.wallet||"Wallet not set"),
    Markup.inlineKeyboard([[Markup.button.callback("✏️ Change Wallet","wallet_change")]]));
});
bot.hears("💸 Withdraw", async ctx => startWithdrawal(ctx));
bot.hears("🎯 Tasks", async ctx => {
  await clearAbandonedWithdrawalPrompt(ctx);
  if (!(await ensureVerified(ctx))) return;
  const total=await db.query("SELECT COUNT(*) FROM tasks WHERE active=TRUE");
  const t=await db.query(`SELECT t.* FROM tasks t
    WHERE t.active=TRUE AND NOT EXISTS (
      SELECT 1 FROM task_submissions s
      WHERE s.task_id=t.id AND s.user_id=$1 AND s.status IN ('pending','approved')
    ) ORDER BY t.id`,[uid(ctx)]);
  const done=await db.query("SELECT COUNT(*) FROM task_submissions s JOIN tasks t ON t.id=s.task_id WHERE s.user_id=$1 AND s.status='approved' AND t.active=TRUE",[uid(ctx)]);
  const pending=await db.query("SELECT COUNT(*) FROM task_submissions s JOIN tasks t ON t.id=s.task_id WHERE s.user_id=$1 AND s.status='pending' AND t.active=TRUE",[uid(ctx)]);
  const rows=[];
  for(let i=0;i<t.rows.length;i+=2) rows.push(t.rows.slice(i,i+2).map(x=>Markup.button.callback(x.title,"task:"+x.id)));
  rows.push([Markup.button.callback("⬅️ Main menu","main_menu")]);
  const status=t.rows.length?"\n\nSelect a task below:":
    Number(total.rows[0].count)===0?"\n\nThere are currently no available tasks.":
    Number(pending.rows[0].count)>0?"\n\nYou have submitted all currently available tasks. Your pending screenshots are awaiting review.":
    "\n\nYou have completed all current tasks. Check back when new tasks are added.";
  return ctx.reply("🎯 DO TASKS, EARN MORE\n\nCompleted tasks: "+done.rows[0].count+"/"+total.rows[0].count+status,Markup.inlineKeyboard(rows));
});
bot.hears("📈 Statistics", async ctx => {
  await clearAbandonedWithdrawalPrompt(ctx);
  if (!(await ensureVerified(ctx))) return;
  const u=await db.query("SELECT COUNT(*) AS n FROM users");
  const w=await db.query("SELECT COALESCE(SUM(payout_amount),0) AS paid,COUNT(*) FILTER(WHERE status='paid') AS count FROM withdrawals WHERE status='paid'");
  return ctx.reply("📈 CHRISTMAS STAR STATISTICS\n\n👥 Total users: "+u.rows[0].n+"\n💸 Total withdrawn: ⭐"+money(w.rows[0].paid)+"\n✅ Total paid: "+w.rows[0].count+"\n\nCreated by Elior",mainMenu);
});
bot.hears("📩 Support", async ctx => {
  await clearAbandonedWithdrawalPrompt(ctx);
  if (!(await ensureVerified(ctx))) return;
  await stateSet(uid(ctx),"support");
  return ctx.reply("📩 Send your support message now.",mainMenu);
});

bot.on("message", async ctx => {
  try {
    const id = uid(ctx);
    const s = await stateGet(id);
    if (!s) return;
    const admin = await isAdmin(ctx);
    if (!["support","wallet","withdraw_amount","withdraw_wallet_after_amount","task_proof"].includes(s.state) && !admin) return;
    if (s.state === "support") {
      const text=ctx.message.text||ctx.message.caption||"[Non-text support message]";
      const r=await db.query("INSERT INTO support_messages(user_id,message) VALUES($1,$2) RETURNING id",[id,text]);
      await stateClear(id);
      await ctx.reply("✅ Message sent successfully.");
      const sender = await userRow(id);
      const senderName = sender.username ? "@"+sender.username : (sender.first_name || "Telegram user");
      const supportMessage = "📩 NEW SUPPORT MESSAGE\n\nMessage: #"+r.rows[0].id+
        "\nName: "+senderName+"\nUser ID: "+id+
        "\nReceived: "+new Date().toLocaleString("en-NG")+
        "\n\nMessage:\n"+text;
      await dispatchReviewQueue("support");
      return;
    }
    if (s.state === "wallet" || s.state === "withdraw_wallet_after_amount") {
      const value=ctx.message.text?.trim();
      if(!value||value.length>500) return ctx.reply("Please send valid wallet/payment details as text.");
      await db.query("UPDATE users SET wallet=$1 WHERE user_id=$2",[value,id]);
      if(s.state==="withdraw_wallet_after_amount") return showWithdrawalConfirmation(ctx,s.data,value);
      await stateClear(id);
      return ctx.reply("✅ Wallet saved successfully.",back());
    }
    if(s.state==="withdraw_amount") {
      const amount=Number(ctx.message.text);
      if(!Number.isFinite(amount)) return ctx.reply("Enter the withdrawal amount as a number.");
      return createWithdrawal(ctx,amount);
    }
    if (s.state === "task_proof") {
      if (!ctx.message.photo?.length) return ctx.reply("Please submit a screenshot as a photo.");
      const fileId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
      const taskId = Number(s.data.taskId);
      const task = await db.query("SELECT title FROM tasks WHERE id=$1 AND active=TRUE", [taskId]);
      if (!task.rows.length) { await stateClear(id); return ctx.reply("This task is no longer available."); }
      const r = await db.query(`INSERT INTO task_submissions(user_id,task_id,status,proof_file_id)
        VALUES($1,$2,'pending',$3)
        ON CONFLICT(user_id,task_id) DO UPDATE SET status='pending',proof_file_id=EXCLUDED.proof_file_id,reviewed_by=NULL,reviewed_at=NULL,created_at=NOW()
        WHERE task_submissions.status='rejected'
        RETURNING id`, [id, taskId, fileId]);
      if (!r.rows.length) return ctx.reply("You already submitted this task or it is awaiting review.");
      await stateClear(id);
      await ctx.reply("✅ Screenshot submitted successfully.", mainMenu);
      const submitter = await userRow(id);
      const submitterName = submitter.username ? "@"+submitter.username : (submitter.first_name || "Telegram user");
      const taskCaption = "🎯 NEW TASK SCREENSHOT\n\nSubmission: #"+r.rows[0].id+
        "\nTask: "+task.rows[0].title+"\nUser: "+submitterName+
        "\nUser ID: "+id+"\nSubmitted: "+new Date().toLocaleString("en-NG");
      await dispatchReviewQueue("tasks");
      return;
    }
    if (!admin) return;
    const text = ctx.message.text?.trim();
    if (s.state === "channel_join" || s.state === "channel_normal") {
      if (!text) return ctx.reply("Send the channel name as text.");
      await stateSet(id, s.state+"_link", { name: text });
      return ctx.reply("Now enter the channel's public link or @username.");
    }
    if (s.state === "channel_join_link" || s.state === "channel_normal_link") {
      if (!text) return ctx.reply("Send a public channel @username/link or numeric channel ID.");
      const type = s.state === "channel_join_link" ? "join" : "normal";
      try { await verifyBotChannelAdmin(text,false); }
      catch(e) { return ctx.reply("❌ Bot admin check failed: "+e.message+"\nAdd the bot as a channel administrator, then send the channel link again."); }
      await db.query("INSERT INTO channels(channel_name,channel_link,channel_type) VALUES($1,$2,$3)",[s.data.name,text,type]);
      await stateClear(id);
      return ctx.reply(type === "join"
        ? "✅ For-join channel added. Bot administrator access verified."
        : "✅ Normal channel added successfully.");
    }
    if(s.state==="auto_task_title"){if(!text)return ctx.reply("Send an auto verify task title.");await stateSet(id,"auto_task_description",{title:text});return ctx.reply("Enter the task description and instructions.");}
    if(s.state==="auto_task_description"){if(!text)return ctx.reply("Send the task description.");await stateSet(id,"auto_task_link",{...s.data,description:text});return ctx.reply("Enter the public channel link or @username. The bot must be an administrator in that channel.");}
    if(s.state==="auto_task_link"){if(!text)return ctx.reply("Enter a public channel link or @username.");try{await verifyBotChannelAdmin(text,false);}catch(e){return ctx.reply("❌ Auto verify task not added. Please make the bot an administrator in that channel, then send the channel link again.\n\n"+e.message);}await db.query("INSERT INTO tasks(title,description,link,reward,verification_type) VALUES($1,$2,$3,0,'membership')",[s.data.title,s.data.description,text]);await stateClear(id);return ctx.reply("✅ Auto verify task added successfully.\nReward: ⭐0.00\n\nUse Add task reward to set its reward.");}
    if (s.state === "task_title") {
      if (!text) return ctx.reply("Send a task title.");
      await stateSet(id, "task_description", { title: text });
      return ctx.reply("Send the task description and instructions.");
    }
    if (s.state === "task_description") {
      if (!text) return ctx.reply("Send the task description.");
      await stateSet(id, "task_link", { ...s.data, description: text });
      return ctx.reply("Send the task link, or type NONE if no link is needed.");
    }
    if (s.state === "task_link") {
      const link=text?.toUpperCase()==="NONE"?null:text;
      await db.query("INSERT INTO tasks(title,description,link,reward) VALUES($1,$2,$3,0)",[s.data.title,s.data.description,link]);
      await stateClear(id);
      return ctx.reply("✅ Task created and published.\nReward: ⭐0.00\n\nUse Add task reward in the admin panel whenever you want to set its reward.");
    }
    if (s.state === "balance_add_user" || s.state === "balance_remove_user") {
      if (!isOwner(ctx)) { await stateClear(id); return ctx.reply("Only the bot owner can adjust user balances."); }
      if (!/^\d+$/.test(text||"")) return ctx.reply("Enter a valid numeric Telegram user ID.");
      const target=await userRow(text);
      if (!target) return ctx.reply("That user is not registered. Enter a registered user's Telegram ID.");
      const mode=s.state==="balance_add_user"?"add":"remove";
      await stateSet(id,mode==="add"?"balance_add_amount":"balance_remove_amount",{targetId:String(text)});
      return ctx.reply("Enter the amount of Stars to "+mode+".");
    }
    if (s.state === "balance_add_amount" || s.state === "balance_remove_amount") {
      if (!isOwner(ctx)) { await stateClear(id); return ctx.reply("Only the bot owner can adjust user balances."); }
      const amount=Number(text);
      if (!Number.isFinite(amount)||amount<=0||!/^\d+(?:\.\d{1,2})?$/.test(text||"")) return ctx.reply("Enter a valid positive amount in Stars (up to 2 decimal places).");
      const targetId=s.data.targetId;
      const result=s.state==="balance_add_amount"
        ? await db.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2 RETURNING balance",[amount,targetId])
        : await db.query("UPDATE users SET balance=balance-$1 WHERE user_id=$2 AND balance >= $1 RETURNING balance",[amount,targetId]);
      if (!result.rows.length) return ctx.reply("❌ The user was not found or does not have enough Stars. No balance was changed.");
      await stateClear(id);
      return ctx.reply("✅ Balance updated successfully.\nUser ID: "+targetId+"\nNew balance: ⭐"+money(result.rows[0].balance),back("admin_back"));
    }
    if (s.state === "set_task_reward") {
      const amount = Number(text);
      if (!Number.isFinite(amount) || amount < 0) return ctx.reply("Enter a valid non-negative reward.");
      await db.query("UPDATE tasks SET reward=$1 WHERE id=$2 AND active=TRUE", [amount, s.data.taskId]);
      await stateClear(id);
      return ctx.reply("✅ Task reward updated to ⭐"+money(amount)+".");
    }
    if (["set_min","set_max","set_fee","set_referral"].includes(s.state)) {
      const n = Number(text);
      if (!Number.isFinite(n) || n < 0) return ctx.reply("Enter a valid non-negative number.");
      const key = {set_min:"minimum_withdrawal",set_max:"maximum_withdrawal",set_fee:"withdrawal_fee",set_referral:"referral_reward"}[s.state];
      if (s.state === "set_fee" && n > 100) return ctx.reply("Fee percentage cannot exceed 100.");
      await setSetting(key, n);
      await stateClear(id);
      return ctx.reply("✅ Setting saved successfully: "+n+(s.state==="set_fee"?"%":""));
    }
    if (s.state === "set_payment_channel") {
      if (!text) return ctx.reply("Send a public payment channel @username/link or numeric channel ID.");
      let target;
      try { target=await verifyBotChannelAdmin(text,true); }
      catch(e) { return ctx.reply("❌ Payment channel check failed: "+e.message+"\nAdd the bot as an administrator with posting permission, then send it again."); }
      const old=await setting("payment_channel","");
      if(old) await db.query("DELETE FROM channels WHERE channel_type='join' AND channel_name='Payment Channel'");
      await setSetting("payment_channel",target);
      await db.query("INSERT INTO channels(channel_name,channel_link,channel_type) VALUES('Payment Channel',$1,'join')",[text]);
      await stateClear(id);
      return ctx.reply("✅ Payment Channel saved as a compulsory join channel. Bot administrator and posting permissions verified.");
    }
    if (s.state === "add_admin") {
      if (!/^\d+$/.test(text || "")) return ctx.reply("Send a numeric Telegram user ID.");
      if (OWNER_IDS.includes(text)) return ctx.reply("That user is already an owner.");
      await db.query("INSERT INTO admins(user_id,added_by) VALUES($1,$2) ON CONFLICT(user_id) DO NOTHING", [text,id]);
      await stateClear(id);
      return ctx.reply("✅ Admin added: "+text);
    }
    if (s.state === "broadcast") {
      await stateClear(id);
      const users = await db.query("SELECT user_id FROM users");
      let sent=0, failed=0;
      for (const u of users.rows) {
        try {
          if (ctx.message.photo?.length) {
            await bot.telegram.sendPhoto(String(u.user_id), ctx.message.photo.at(-1).file_id, {caption:ctx.message.caption || ""});
          } else if (text) await bot.telegram.sendMessage(String(u.user_id), text);
          else { failed++; continue; }
          sent++;
        } catch { failed++; }
      }
      return ctx.reply("📢 Broadcast completed.\nDelivered: "+sent+"\nFailed: "+failed);
    }
    if (s.state === "withdraw_payment") {
      const wId = Number(s.data.withdrawalId);
      const wq = await db.query("SELECT * FROM withdrawals WHERE id=$1 AND status='pending'", [wId]);
      if (!wq.rows.length) { await stateClear(id); return ctx.reply("This withdrawal is no longer pending."); }
      const w = wq.rows[0];
      let paymentFileId=null,paymentLink=null;
      if (ctx.message.photo?.length) {
        paymentFileId = ctx.message.photo.at(-1).file_id;
        await db.query("UPDATE withdrawals SET status='paid',payment_file_id=$1,reviewed_at=NOW() WHERE id=$2 AND status='pending'", [paymentFileId,wId]);
        await bot.telegram.sendPhoto(String(w.user_id), paymentFileId, {
          caption: "✅ WITHDRAWAL PAID\n\nYour withdrawal of ⭐"+money(w.amount)+" has been paid.\n\nKindly check the payment photo above."
        });
      } else if (text) {
        paymentLink=text;
        await db.query("UPDATE withdrawals SET status='paid',payment_link=$1,reviewed_at=NOW() WHERE id=$2 AND status='pending'", [paymentLink,wId]);
        await bot.telegram.sendMessage(String(w.user_id), "✅ WITHDRAWAL PAID\n\nYour withdrawal of ⭐"+money(w.amount)+" has been paid.\n\nPayment link:\n"+paymentLink);
      } else return ctx.reply("Send a payment link as text or upload a payment photo.");
      await db.query("UPDATE users SET total_withdrawals=total_withdrawals+$1 WHERE user_id=$2", [w.payout_amount,w.user_id]);
      await stateClear(id);
      const paidTo=paymentFileId?"Payment photo attached":(paymentLink||"Not provided");
      await notifyPaymentChannel("✅ NEW WITHDRAWAL PAID\n\nUser ID: "+w.user_id+
        "\n\nAmount requested: ⭐"+money(w.amount)+"\n\nFee: ⭐"+money(w.fee)+
        "\n\nAmount paid: ⭐"+money(w.payout_amount)+
        "\n\nWallet: "+(w.payout_channel||"Not provided")+
        "\n\nPaid to: "+paidTo+
        "\n\nStatus: PAID\n\nBot: @"+(await bot.telegram.getMe()).username,
        {fileId:paymentFileId});
      await ctx.reply("✅ Payment recorded and user notified.");
      await dispatchReviewQueue("withdrawals");
      return;
    }
    if (s.state === "task_reason") {
      if (!text) return ctx.reply("Please enter the reason in a text message.");
      const submissionId=Number(s.data.submissionId);
      const client=await db.connect();
      let sub,task;
      try {
        await client.query("BEGIN");
        const r=await client.query(`SELECT s.*,t.title FROM task_submissions s
          JOIN tasks t ON t.id=s.task_id WHERE s.id=$1 FOR UPDATE OF s`,[submissionId]);
        if (!r.rows.length || r.rows[0].status!=="pending") throw new Error("This screenshot was already reviewed.");
        sub=r.rows[0]; task=r.rows[0];
        await client.query("UPDATE task_submissions SET status='rejected',rejection_reason=$1,reviewed_by=$2,reviewed_at=NOW() WHERE id=$3",[text,id,submissionId]);
        await client.query("COMMIT");
      } catch(e) {
        await client.query("ROLLBACK");
        await stateClear(id);
        return ctx.reply(e.message);
      } finally { client.release(); }
      await stateClear(id);
      try {
        await bot.telegram.sendMessage(String(sub.user_id),"❌ Your task screenshot was declined.\n\nTask: "+task.title+"\nReason: "+text+"\n\nPlease review the instructions and submit a new screenshot.");
      } catch(e) { console.error("Task rejection notification failed:",e.message); }
      try { await ctx.editMessageCaption("❌ REVIEWED — DECLINED\nSubmission #"+submissionId+"\nUser ID: "+sub.user_id+"\nReason: "+text,{reply_markup:{inline_keyboard:[]}}); } catch {}
      await ctx.reply("❌ Task submission declined. User notified with the reason.");
      return dispatchReviewQueue("tasks");
    }
    if (s.state === "withdraw_reason") {
      if (!text) return ctx.reply("Enter a reason in text.");
      await stateSet(id, "withdraw_refund", { withdrawalId:s.data.withdrawalId, reason:text });
      return ctx.reply("Should the user's funds be refunded?",
        Markup.inlineKeyboard([[Markup.button.callback("Yes, refund", "wd_refund:"+s.data.withdrawalId+":yes"), Markup.button.callback("No refund", "wd_refund:"+s.data.withdrawalId+":no")]]));
    }
    if (s.state === "support_reply") {
      if (!text) return ctx.reply("Type a text reply to the support message.");
      const supportId = Number(s.data.supportId);
      const r = await db.query("SELECT * FROM support_messages WHERE id=$1 AND status='pending'", [supportId]);
      if (!r.rows.length) { await stateClear(id); return ctx.reply("Support message not found or already handled."); }
      const updated=await db.query("UPDATE support_messages SET reply=$1,status='replied' WHERE id=$2 AND status='pending' RETURNING id", [text,supportId]);
      if(!updated.rows.length) { await stateClear(id); return ctx.reply("This support message was already handled."); }
      await bot.telegram.sendMessage(String(r.rows[0].user_id), "📩 Support reply:\n\n"+text);
      await stateClear(id);
      await ctx.reply("Reply sent successfully.");
      await dispatchReviewQueue("support");
      return;
    }
  } catch (e) {
    console.error("Message handler:", e);
    await ctx.reply("Something went wrong while processing that message. Please try again.");
  }
});

bot.action("withdraw_queue",async ctx=>{ await ctx.answerCbQuery(); if(!(await isAdmin(ctx))) return ctx.reply("Unauthorized."); return showNextWithdrawal(ctx); });
bot.action("support_queue",async ctx=>{ await ctx.answerCbQuery(); if(!(await isAdmin(ctx))) return ctx.reply("Unauthorized."); return showNextSupport(ctx); });
bot.action(/^support_reply:(\d+)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx))) return ctx.reply("Unauthorized.");
  await stateSet(uid(ctx), "support_reply", { supportId:Number(ctx.match[1]) });
  await ctx.reply("Type your reply to this support message.");
});
bot.action(/^support_ignore:(\d+)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx))) return ctx.reply("Unauthorized.");
  const supportId=Number(ctx.match[1]);
  const r=await db.query("UPDATE support_messages SET status='ignored' WHERE id=$1 AND status='pending' RETURNING id",[supportId]);
  if(!r.rows.length) return ctx.reply("This support request was already handled.");
  const current=await stateGet(uid(ctx));
  if(current?.state==="support_reply" && Number(current.data.supportId)===supportId) await stateClear(uid(ctx));
  await ctx.reply("⏭ Support request ignored. Moving to the next request.");
  return dispatchReviewQueue("support");
});
bot.action(/^task_review:(approve|reject):(\d+)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx))) return ctx.reply("Unauthorized.");
  const decision=ctx.match[1], id=Number(ctx.match[2]);
  const check=await db.query("SELECT id FROM task_submissions WHERE id=$1 AND status='pending'",[id]);
  if (!check.rows.length) return ctx.reply("This screenshot was already reviewed.");
  if (decision==="reject") {
    await stateSet(uid(ctx),"task_reason",{submissionId:id});
    return ctx.reply("Enter the reason for declining task submission #"+id+".");
  }
  const client=await db.connect();
  let sub,task,newBalance=null;
  try {
    await client.query("BEGIN");
    const r=await client.query(`SELECT s.*,t.title,t.reward FROM task_submissions s
      JOIN tasks t ON t.id=s.task_id WHERE s.id=$1 FOR UPDATE OF s`,[id]);
    if (!r.rows.length||r.rows[0].status!=="pending") throw new Error("This screenshot was already reviewed.");
    sub=r.rows[0]; task=r.rows[0];
    await client.query("UPDATE task_submissions SET status='approved',reviewed_by=$1,reviewed_at=NOW() WHERE id=$2",[uid(ctx),id]);
    const credit=await client.query("UPDATE users SET balance=balance+$1 WHERE user_id=$2 RETURNING balance",[task.reward,sub.user_id]);
    if (!credit.rows.length) throw new Error("User balance missing; approval rolled back.");
    newBalance=credit.rows[0].balance;
    await client.query("COMMIT");
  } catch(e) {
    await client.query("ROLLBACK");
    await ctx.reply(e.message);
    return dispatchReviewQueue("tasks");
  } finally { client.release(); }
  try {
    await bot.telegram.sendMessage(String(sub.user_id),"🎉 TASK APPROVED!\n\nTask: "+task.title+"\nReward credited: ⭐"+money(task.reward)+"\nYour updated balance: ⭐"+money(newBalance));
  } catch(e) { console.error("Task result notification failed:",e.message); }
  try { await ctx.editMessageCaption("✅ REVIEWED — APPROVED\nSubmission #"+id+"\nUser ID: "+sub.user_id+"\nReward credited: ⭐"+money(task.reward),{reply_markup:{inline_keyboard:[]}}); } catch {}
  await ctx.reply("✅ Approved. ⭐"+money(task.reward)+" credited. User balance: ⭐"+money(newBalance)+".");
  return dispatchReviewQueue("tasks");
});
bot.action("task_queue",async ctx=>{
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx))) return ctx.reply("Unauthorized.");
  return showNextTaskSubmission(ctx);
});

bot.on("chat_member", async ctx => {
  try {
    const update=ctx.update.chat_member;
    const oldMember=update.old_chat_member;
    const newMember=update.new_chat_member;
    const wasMember=["creator","administrator","member"].includes(oldMember?.status)||(oldMember?.status==="restricted"&&oldMember?.is_member===true);
    const nowMember=["creator","administrator","member"].includes(newMember?.status)||(newMember?.status==="restricted"&&newMember?.is_member===true);
    if(wasMember===nowMember) return;
    const person=newMember?.user;
    if(!person?.id || person.is_bot) return;
    const eventType=nowMember?"joined":"left";
    await db.query(
      "INSERT INTO channel_membership_events(chat_id,chat_title,user_id,username,first_name,last_name,event_type,event_at) VALUES($1,$2,$3,$4,$5,$6,$7,to_timestamp($8))",
      [String(update.chat.id),update.chat.title||update.chat.username||"Telegram channel",String(person.id),person.username||null,person.first_name||null,person.last_name||null,eventType,Number(update.date)]
    );
    console.log("Channel membership event recorded:",eventType,"user",person.id,"chat",update.chat.id);
    const required=await getAccessRequiredChannels(person.id);
    let isRequired=false;
    for(const channel of required){
      try{
        const target=channelTarget(channel.link);
        if(target && String((await bot.telegram.getChat(target)).id)===String(update.chat.id)){isRequired=true;break;}
      }catch(e){console.error("Could not match referral channel:",e.message);}
    }
    if(isRequired) await syncReferralRewardStatus(person.id);
    if (!nowMember) await revokeLeftAutoTaskRewards(person.id, update.chat.id);
  } catch(e) {
    console.error("Could not record channel membership event:",e.message);
  }
});

bot.catch((err, ctx) => console.error("Bot error on update", ctx.update?.update_id, err));
async function acquireStartupLock() {
  while (!shuttingDown) {
    startupLockClient = await db.connect();
    const lockResult = await startupLockClient.query(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [STARTUP_LOCK_ID]
    );
    if (lockResult.rows[0]?.locked) {
      console.log("Telegram polling startup lock acquired.");
      return true;
    }
    await releaseStartupLock();
    console.log("Another instance is still polling. Waiting 5 seconds before retrying the Telegram startup lock.");
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  return false;
}
async function superviseTelegramPolling() {
  if (shuttingDown) return;

  // Keep the process alive and recover if Telegram polling exits unexpectedly.
  // Telegraf's launch promise remains pending during normal long polling, so
  // it must run independently of startup and background maintenance.
  botLaunched = true;
  try {
    await bot.launch({allowedUpdates:["message","edited_message","channel_post","edited_channel_post","callback_query","my_chat_member","chat_member"]});
    if (!shuttingDown) console.warn("Telegram polling stopped; preparing to restart it.");
  } catch (e) {
    if (!shuttingDown) console.error("Telegram polling stopped with an error:", e.message);
  } finally {
    botLaunched = false;
    if (!shuttingDown) {
      await new Promise(resolve => setTimeout(resolve, 5000));
      if (!shuttingDown) superviseTelegramPolling();
    }
  }
}

async function start() {
  await init();

  // During zero-downtime deployment the old container keeps the lock until
  // EthioDeploy replaces it. Stay healthy and retry instead of exiting.
  const lockAcquired = await acquireStartupLock();
  if (!lockAcquired || shuttingDown) return;

  // Start polling under a supervisor so an unexpected polling exit is retried.
  superviseTelegramPolling();
  console.log("Christmas-Star Telegram polling supervisor started.");

  // Background maintenance checks durable queues; admin decisions remain manual.
  const backgroundMaintenance = async () => {
    try {
      await db.query("SELECT 1");
      const [queue, me] = await Promise.all([
        db.query(`
          SELECT
            (SELECT COUNT(*)::int FROM withdrawals WHERE status='pending') AS pending_withdrawals,
            (SELECT COUNT(*)::int FROM task_submissions WHERE status='pending') AS pending_submissions,
            (SELECT COUNT(*)::int FROM support_messages WHERE status='pending') AS pending_support,
            (SELECT COUNT(*)::int FROM tasks WHERE active=TRUE) AS active_tasks,
            (SELECT MIN(created_at) FROM withdrawals WHERE status='pending') AS oldest_withdrawal,
            (SELECT MIN(created_at) FROM task_submissions WHERE status='pending') AS oldest_submission,
            (SELECT MIN(created_at) FROM support_messages WHERE status='pending') AS oldest_support
        `),
        bot.telegram.getMe()
      ]);
      const q = queue.rows[0];
      console.log("Background check OK — @"+me.username+
        " | withdrawals: "+q.pending_withdrawals+
        " | screenshot reviews: "+q.pending_submissions+
        " | support: "+q.pending_support+
        " | active tasks: "+q.active_tasks);
    } catch (e) {
      console.error("Background maintenance failed:", e.message);
    }
  };
  await backgroundMaintenance();
  const maintenanceTimer = setInterval(backgroundMaintenance, 60 * 1000);
  maintenanceTimer.unref?.();
}
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("Shutting down Christmas-Star (" + signal + ")...");
  if (botLaunched) {
    try { bot.stop(signal); } catch (e) { console.error("Bot stop warning:", e.message); }
    botLaunched = false;
  }
  await releaseStartupLock();
  try { await db.end(); } catch (e) { console.error("Database shutdown warning:", e.message); }
  if (healthServer.listening) {
    await new Promise(resolve => healthServer.close(resolve));
  }
}

start().catch(async err => {
  console.error("Startup failed:", err);
  await releaseStartupLock();
  process.exit(1);
});
process.once("SIGINT", () => { shutdown("SIGINT").catch(err => console.error("Shutdown failed:", err)); });
process.once("SIGTERM", () => { shutdown("SIGTERM").catch(err => console.error("Shutdown failed:", err)); });
