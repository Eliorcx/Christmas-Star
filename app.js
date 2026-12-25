require("dotenv").config();

const { Telegraf, Markup } = require("telegraf");
const { Pool } = require("pg");

const BOT_TOKEN = process.env.BOT_TOKEN;
const DATABASE_URL = process.env.DATABASE_URL;

const ADMIN_IDS = (process.env.ADMIN_IDS || "")
  .split(",")
  .map(id => id.trim())
  .filter(Boolean);

if (!BOT_TOKEN) {
  throw new Error("BOT_TOKEN is missing.");
}

if (!DATABASE_URL) {
  throw new Error("DATABASE_URL is missing.");
}

const bot = new Telegraf(BOT_TOKEN);

const db = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "false"
    ? false
    : { rejectUnauthorized: false }
});

const mainMenu = Markup.inlineKeyboard([
  [
    Markup.button.callback("📊 Dashboard", "dashboard"),
    Markup.button.callback("💰 Withdraw", "withdraw")
  ],
  [
    Markup.button.callback("🎯 Tasks", "tasks"),
    Markup.button.callback("👥 Referral", "referral")
  ],
  [
    Markup.button.callback("📈 Statistics", "statistics"),
    Markup.button.callback("📩 Support", "support")
  ]
]);

function isAdmin(ctx) {
  return ADMIN_IDS.includes(String(ctx.from.id));
}

function backButton(target = "main_menu") {
  return Markup.inlineKeyboard([
    [Markup.button.callback("⬅️ Back", target)]
  ]);
}

async function initializeDatabase() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      user_id BIGINT PRIMARY KEY,
      username TEXT,
      first_name TEXT,
      balance NUMERIC(20,2) DEFAULT 0,
      total_withdrawals NUMERIC(20,2) DEFAULT 0,
      referred_by BIGINT,
      verified BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS tasks (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      link TEXT NOT NULL,
      active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS task_submissions (
      id SERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES users(user_id),
      task_id INTEGER REFERENCES tasks(id),
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(user_id, task_id)
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS withdrawals (
      id SERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES users(user_id),
      amount NUMERIC(20,2) NOT NULL,
      fee NUMERIC(20,2) DEFAULT 0,
      payout_amount NUMERIC(20,2) NOT NULL,
      payout_channel TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      payment_link TEXT,
      rejection_reason TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS support_messages (
      id SERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES users(user_id),
      message TEXT NOT NULL,
      reply TEXT,
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS channels (
      id SERIAL PRIMARY KEY,
      channel_name TEXT NOT NULL,
      channel_link TEXT NOT NULL,
      channel_type TEXT NOT NULL
    )
  `);

  const defaults = {
    task_reward: "0",
    referral_reward: "0",
    minimum_withdrawal: "3",
    maximum_withdrawal: "3",
    withdrawal_fee: "2",
    account_star_balance: "0",
    withdrawals_enabled: "false",
    auto_payments_enabled: "false",
    bot_enabled: "true"
  };

  for (const [key, value] of Object.entries(defaults)) {
    await db.query(
      `INSERT INTO settings(setting_key, setting_value)
       VALUES($1, $2)
       ON CONFLICT(setting_key) DO NOTHING`,
      [key, value]
    );
  }

  console.log("Database initialized.");
}

async function getSetting(key) {
  const result = await db.query(
    "SELECT setting_value FROM settings WHERE setting_key = $1",
    [key]
  );

  return result.rows[0]?.setting_value ?? null;
}

async function setSetting(key, value) {
  await db.query(
    `INSERT INTO settings(setting_key, setting_value)
     VALUES($1, $2)
     ON CONFLICT(setting_key)
     DO UPDATE SET setting_value = EXCLUDED.setting_value`,
    [key, String(value)]
  );
}

async function registerUser(ctx) {
  const user = ctx.from;

  await db.query(
    `INSERT INTO users(user_id, username, first_name)
     VALUES($1, $2, $3)
     ON CONFLICT(user_id)
     DO UPDATE SET username = EXCLUDED.username,
                   first_name = EXCLUDED.first_name`,
    [
      user.id,
      user.username || null,
      user.first_name || "User"
    ]
  );
}

async function showMainMenu(ctx) {
  const text =
    "🎄 Welcome to Christmas Star!\n\n" +
    "Choose an option below:";

  if (ctx.callbackQuery) {
    return ctx.editMessageText(text, mainMenu);
  }

  return ctx.reply(text, mainMenu);
}

// START
bot.start(async ctx => {
  try {
    await registerUser(ctx);

    const args = ctx.message.text.split(" ");
    const referralCode = args[1];

    if (referralCode && /^\d+$/.test(referralCode)) {
      const referredBy = referralCode;

      if (referredBy !== String(ctx.from.id)) {
        await db.query(
          `UPDATE users
           SET referred_by = $1
           WHERE user_id = $2
           AND referred_by IS NULL`,
          [referredBy, ctx.from.id]
        );
      }
    }

    const joinChannels = await db.query(
      `SELECT * FROM channels WHERE channel_type = 'join'`
    );

    const normalChannels = await db.query(
      `SELECT * FROM channels WHERE channel_type = 'normal'`
    );

    const payout = await db.query(
      `SELECT * FROM channels WHERE channel_type = 'payment' LIMIT 1`
    );

    let message =
      "🎄 Welcome to Christmas Star!\n\n" +
      "Kindly join the following channels to access your main menu.\n\n";

    const buttons = [];

    for (const channel of joinChannels.rows) {
      message += `📢 ${channel.channel_name}\n`;
      buttons.push([
        Markup.button.url(
          channel.channel_name,
          channel.channel_link
        )
      ]);
    }

    if (normalChannels.rows.length) {
      message += "\n📌 Normal Channels:\n";

      for (const channel of normalChannels.rows) {
        message += `• ${channel.channel_name}\n`;
        buttons.push([
          Markup.button.url(
            channel.channel_name,
            channel.channel_link
          )
        ]);
      }
    }

    if (payout.rows.length) {
      message += "\n💰 Payout channel:\n";
      buttons.push([
        Markup.button.url(
          "Payout",
          payout.rows[0].channel_link
        )
      ]);
    }

    buttons.push([
      Markup.button.callback("✅ I've Joined", "verify_join")
    ]);

    await ctx.reply(
      message,
      Markup.inlineKeyboard(buttons)
    );

  } catch (error) {
    console.error("Start error:", error);
    ctx.reply("Something went wrong. Please try again.");
  }
});

// VERIFY CHANNEL MEMBERSHIP
bot.action("verify_join", async ctx => {
  await ctx.answerCbQuery();

  try {
    const result = await db.query(
      `SELECT * FROM channels WHERE channel_type = 'join'`
    );

    for (const channel of result.rows) {
      const match = channel.channel_link.match(/(?:t\.me\/|@)([A-Za-z0-9_]+)/);

      if (!match) {
        return ctx.reply("Unable to verify a configured channel.");
      }

      const chatId = "@" + match[1];

      try {
        const member = await ctx.telegram.getChatMember(
          chatId,
          ctx.from.id
        );

        const valid = [
          "creator",
          "administrator",
          "member"
        ].includes(member.status);

        if (!valid) {
          return ctx.reply(
            `❌ Please join ${channel.channel_name} before continuing.`
          );
        }

      } catch (error) {
        console.error("Membership check:", error.message);

        return ctx.reply(
          `Unable to verify ${channel.channel_name}. Please contact support.`
        );
      }
    }

    await db.query(
      "UPDATE users SET verified = TRUE WHERE user_id = $1",
      [ctx.from.id]
    );

    await showMainMenu(ctx);

  } catch (error) {
    console.error("Verification error:", error);
    ctx.reply("Verification failed. Please try again.");
  }
});

// MAIN MENU
bot.action("main_menu", async ctx => {
  await ctx.answerCbQuery();

  const result = await db.query(
    "SELECT verified FROM users WHERE user_id = $1",
    [ctx.from.id]
  );

  if (!result.rows[0]?.verified) {
    return ctx.reply(
      "Please complete channel verification first."
    );
  }

  await showMainMenu(ctx);
});

// DASHBOARD
bot.action("dashboard", async ctx => {
  await ctx.answerCbQuery();

  const result = await db.query(
    "SELECT * FROM users WHERE user_id = $1",
    [ctx.from.id]
  );

  if (!result.rows.length) {
    return ctx.reply("Account not found.");
  }

  const user = result.rows[0];

  await ctx.reply(
    `📊 YOUR DASHBOARD\n\n` +
    `🆔 User ID: ${user.user_id}\n` +
    `⭐ Total Stars: ${user.balance}\n` +
    `💰 Total Withdrawals: ${user.total_withdrawals}\n\n` +
    `Refer More, Earn More and Withdraw More!`,
    backButton()
  );
});

// TASKS
bot.action("tasks", async ctx => {
  await ctx.answerCbQuery();

  const tasks = await db.query(
    "SELECT * FROM tasks WHERE active = TRUE ORDER BY id"
  );

  if (!tasks.rows.length) {
    return ctx.reply(
      "🎯 There are currently no available tasks.",
      backButton()
    );
  }

  const buttons = tasks.rows.map(task => [
    Markup.button.callback(
      task.title,
      `task_${task.id}`
    )
  ]);

  buttons.push([
    Markup.button.callback("⬅️ Back", "main_menu")
  ]);

  await ctx.reply(
    "🎯 Welcome to Tasks!\n\n" +
    "Do tasks, earn more and withdraw more.",
    Markup.inlineKeyboard(buttons)
  );
});

// OPEN TASK
bot.action(/^task_(\d+)$/, async ctx => {
  await ctx.answerCbQuery();

  const taskId = Number(ctx.match[1]);

  const result = await db.query(
    "SELECT * FROM tasks WHERE id = $1 AND active = TRUE",
    [taskId]
  );

  if (!result.rows.length) {
    return ctx.reply("This task is no longer available.");
  }

  const task = result.rows[0];

  await ctx.reply(
    `🎯 ${task.title}\n\n` +
    `${task.description}\n\n` +
    `🔗 ${task.link}`,
    Markup.inlineKeyboard([
      [
        Markup.button.callback(
          "✅ I've Joined",
          `submit_task_${task.id}`
        )
      ],
      [
        Markup.button.callback("⬅️ Back", "tasks")
      ]
    ])
  );
});

// TASK SUBMISSION
bot.action(/^submit_task_(\d+)$/, async ctx => {
  await ctx.answerCbQuery();

  const taskId = Number(ctx.match[1]);

  try {
    const result = await db.query(
      `INSERT INTO task_submissions(user_id, task_id)
       VALUES($1, $2)
       ON CONFLICT(user_id, task_id) DO NOTHING
       RETURNING id`,
      [ctx.from.id, taskId]
    );

    if (!result.rows.length) {
      return ctx.reply(
        "You have already submitted this task."
      );
    }

    await ctx.reply(
      "✅ Your task submission has been sent for admin review."
    );

    for (const adminId of ADMIN_IDS) {
      await bot.telegram.sendMessage(
        adminId,
        `🎯 NEW TASK SUBMISSION\n\n` +
        `User ID: ${ctx.from.id}\n` +
        `Task ID: ${taskId}\n\n` +
        `Approve or reject this submission through the admin panel.`
      );
    }

  } catch (error) {
    console.error("Task submission:", error);
    ctx.reply("Unable to submit this task.");
  }
});

// REFERRAL
bot.action("referral", async ctx => {
  await ctx.answerCbQuery();

  const user = await db.query(
    "SELECT referred_by FROM users WHERE user_id = $1",
    [ctx.from.id]
  );

  const invites = await db.query(
    "SELECT user_id, username, first_name, verified FROM users WHERE referred_by = $1",
    [ctx.from.id]
  );

  const botInfo = await bot.telegram.getMe();

  const link =
    `https://t.me/${botInfo.username}?start=${ctx.from.id}`;

  const invitedBy = user.rows[0]?.referred_by || "None";

  await ctx.reply(
    `👥 REFERRAL\n\n` +
    `Invite More, Earn More and Withdraw More!\n\n` +
    `Your referral link:\n${link}\n\n` +
    `Total invites: ${invites.rows.length}\n` +
    `Invited By: ${invitedBy}`,
    Markup.inlineKeyboard([
      [
        Markup.button.callback(
          "📊 Referral Statistics",
          "referral_stats"
        )
      ],
      [
        Markup.button.callback("⬅️ Back", "main_menu")
      ]
    ])
  );
});

// REFERRAL STATISTICS
bot.action("referral_stats", async ctx => {
  await ctx.answerCbQuery();

  const result = await db.query(
    `SELECT first_name, username, verified
     FROM users WHERE referred_by = $1`,
    [ctx.from.id]
  );

  let message = "📊 REFERRAL STATISTICS\n\n";

  if (!result.rows.length) {
    message += "You haven't invited anyone yet.";
  } else {
    for (const user of result.rows) {
      message +=
        `👤 ${user.username ? "@" + user.username : user.first_name}\n` +
        `Status: ${user.verified ? "Verified" : "Unverified"}\n\n`;
    }
  }

  await ctx.reply(message, backButton("referral"));
});

// STATISTICS
bot.action("statistics", async ctx => {
  await ctx.answerCbQuery();

  const users = await db.query(
    "SELECT COUNT(*) FROM users"
  );

  const withdrawals = await db.query(
    `SELECT COALESCE(SUM(amount), 0) AS total,
            COUNT(*) FILTER (WHERE status = 'paid') AS payouts
     FROM withdrawals`
  );

  await ctx.reply(
    `📈 CHRISTMAS STAR STATISTICS\n\n` +
    `👥 Total Users: ${users.rows[0].count}\n` +
    `⭐ Total Withdrawn: ${withdrawals.rows[0].total} Stars\n` +
    `💰 Total Payouts: ${withdrawals.rows[0].payouts}\n\n` +
    `Created by Elior`,
    backButton()
  );
});

// SUPPORT
bot.action("support", async ctx => {
  await ctx.answerCbQuery();

  await db.query(
    `INSERT INTO settings(setting_key, setting_value)
     VALUES($1, $2)
     ON CONFLICT(setting_key)
     DO UPDATE SET setting_value = EXCLUDED.setting_value`,
    [`support_waiting_${ctx.from.id}`, "true"]
  );

  await ctx.reply(
    "📩 Kindly enter your support message.",
    backButton()
  );
});

// SUPPORT MESSAGE
bot.on("text", async ctx => {
  const key = `support_waiting_${ctx.from.id}`;
  const waiting = await getSetting(key);

  if (waiting !== "true") return;

  await setSetting(key, "false");

  const result = await db.query(
    `INSERT INTO support_messages(user_id, message)
     VALUES($1, $2)
     RETURNING id`,
    [ctx.from.id, ctx.message.text]
  );

  const messageId = result.rows[0].id;

  await ctx.reply(
    "📩 Your support message has been sent successfully."
  );

  for (const adminId of ADMIN_IDS) {
    await bot.telegram.sendMessage(
      adminId,
      `📩 NEW SUPPORT MESSAGE\n\n` +
      `Name: ${ctx.from.first_name}\n` +
      `Username: @${ctx.from.username || "None"}\n` +
      `User ID: ${ctx.from.id}\n\n` +
      `${ctx.message.text}`,
      Markup.inlineKeyboard([
        [
          Markup.button.callback(
            "Reply",
            `support_reply_${messageId}`
          )
        ]
      ])
    );
  }
});

// WITHDRAW PLACEHOLDER
bot.action("withdraw", async ctx => {
  await ctx.answerCbQuery();

  await ctx.reply(
    "💰 Withdrawal section\n\n" +
    "Withdrawal processing will be added after we implement your complete withdrawal requirements.",
    backButton()
  );
});

// ADMIN PANEL
bot.command("admin", async ctx => {
  if (!isAdmin(ctx)) {
    return ctx.reply("❌ You are not authorized.");
  }

  await showAdminPanel(ctx);
});

async function showAdminPanel(ctx) {
  const buttons = [
    ["Set Task", "Remove Task"],
    ["Set Task Reward", "Set Join Channel"],
    ["Set Normal Channel", "Remove Join Channel"],
    ["Remove Normal Channel", "Set Referral Reward"],
    ["Set Minimum Withdrawal", "Set Maximum Withdrawal"],
    ["Set Payment Channel", "Start Bot"],
    ["Stop Bot", "Broadcast"],
    ["Add Balance", "Remove Balance"],
    ["Set Withdrawal Fee", "Remove Withdrawal Fee"],
    ["Set Account Star Balance"],
    ["Turn On Withdrawal", "Turn Off Withdrawal"],
    ["Connect Auto Payments", "Disconnect Auto Payments"]
  ];

  const keyboard = buttons.map(row =>
    row.map(label =>
      Markup.button.callback(
        label,
        "admin_" + label.toLowerCase().replaceAll(" ", "_")
      )
    )
  );

  await ctx.reply(
    "⚙️ CHRISTMAS STAR ADMIN PANEL\n\nSelect an administration option:",
    Markup.inlineKeyboard(keyboard)
  );
}

// ADMIN PANEL BUTTONS
bot.action(/^admin_/, async ctx => {
  await ctx.answerCbQuery();

  if (!isAdmin(ctx)) {
    return ctx.reply("❌ Unauthorized access.");
  }

  const action = ctx.match[0].replace("admin_", "");

  const settings = {
    start_bot: ["bot_enabled", "true", "Bot started successfully."],
    stop_bot: ["bot_enabled", "false", "Bot stopped successfully."],
    turn_on_withdrawal: [
      "withdrawals_enabled",
      "true",
      "Withdrawals enabled."
    ],
    turn_off_withdrawal: [
      "withdrawals_enabled",
      "false",
      "Withdrawals disabled."
    ],
    connect_auto_payments: [
      "auto_payments_enabled",
      "true",
      "Automatic payment mode enabled. Account authorization must be configured separately."
    ],
    disconnect_auto_payments: [
      "auto_payments_enabled",
      "false",
      "Automatic payment mode disabled. Manual payments can be handled separately."
    ]
  };

  if (settings[action]) {
    const [key, value, message] = settings[action];

    await setSetting(key, value);

    return ctx.reply(message);
  }

  await ctx.reply(
    `⚙️ Selected: ${action.replaceAll("_", " ")}\n\n` +
    "This admin operation will be implemented in the next development stage.",
    backButton("admin_back")
  );
});

bot.action("admin_back", async ctx => {
  await ctx.answerCbQuery();
  await showAdminPanel(ctx);
});

// GLOBAL ERROR HANDLER
bot.catch((error, ctx) => {
  console.error(
    `Bot error for update ${ctx.update.update_id}:`,
    error
  );
});

// START SERVER
async function start() {
  try {
    await initializeDatabase();
    await bot.launch();

    console.log("Christmas Star is running.");
  } catch (error) {
    console.error("Startup failed:", error);
    process.exit(1);
  }
}

start();

process.once("SIGINT", () => {
  bot.stop("SIGINT");
  db.end();
});

process.once("SIGTERM", () => {
  bot.stop("SIGTERM");
  db.end();
}); ok
